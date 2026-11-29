/**
 * Download queue — a two-stage pipeline, persisted to disk.
 *
 *   Stage 1 (download worker): yt-dlp downloads, convert.ts encodes the MP3
 *     → local staging folder. Runs whether or not a USB is plugged in. One
 *     download at a time; on a PC with the cores and memory for it (OVERLAP)
 *     the next song downloads while the previous one converts, otherwise each
 *     song is converted before the next download starts.
 *   Stage 2 (copy worker): staged MP3 → USB, through the UsbController lock.
 *     Overlaps with stage 1 of the next song (network/CPU vs. USB I/O).
 *
 * Item lifecycle (enforced by `transition`, see TRANSITIONS):
 *
 *   pending ──► downloading ──► converting ──► waiting-usb ──► copying ──► complete
 *      ▲             │               │              ▲   │         │
 *      │             ▼               ▼              │   ▼         ▼
 *      └──────── error / cancelled ◄────────────────┴── (USB full: stays waiting-usb
 *                                                        with a note; USB removed:
 *                                                        back to waiting-usb)
 *
 * The queue survives restarts (queue.json): items that were mid-download
 * restart; items already converted wait for the USB without re-downloading.
 * Everything starts automatically — there is no "start" button to forget.
 */

import { join } from 'path';
import type { QueueItem, QueueStatus } from '../shared/types';
import { DATA_DIR } from './paths';
import { JsonStore, isObj, num, str } from './store';
import { AppError, cancelledError, isCode, VIDEO_REASONS } from './errors';
import { recordIncident, reportProblem } from './incidents';
import { addToBackup } from './data';
import { videoKey } from './links';
import { Backoff } from './retry';
import { fetchAudio, encodeToStaging, findStagedFile, cleanupItemFiles, sweepOrphans, type FetchedAudio } from './ytdlp';
import { cpus, freemem, totalmem } from 'os';
import { healAfterFailure, getToolsStatus, ensureFreshYtdlp, runToolMaintenance, ensureTool } from './tools';
import { detectDrives } from './usb';
import { copyToUsb, cleanTitle } from './usbWriter';
import type { UsbController } from './usbController';

// --------------------------------------------------------------------------
// State machine
// --------------------------------------------------------------------------

const TRANSITIONS: Record<QueueStatus, QueueStatus[]> = {
  'pending':     ['downloading', 'cancelled'],
  'downloading': ['converting', 'waiting-usb', 'pending', 'error', 'cancelled'],
  'converting':  ['waiting-usb', 'pending', 'error', 'cancelled'],
  'waiting-usb': ['copying', 'waiting-usb', 'pending', 'cancelled'],
  'copying':     ['complete', 'waiting-usb', 'error', 'cancelled'],
  // (a Cancel pressed in the last instant of a copy can still end 'complete' — see copyOne)
  'complete':    [],
  'error':       ['pending', 'waiting-usb'],
  'cancelled':   ['pending', 'waiting-usb', 'complete'],
};
const ACTIVE: QueueStatus[] = ['pending', 'downloading', 'converting', 'waiting-usb', 'copying'];
const isActive = (i: QueueItem) => ACTIVE.includes(i.status);

// --------------------------------------------------------------------------
// Persistence
// --------------------------------------------------------------------------

const STATUSES = Object.keys(TRANSITIONS) as QueueStatus[];

function normalizeQueue(raw: unknown): QueueItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: QueueItem[] = [];
  for (const r of raw) {
    if (!isObj(r)) continue;
    const id = str(r['id']), youtubeUrl = str(r['youtubeUrl']), title = str(r['title']);
    const status = str(r['status']) as QueueStatus | undefined;
    if (!id || !youtubeUrl || !title || !status || !STATUSES.includes(status)) continue;
    out.push({
      id, youtubeUrl, title, status,
      thumbnail: str(r['thumbnail']),
      progress: num(r['progress']) ?? 0,
      error: str(r['error']),
      errorDetail: str(r['errorDetail']),
      waitReason: r['waitReason'] === 'usb-full' || r['waitReason'] === 'usb-readonly' ? r['waitReason'] : undefined,
      usbFilename: str(r['usbFilename']),
      incident: str(r['incident']),
      replaceRelPath: str(r['replaceRelPath']),
      replaceDriveId: str(r['replaceDriveId']),
      addedAt: num(r['addedAt']) ?? Date.now(),
    });
  }
  return out;
}

