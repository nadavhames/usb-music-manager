/**
 * Download queue — a two-stage pipeline, persisted to disk.
 *
 *   Stage 1 (download worker): yt-dlp + ffmpeg → local staging folder.
 *     Runs whether or not a USB is plugged in. One song at a time, so a slow
 *     PC gives its full CPU and bandwidth to the current song.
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
import { AppError, isCode, userMessage } from './errors';
import { recordIncident } from './incidents';
import { addToBackup, videoKey } from './data';
import { downloadToStaging, findStagedFile, cleanupItemFiles, sweepOrphans } from './ytdlp';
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
const attempts = new Map<string, number>();
const controllers = new Map<string, AbortController>();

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

function notify(immediate = false): void {
  store.set(queue, { immediate });
  deps?.onChange(queue.map(forUi));
}

/**
 * The ONLY way an item's status changes after startup. Reaching `complete`
 * is written to disk immediately: a crash right after a copy must never make
 * us download and copy the same song again.
 */
function transition(item: QueueItem, to: QueueStatus, patch: Partial<Omit<QueueItem, 'status'>> = {}): boolean {
  if (item.status !== to && !TRANSITIONS[item.status].includes(to)) {
    console.error(`[queue] illegal transition ${item.status} → ${to} for "${item.title}"`);
    return false;
  }
  Object.assign(item, patch, { status: to });
  notify(to === 'complete');
  return true;
}

const lastProgressSent = new Map<string, number>();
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

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

export function getQueue(): QueueItem[] { return queue.map(forUi); }

export function getQueueItemDetail(id: string): string {
  return queue.find(i => i.id === id)?.errorDetail ?? '';
}

/** Retry every failed song (and cancelled ones the user wants back) in one go. */
export function retryAllFailed(): number {
  let n = 0;
  for (const i of queue) {
    if (i.status !== 'error') continue;
    attempts.delete(i.id);
    toolFailures.delete(i.id);
    Object.assign(i, { status: findStagedFile(i.id) ? 'waiting-usb' : 'pending', progress: 0, error: undefined, errorDetail: undefined, incident: undefined });
    n++;
  }
  if (n) { notify(); kick(); }
  return n;
}

/** Cancel everything not yet started or waiting for the stick (in-flight work finishes or is cancelled too). */
export function cancelAllWaiting(): number {
  const ids = queue.filter(i => i.status === 'pending' || i.status === 'waiting-usb').map(i => i.id);
  for (const id of ids) cancelQueueItem(id);
  return ids.length;
}

export interface NewItem { url: string; title: string; thumbnail?: string; replaceRelPath?: string; replaceDriveId?: string }

export function addToQueue(items: NewItem[]): { added: number; skipped: number } {
  let added = 0, skipped = 0;
  const activeKeys = new Set(queue.filter(i => ACTIVE.includes(i.status)).map(i => videoKey(i.youtubeUrl)));
  for (const it of items) {
    const key = videoKey(it.url);
    if (!it.url) { skipped++; continue; }
    if (activeKeys.has(key)) {
      // Already queued. A repair replacement still has to replace its damaged
      // file, so attach that target to the queued item instead of dropping it.
      const existing = queue.find(i => ACTIVE.includes(i.status) && videoKey(i.youtubeUrl) === key);
      if (existing && it.replaceRelPath && !existing.replaceRelPath && existing.status !== 'copying') {
        existing.replaceRelPath = it.replaceRelPath;
        existing.replaceDriveId = it.replaceDriveId;
        added++;
      } else {
        skipped++;
      }
      continue;
    }
    activeKeys.add(key);
    queue.push({
      // Tidy names everywhere (queue, file on the stick, History, car display).
      id: crypto.randomUUID(), youtubeUrl: it.url, title: cleanTitle(it.title || 'Untitled'),
      thumbnail: it.thumbnail, replaceRelPath: it.replaceRelPath, replaceDriveId: it.replaceDriveId,
      status: 'pending', progress: 0, addedAt: Date.now(),
    });
    added++;
  }
  if (added) { notify(); kick(); }
  return { added, skipped };
}