const store = new JsonStore<QueueItem[]>(join(DATA_DIR, 'queue.json'), () => [], normalizeQueue, 1000);
const queue: QueueItem[] = store.get();
/** Per-item bookkeeping that lives only while the app runs. */
const attempts = new Map<string, number>();      // download failures (self-heal retries once)
const toolFailures = new Map<string, number>();  // 'tools-not-ready' failures
const lastProgressSent = new Map<string, number>();
const controllers = new Map<string, AbortController>();

/** Set by stopAll (shutdown/update): the workers start nothing new. */
let stopped = false;
/** Pending follow-ups (network retry, copy retry, auto-remove), cleared on stop. */
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Run `fn` in `ms` unless stopped; scheduling the same `key` again replaces the earlier one. */
function later(key: string, ms: number, fn: () => void): void {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => { timers.delete(key); if (!stopped) fn(); }, ms));
}

/** Drop the in-memory bookkeeping of an item that left the queue or starts over. */
function forget(id: string): void {
  attempts.delete(id);
  toolFailures.delete(id);
  lastProgressSent.delete(id);
}

/**
 * Crash/close recovery — this is initialisation, not a transition: whatever
 * was in flight when the app stopped is re-derived from what's on disk.
 */
for (let i = queue.length - 1; i >= 0; i--) {
  const item = queue[i]!;
  switch (item.status) {
    case 'downloading': case 'converting':
      cleanupItemFiles(item.id);
      Object.assign(item, { status: 'pending', progress: 0 });
      break;
    case 'copying': case 'waiting-usb':
      Object.assign(item, findStagedFile(item.id) ? { status: 'waiting-usb', progress: 0 } : { status: 'pending', progress: 0 });
      break;
    case 'complete':
      queue.splice(i, 1);
      break;
    default:
  }
}
store.set(queue);
// Staging/work folders nobody owns any more (e.g. a crash during cleanup).
sweepOrphans(new Set(queue.map(i => i.id)));

// --------------------------------------------------------------------------
// Wiring
// --------------------------------------------------------------------------

export interface QueueDeps {
  usb: UsbController;
  onChange: (items: QueueItem[]) => void;
  onProgress: (id: string, progress: number, status: QueueStatus, note?: string) => void;
  /** A song was added to History (refresh the UI's History / "On USB" states). */
  onHistoryChanged: () => void;
  /** Copying finished with nothing left to copy (n songs copied in this run). */
  onBatchCopied: (n: number) => void;
}

let deps: QueueDeps | null = null;

export function initQueue(d: QueueDeps): void {
  deps = d;
  kick();
}

/** What the UI gets: no raw error text (KBs per item); it asks for it on demand. */
function forUi(i: QueueItem): QueueItem {
  const { errorDetail, ...rest } = i;
  return { ...rest, hasDetail: !!errorDetail };
}

// Inside batch() changes are collected and saved/pushed once: "Cancel all
// waiting" on 300 songs is one push of the list, not 300.
let batching = false;
let batched: { immediate: boolean } | null = null;

function notify(immediate = false): void {
  if (batching) { batched = { immediate: immediate || !!batched?.immediate }; return; }
  store.set(queue, { immediate });
  deps?.onChange(queue.map(forUi));
}

function batch<T>(fn: () => T): T {
  if (batching) return fn();
  batching = true;
  try {
    return fn();
  } finally {
    batching = false;
    const b = batched;
    batched = null;
    if (b) notify(b.immediate);
  }
}

/**
 * The ONLY way an item's status changes after startup. Reaching `complete`
 * is written to disk immediately: a crash right after a copy must never make
 * us download and copy the same song again.
 */
function transition(item: QueueItem, to: QueueStatus, patch: Partial<Omit<QueueItem, 'status'>> = {}): void {
  if (item.status !== to && !TRANSITIONS[item.status].includes(to)) {
    console.error(`[queue] illegal transition ${item.status} → ${to} for "${item.title}"`);
    return;
  }
  Object.assign(item, patch, { status: to });
  notify(to === 'complete');
}

/** Progress within the current status: light message, no disk write. */
function progress(item: QueueItem, pct: number, note?: string): void {
  item.progress = Math.round(pct);
  item.progressNote = note;
  const now = Date.now();
  if (now - (lastProgressSent.get(item.id) ?? 0) < 250 && pct < 100) return;
  lastProgressSent.set(item.id, now);
  deps?.onProgress(item.id, item.progress, item.status, note);
}

const isLive = (item: QueueItem) => queue.includes(item);

/** Start a failed/cancelled item over: copy again if its MP3 is still staged, else download again. */
function restart(item: QueueItem): void {
  forget(item.id);
  transition(item, findStagedFile(item.id) ? 'waiting-usb' : 'pending', { progress: 0, error: undefined, errorDetail: undefined, incident: undefined, waitReason: undefined });
}

/** Take an item out of the queue for good, with its local files. */
function drop(index: number): void {
  const [item] = queue.splice(index, 1);
  if (!item) return;
  cleanupItemFiles(item.id);
  forget(item.id);
}

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

export function getQueue(): QueueItem[] { return queue.map(forUi); }

export function getQueueItemDetail(id: string): string {
  return queue.find(i => i.id === id)?.errorDetail ?? '';
}

/** Retry every failed song in one go. */
export function retryAllFailed(): number {
  const failed = queue.filter(i => i.status === 'error');
  batch(() => { for (const i of failed) restart(i); });
  if (failed.length) kick();
  return failed.length;
}

/** Cancel everything not yet started or waiting for the stick. Songs being downloaded or copied carry on. */
export function cancelAllWaiting(): number {
  const ids = queue.filter(i => i.status === 'pending' || i.status === 'waiting-usb').map(i => i.id);
  batch(() => { for (const id of ids) cancelQueueItem(id); });
  return ids.length;
}

export interface NewItem { url: string; title: string; thumbnail?: string; replaceRelPath?: string; replaceDriveId?: string }

export function addToQueue(items: NewItem[]): { added: number; skipped: number } {
  let added = 0, skipped = 0;
  const active = new Map(queue.filter(isActive).map(i => [videoKey(i.youtubeUrl), i] as const));
  for (const it of items) {
    if (!it.url) { skipped++; continue; }
    const key = videoKey(it.url);
    const existing = active.get(key);
    if (existing) {
      // Already queued. A repair replacement still has to replace its damaged
      // file, so attach that target to the queued item instead of dropping it.
      if (it.replaceRelPath && !existing.replaceRelPath && existing.status !== 'copying') {
        existing.replaceRelPath = it.replaceRelPath;
        existing.replaceDriveId = it.replaceDriveId;
        added++;
      } else {
        skipped++;
      }
      continue;
    }
    const item: QueueItem = {
      // Tidy names everywhere (queue, file on the stick, History, car display).
      id: crypto.randomUUID(), youtubeUrl: it.url, title: cleanTitle(it.title || 'Untitled'),
      thumbnail: it.thumbnail, replaceRelPath: it.replaceRelPath, replaceDriveId: it.replaceDriveId,
      status: 'pending', progress: 0, addedAt: Date.now(),
    };
    queue.push(item);
    active.set(key, item);
    added++;
  }
  if (added) { notify(); kick(); }
  return { added, skipped };
}