export function cancelQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || !ACTIVE.includes(item.status)) return;
  const ctrl = controllers.get(id);
  ctrl?.abort(); // the worker cleans up its own files
  // A copy decides its own outcome: cancelled if it stopped before the final
  // rename, complete if the song had already landed on the stick.
  if (item.status === 'copying' && ctrl) return;
  if (item.status !== 'downloading' && item.status !== 'converting') cleanupItemFiles(id);
  transition(item, 'cancelled', { progress: 0, error: undefined, errorDetail: undefined });
}

export function retryQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || (item.status !== 'error' && item.status !== 'cancelled')) return;
  attempts.delete(id);
  transition(item, findStagedFile(id) ? 'waiting-usb' : 'pending', { progress: 0, error: undefined, errorDetail: undefined, incident: undefined });
  kick();
}

export function removeQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item) return;
  if (ACTIVE.includes(item.status)) cancelQueueItem(id);
  cleanupItemFiles(id);
  queue.splice(queue.indexOf(item), 1);
  notify();
}

export function clearFinished(): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!ACTIVE.includes(queue[i]!.status)) { cleanupItemFiles(queue[i]!.id); queue.splice(i, 1); }
  }
  notify();
}

/** Wake both workers (new items, USB plugged in, tools ready, space freed…). */
export function kick(): void {
  void runDownloads();
  void runCopies();
}

/** Free space increased: let "USB full" items try again. */
/** The stick changed (attached, space freed, write-protection off…): let parked items try again. */
export function retryWaitingForSpace(): void {
  let changed = false;
  for (const i of queue) if (i.status === 'waiting-usb' && i.error) { i.error = undefined; changed = true; }
  if (changed) notify(); // one notification for the whole batch
  void runCopies();
}

export function stopAll(): void {
  for (const c of controllers.values()) c.abort();
  store.flush();
}

// --------------------------------------------------------------------------
// Stage 1: download + convert (local disk only)
// --------------------------------------------------------------------------

let downloadRunning = false;

let offlineUntil = 0;
let offlineDelay = 30_000;
let offlineTimer: ReturnType<typeof setTimeout> | null = null;