export function cancelQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || !isActive(item)) return;
  const ctrl = controllers.get(id);
  ctrl?.abort(); // the worker cleans up its own files
  // A copy decides its own outcome: cancelled if it stopped before the final
  // rename, complete if the song had already landed on the stick.
  if (item.status === 'copying' && ctrl) return;
  if (item.status !== 'downloading' && item.status !== 'converting') cleanupItemFiles(id);
  transition(item, 'cancelled', { progress: 0, error: undefined, errorDetail: undefined, waitReason: undefined });
}

export function retryQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || (item.status !== 'error' && item.status !== 'cancelled')) return;
  restart(item);
  kick();
}

export function removeQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item) return;
  batch(() => {
    if (isActive(item)) cancelQueueItem(id);
    drop(queue.indexOf(item));
    notify();
  });
}

export function clearFinished(): void {
  for (let i = queue.length - 1; i >= 0; i--) if (!isActive(queue[i]!)) drop(i);
  notify();
}

/** Wake both workers (new items, USB plugged in, tools ready, space freed…). */
export function kick(): void {
  void runDownloads();
  void runCopies();
}

/**
 * The stick changed (attached, space freed, write-protection off…): let
 * songs parked with a note ("USB full", "write-protected") try again.
 */
export function retryParked(): void {
  batch(() => {
    for (const i of queue) if (i.status === 'waiting-usb' && i.error) { i.error = undefined; i.waitReason = undefined; notify(); }
  });
  void runCopies();
}

/**
 * App shutdown/update: stop everything and start nothing new. Interrupted
 * downloads resume at the next launch (see the recovery above).
 */
export function stopAll(): void {
  stopped = true;
  for (const c of controllers.values()) c.abort();
  wakeDownloader();
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  store.flush();
}

// --------------------------------------------------------------------------
// Stage 1: download, then convert (local disk only)
//
// Downloading mostly waits on the network; converting (convert.ts) mostly
// uses the CPU. On a PC that can afford both tools at once, the next song
// downloads while the current one converts — a long playlist finishes
// noticeably sooner, and YouTube still sees one download at a time. On a
// single-core or low-memory PC (or when free memory is low right now) each
// song is converted before the next download starts, as before.
// --------------------------------------------------------------------------

const GB = 1024 ** 3;
export const OVERLAP = cpus().length >= 2 && totalmem() >= 3 * GB;
/** yt-dlp + Node.js + ffmpeg together need roughly this much on top of the app. */
const OVERLAP_MIN_FREE = 700 * 1024 ** 2;
console.log(`[queue] ${OVERLAP ? 'download/convert overlap on' : 'one song at a time'} (${cpus().length} cores, ${(totalmem() / GB).toFixed(1)} GB RAM)`);

interface Fetched { item: QueueItem; audio: FetchedAudio; ctrl: AbortController }
/** Downloaded, waiting for the converter (at most one: the download stage waits for room). */
const toEncode: Fetched[] = [];
let encodeBusy = false;
/** The converter hit a tool problem: let the download stage stop after its current song. */
let haltDownloads = false;
let downloaderWaiting: (() => void)[] = [];
function wakeDownloader(): void { for (const f of downloaderWaiting.splice(0)) f(); }

/** Before the next download: wait until the converter has room (and, if memory is short, is idle). */
async function encodeRoom(): Promise<void> {
  while (!stopped && (toEncode.length >= 1 || (encodeBusy && freemem() < OVERLAP_MIN_FREE))) {
    await new Promise<void>(r => downloaderWaiting.push(r));
  }
}

let downloadRunning = false;

let offlineUntil = 0;
const offlineBackoff = new Backoff(30_000, 5 * 60_000);

async function runDownloads(): Promise<void> {
  if (downloadRunning || !deps || stopped) return;
  if (Date.now() < offlineUntil) return; // paused after network failures; timer resumes us
  downloadRunning = true;
  try {
    if (!queue.some(i => i.status === 'pending')) return;
    if (!getToolsStatus().ready) return; // we're kicked again when tools become ready
    await ensureFreshYtdlp();             // diligent: never start a batch on a stale yt-dlp

    haltDownloads = false;
    for (;;) {
      if (OVERLAP) await encodeRoom();
      const item = nextPending();
      if (!item || stopped || haltDownloads || !getToolsStatus().ready) break;
      const outcome = await downloadOne(item);
      if (outcome === 'stop') break;
    }
  } finally {
    downloadRunning = false;
  }
}

/**
 * No internet: songs stay `pending` ("Waiting for internet…") instead of
 * failing one by one; the worker retries with a growing pause (30 s → 5 min),
 * and immediately when the UI reports the connection is back (`resumeNow`).
 */
function pauseForNetwork(): void {
  const delay = offlineBackoff.next();
  offlineUntil = Date.now() + delay;
  later('network', delay, () => void runDownloads());
}

/** The connection is back (or the user pressed retry): resume downloads now. */
export function resumeNow(): void {
  offlineUntil = 0;
  offlineBackoff.reset();
  kick();
}

const nextPending = () => queue.find(i => i.status === 'pending');

async function downloadOne(item: QueueItem): Promise<'next' | 'stop'> {
  const ctrl = new AbortController();
  controllers.set(item.id, ctrl);
  let handedOff = false;
  transition(item, 'downloading', { progress: 0, error: undefined, errorDetail: undefined });
  try {
    const audio = await fetchAudio({
      id: item.id, youtubeUrl: item.youtubeUrl, signal: ctrl.signal,
      onProgress: (stage, pct, note) => {
        if (ctrl.signal.aborted || !isLive(item)) return;
        if (stage === 'converting' && item.status === 'downloading') transition(item, 'converting', { progress: 0, progressNote: undefined });
        else progress(item, pct, note);
      },
    });
    if (ctrl.signal.aborted || !isLive(item)) { cleanupItemFiles(item.id); return 'next'; }
    offlineBackoff.reset(); // the connection works: a later outage starts at the short pause again
    if (item.status === 'downloading') transition(item, 'converting', { progress: 0, progressNote: undefined });
    handedOff = true;
    const job = { item, audio, ctrl };
    if (!OVERLAP) return await encodeOne(job);
    toEncode.push(job);
    void runEncodes();
    return 'next';
  } catch (err) {
    if (ctrl.signal.aborted || !isLive(item)) return 'next';
    return await onDownloadError(item, err);
  } finally {
    if (!handedOff) controllers.delete(item.id);
  }
}

/** Stage 1b: convert one downloaded song and stage it for the USB. */
async function encodeOne({ item, audio, ctrl }: Fetched): Promise<'next' | 'stop'> {
  try {
    if (ctrl.signal.aborted || !isLive(item)) { cleanupItemFiles(item.id); return 'next'; }
    await encodeToStaging(audio, ctrl.signal);
    if (ctrl.signal.aborted || !isLive(item)) return 'next';
    transition(item, 'waiting-usb', { progress: 0 });
    void runCopies();
    return 'next';
  } catch (err) {
    if (ctrl.signal.aborted || !isLive(item)) return 'next';
    return await onDownloadError(item, err);
  } finally {
    controllers.delete(item.id);
  }
}

/** The converter: one song at a time, in the order they were downloaded. */
async function runEncodes(): Promise<void> {
  if (encodeBusy) return;
  encodeBusy = true;
  try {
    for (let job = toEncode.shift(); job; job = toEncode.shift()) {
      wakeDownloader(); // room for the next download
      if (stopped) { controllers.delete(job.item.id); continue; } // resumes at the next launch
      if ((await encodeOne(job)) === 'stop') haltDownloads = true;
    }
  } finally {
    encodeBusy = false;
    wakeDownloader();
  }
}