async function runDownloads(): Promise<void> {
  if (downloadRunning || !deps) return;
  if (Date.now() < offlineUntil) return; // paused after network failures; timer resumes us
  downloadRunning = true;
  try {
    if (!queue.some(i => i.status === 'pending')) return;
    if (!getToolsStatus().ready) return; // we're kicked again when tools become ready
    await ensureFreshYtdlp();             // diligent: never start a batch on a stale yt-dlp

    for (let item = nextPending(); item; item = nextPending()) {
      if (!getToolsStatus().ready) break;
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
  offlineUntil = Date.now() + offlineDelay;
  if (offlineTimer) clearTimeout(offlineTimer);
  offlineTimer = setTimeout(() => { offlineTimer = null; void runDownloads(); }, offlineDelay);
  offlineDelay = Math.min(offlineDelay * 2, 5 * 60_000);
}

/** The connection is back (or the user pressed retry): resume downloads now. */
export function resumeNow(): void {
  offlineUntil = 0;
  offlineDelay = 30_000;
  kick();
}

const nextPending = () => queue.find(i => i.status === 'pending');

async function downloadOne(item: QueueItem): Promise<'next' | 'stop'> {
  const ctrl = new AbortController();
  controllers.set(item.id, ctrl);
  transition(item, 'downloading', { progress: 0, error: undefined, errorDetail: undefined });
  try {
    await downloadToStaging({
      id: item.id, youtubeUrl: item.youtubeUrl, signal: ctrl.signal,
      onProgress: (stage, pct, note) => {
        if (ctrl.signal.aborted || !isLive(item)) return;
        if (stage === 'converting' && item.status === 'downloading') transition(item, 'converting', { progress: 0, progressNote: undefined });
        else progress(item, pct, note);
      },
    });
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

const toolFailures = new Map<string, number>();

async function onDownloadError(item: QueueItem, err: unknown): Promise<'next' | 'stop'> {
  // Still ours to decide? (It may have been cancelled/removed while we waited.)
  const stillMine = () => isLive(item) && (item.status === 'downloading' || item.status === 'converting');

  if (isCode(err, 'tools-not-ready')) {
    // A tool went missing or broke (e.g. antivirus removed ffmpeg's DLLs).
    // Reinstall; after repeated failures say so instead of waiting silently.
    const n = (toolFailures.get(item.id) ?? 0) + 1;
    toolFailures.set(item.id, n);
    if (n >= 3) {
      const msg = 'The downloader’s components are damaged or blocked (often by antivirus). Open Settings → “Check now”, then Retry.';
      const incident = recordIncident('D', new AppError('tools-not-ready', msg, err.detail, 'tool-vanished'), { song: item.title, url: item.youtubeUrl });
      transition(item, 'error', { progress: 0, error: msg, errorDetail: err.detail, incident });
      return 'next';
    }
    transition(item, 'pending', { progress: 0 });
    void (n === 2 ? ensureTool('ffmpeg', { force: true }).then(() => runToolMaintenance()) : runToolMaintenance());
    return 'stop';
  }

  const detail = err instanceof AppError ? (err.detail ?? err.message) : String(err);
  const n = (attempts.get(item.id) ?? 0) + 1;
  attempts.set(item.id, n);

  // Self-heal: YouTube changed → update yt-dlp right now and retry once.
  // Never for problems with the video itself (private, age-restricted…) or network.
  if (n === 1 && !isCode(err, 'video') && !isCode(err, 'network') && (await healAfterFailure(detail))) {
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
  const shown = userMessage(err, 'download');
  const incident = recordIncident('D', err, { song: item.title, url: item.youtubeUrl, attempt: n }, shown);
  transition(item, 'error', { progress: 0, error: shown, errorDetail: detail.slice(-4000), incident });
  return 'next';
}

// --------------------------------------------------------------------------
// Stage 2: copy to USB
// --------------------------------------------------------------------------

let copyRunning = false;
let copiedThisRun = 0;

async function runCopies(): Promise<void> {
  if (copyRunning || !deps) return;
  copyRunning = true;
  try {
    while (deps.usb.writableDrive()) {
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
  try {
    const filename = await usb.withUsb('copy', async (drive, removed) => {
      // It may have been cancelled/removed while we waited for the lock.
      if (!isLive(item) || item.status !== 'waiting-usb' || ctrl.signal.aborted) throw new AppError('cancelled', 'Cancelled.');
      transition(item, 'copying', { progress: 0 });
      const both = AbortSignal.any([ctrl.signal, removed]);
      // A repair replacement only applies to the stick it was found on.
      const replaceRelPath = item.replaceRelPath && (!item.replaceDriveId || item.replaceDriveId === drive.id) ? item.replaceRelPath : undefined;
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
    if (isLive(item)) transition(item, 'complete', { progress: 100, usbFilename: filename, error: undefined, replaceRelPath: undefined });
    cleanupItemFiles(item.id);
    scheduleAutoRemove(item.id);
    void usb.afterWrite();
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
      transition(item, 'waiting-usb', { progress: 0, error: err.message });
      return 'next';
    }
    // A write error right as the stick is pulled out: removal shows up in
    // detection a moment later. Check before blaming the song.
    const gone = !(await detectDrives())?.some(d => d.id === usb.writableDrive()?.id);
    if (gone || isCode(err, 'usb-absent') || isCode(err, 'usb-busy') || isCode(err, 'usb-unreadable')) {
      // Not this song's fault — wait for the stick. We're kicked on attach;
      // also re-check shortly in case the "removal" was a hiccup.
      if (item.status === 'copying') transition(item, 'waiting-usb', { progress: 0 });
      setTimeout(() => void runCopies(), 5000);
      return 'stop';
    }
    if (isCode(err, 'usb-readonly')) {
      // Lock switch on: park everything with a note; retried when the stick changes.
      transition(item, 'waiting-usb', { progress: 0, error: err.message });
      return 'stop';
    }
    const shown = userMessage(err, 'copy to USB');
    const d = deps!.usb.writableDrive();
    const incident = recordIncident('C', err, { song: item.title, fs: d?.fsType, free: d?.freeBytes, replace: item.replaceRelPath }, shown);
    transition(item, 'error', { progress: 0, error: shown, errorDetail: err instanceof AppError ? err.detail : String(err), incident });
    return 'next';
  } finally {
    controllers.delete(item.id);
  }
}

function scheduleAutoRemove(id: string): void {
  setTimeout(() => {
    const idx = queue.findIndex(i => i.id === id);
    if (idx !== -1 && queue[idx]!.status === 'complete') { queue.splice(idx, 1); notify(); }
  }, 6000);
}