async function onDownloadError(item: QueueItem, err: unknown): Promise<'next' | 'stop'> {
  // Still ours to decide? (It may have been cancelled/removed while we waited.)
  const stillMine = () => isLive(item) && (item.status === 'downloading' || item.status === 'converting');

  if (isCode(err, 'tools-not-ready')) {
    // A tool went missing or broke (e.g. antivirus removed ffmpeg's DLLs).
    // Reinstall; after repeated failures say so instead of waiting silently.
    const n = (toolFailures.get(item.id) ?? 0) + 1;
    toolFailures.set(item.id, n);
    if (n >= 3) {
      const msg = 'Parts of the downloader are damaged or blocked, often by antivirus. In “Settings”, choose Check now, then Retry.';
      const incident = recordIncident('D', new AppError('tools-not-ready', msg, err.detail, 'tool-vanished'), { song: item.title, url: item.youtubeUrl });
      transition(item, 'error', { progress: 0, error: msg, errorDetail: err.detail, incident });
      return 'next';
    }
    transition(item, 'pending', { progress: 0 });
    // Wake the worker afterwards: a repair that leaves the tools "ready"
    // throughout (an update, not an install) would otherwise never kick it.
    // Force a check of both tools: a tool that no longer starts (antivirus
    // removed one of its files) is reinstalled, even at the same version.
    // (A tool that starts fine costs one quick self-test.)
    void Promise.all([ensureTool('ytdlp', { force: true }), ensureTool('ffmpeg', { force: true })])
      .then(() => runToolMaintenance()).then(kick);
    return 'stop';
  }

  const detail = err instanceof AppError ? (err.detail ?? err.message) : String(err);
  const n = (attempts.get(item.id) ?? 0) + 1;
  attempts.set(item.id, n);

  // Self-heal: YouTube changed → update yt-dlp right now and retry once.
  // Never for problems with the video itself (private, age-restricted…) or network.
  // (healAfterFailure itself only acts on yt-dlp's "I'm outdated" errors.)
  const aboutTheVideo = err instanceof AppError && !!err.reason && VIDEO_REASONS.has(err.reason);
  if (n === 1 && !aboutTheVideo && !isCode(err, 'network') && (await healAfterFailure(detail))) {
    if (!stillMine()) return 'next';
    console.log(`[queue] yt-dlp updated after a failure — retrying "${item.title}"`);
    transition(item, 'pending', { progress: 0 });
    return 'next';
  }
  if (!stillMine()) return 'next';

  // No internet: wait for it instead of failing the whole queue.
  if (isCode(err, 'network')) {
    transition(item, 'pending', { progress: 0, error: err.message });
    pauseForNetwork();
    return 'stop';
  }
  const { error, incident } = reportProblem('D', err, 'download', { song: item.title, url: item.youtubeUrl, attempt: n });
  transition(item, 'error', { progress: 0, error, errorDetail: detail.slice(-4000), incident });
  return 'next';
}

// --------------------------------------------------------------------------
// Stage 2: copy to USB
// --------------------------------------------------------------------------

let copyRunning = false;
let copiedThisRun = 0;

async function runCopies(): Promise<void> {
  if (copyRunning || !deps || stopped) return;
  copyRunning = true;
  try {
    while (!stopped && deps.usb.writableDrive()) {
      const item = queue.find(i => i.status === 'waiting-usb' && !i.error);
      if (!item) break;
      const before = item.status;
      const r = await copyOne(item);
      if (before === 'waiting-usb' && item.status === 'complete') copiedThisRun++;
      if (r === 'stop') break;
    }
  } finally {
    copyRunning = false;
    // Everything that could be copied has been: tell the user once.
    const stillComing = queue.some(i => ['pending', 'downloading', 'converting', 'copying'].includes(i.status) || (i.status === 'waiting-usb' && !i.error));
    if (copiedThisRun && !stillComing) { deps.onBatchCopied(copiedThisRun); copiedThisRun = 0; }
  }
}

async function copyOne(item: QueueItem): Promise<'next' | 'stop'> {
  const usb = deps!.usb;
  const src = findStagedFile(item.id);
  if (!src) { transition(item, 'pending', { progress: 0 }); void runDownloads(); return 'next'; }

  const ctrl = new AbortController();
  controllers.set(item.id, ctrl);
  let replaced: string | undefined;
  try {
    const filename = await usb.withUsb('copy', async (drive, removed) => {
      // It may have been cancelled/removed while we waited for the lock.
      if (!isLive(item) || item.status !== 'waiting-usb' || ctrl.signal.aborted) throw cancelledError();
      transition(item, 'copying', { progress: 0 });
      const both = AbortSignal.any([ctrl.signal, removed]);
      // A repair replacement only applies to the stick it was found on.
      const replaceRelPath = item.replaceRelPath && (!item.replaceDriveId || item.replaceDriveId === drive.id) ? item.replaceRelPath : undefined;
      replaced = replaceRelPath;
      return await copyToUsb({
        src, drive, title: item.title, replaceRelPath,
        signal: both, onProgress: pct => progress(item, pct),
      });
    });
    // The song IS on the stick now — even if Cancel was pressed during the
    // last instant. Record success (queue + History, both written
    // immediately) BEFORE deleting the staged copy (crash safety).
    addToBackup({ title: item.title, youtubeUrl: item.youtubeUrl, filename, thumbnail: item.thumbnail });
    deps!.onHistoryChanged();
    if (isLive(item)) transition(item, 'complete', { progress: 100, usbFilename: filename, error: undefined, waitReason: undefined, replaceRelPath: undefined });
    cleanupItemFiles(item.id);
    scheduleAutoRemove(item.id);
    void usb.afterCopy(filename, replaced);
    return 'next';
  } catch (err) {
    if (!isLive(item)) return 'next';
    if (ctrl.signal.aborted && !isCode(err, 'usb-absent')) {
      // Cancelled before the song landed (the cancel left the decision to us).
      if (item.status === 'copying') transition(item, 'cancelled', { progress: 0 });
      return 'next';
    }
    if (isCode(err, 'usb-full')) {
      // Keep it staged and say why; retried when space frees up.
      transition(item, 'waiting-usb', { progress: 0, error: err.message, waitReason: 'usb-full' });
      return 'next';
    }
    // A write error right as the stick is pulled out: removal shows up in
    // detection a moment later. Check before blaming the song.
    const gone = !(await detectDrives())?.some(d => d.id === usb.writableDrive()?.id);
    if (gone || isCode(err, 'usb-absent', 'usb-busy', 'usb-unreadable')) {
      // Not this song's fault — wait for the stick. We're kicked on attach;
      // also re-check shortly in case the "removal" was a hiccup.
      if (item.status === 'copying') transition(item, 'waiting-usb', { progress: 0 });
      later('copy', 5000, () => void runCopies());
      return 'stop';
    }
    if (isCode(err, 'usb-readonly')) {
      // Lock switch on: park everything with a note; retried when the stick changes.
      transition(item, 'waiting-usb', { progress: 0, error: err.message, waitReason: 'usb-readonly' });
      return 'stop';
    }
    const d = usb.writableDrive();
    const { error, incident } = reportProblem('C', err, 'copy to USB', { song: item.title, fs: d?.fsType, free: d?.freeBytes, replace: item.replaceRelPath });
    transition(item, 'error', { progress: 0, error, errorDetail: err instanceof AppError ? err.detail : String(err), incident });
    return 'next';
  } finally {
    controllers.delete(item.id);
  }
}

/** A finished song stays visible for a few seconds, then leaves the list. */
function scheduleAutoRemove(id: string): void {
  later(`remove:${id}`, 6000, () => {
    const idx = queue.findIndex(i => i.id === id);
    if (idx !== -1 && queue[idx]!.status === 'complete') { drop(idx); notify(); }
  });
}
