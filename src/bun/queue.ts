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
import { addToBackup, videoKey } from './data';
import { downloadToStaging, findStagedFile, cleanupItemFiles, sweepOrphans } from './ytdlp';
import { healAfterFailure, getToolsStatus, ensureFreshYtdlp, runToolMaintenance } from './tools';
import { copyToUsb } from './usbWriter';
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
  'complete':    [],
  'error':       ['pending', 'waiting-usb'],
  'cancelled':   ['pending', 'waiting-usb'],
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
      replaceRelPath: str(r['replaceRelPath']),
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
  onProgress: (id: string, progress: number, status: QueueStatus) => void;
}

let deps: QueueDeps | null = null;

export function initQueue(d: QueueDeps): void {
  deps = d;
  kick();
}

function notify(immediate = false): void {
  store.set(queue, { immediate });
  deps?.onChange(queue.map(i => ({ ...i })));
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
function progress(item: QueueItem, pct: number): void {
  item.progress = Math.round(pct);
  const now = Date.now();
  if (now - (lastProgressSent.get(item.id) ?? 0) < 250 && pct < 100) return;
  lastProgressSent.set(item.id, now);
  deps?.onProgress(item.id, item.progress, item.status);
}

const isLive = (item: QueueItem) => queue.includes(item);

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

export function getQueue(): QueueItem[] { return queue.map(i => ({ ...i })); }

export interface NewItem { url: string; title: string; thumbnail?: string; replaceRelPath?: string }

export function addToQueue(items: NewItem[]): { added: number; skipped: number } {
  let added = 0, skipped = 0;
  const activeKeys = new Set(queue.filter(i => ACTIVE.includes(i.status)).map(i => videoKey(i.youtubeUrl)));
  for (const it of items) {
    const key = videoKey(it.url);
    if (!it.url || activeKeys.has(key)) { skipped++; continue; }
    activeKeys.add(key);
    queue.push({
      id: crypto.randomUUID(), youtubeUrl: it.url, title: it.title || 'Untitled',
      thumbnail: it.thumbnail, replaceRelPath: it.replaceRelPath, status: 'pending', progress: 0, addedAt: Date.now(),
    });
    added++;
  }
  if (added) { notify(); kick(); }
  return { added, skipped };
}

export function cancelQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || !ACTIVE.includes(item.status)) return;
  controllers.get(id)?.abort(); // the worker cleans up its own files
  if (item.status !== 'downloading' && item.status !== 'converting' && item.status !== 'copying') cleanupItemFiles(id);
  transition(item, 'cancelled', { progress: 0, error: undefined, errorDetail: undefined });
}

export function retryQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || (item.status !== 'error' && item.status !== 'cancelled')) return;
  attempts.delete(id);
  transition(item, findStagedFile(id) ? 'waiting-usb' : 'pending', { progress: 0, error: undefined, errorDetail: undefined });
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
export function retryWaitingForSpace(): void {
  for (const i of queue) if (i.status === 'waiting-usb' && i.error) transition(i, 'waiting-usb', { error: undefined });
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

async function runDownloads(): Promise<void> {
  if (downloadRunning || !deps) return;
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

const nextPending = () => queue.find(i => i.status === 'pending');

async function downloadOne(item: QueueItem): Promise<'next' | 'stop'> {
  const ctrl = new AbortController();
  controllers.set(item.id, ctrl);
  transition(item, 'downloading', { progress: 0, error: undefined, errorDetail: undefined });
  try {
    await downloadToStaging({
      id: item.id, youtubeUrl: item.youtubeUrl, signal: ctrl.signal,
      onProgress: (stage, pct) => {
        if (ctrl.signal.aborted || !isLive(item)) return;
        if (stage === 'converting' && item.status === 'downloading') transition(item, 'converting', { progress: 0 });
        else progress(item, pct);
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

async function onDownloadError(item: QueueItem, err: unknown): Promise<'next' | 'stop'> {
  if (isCode(err, 'tools-not-ready')) {
    // A tool went missing (e.g. removed by antivirus). Reinstall; we're
    // kicked again when tools are ready. Never spin on it.
    transition(item, 'pending', { progress: 0 });
    void runToolMaintenance();
    return 'stop';
  }
  const detail = err instanceof AppError ? (err.detail ?? err.message) : String(err);
  const n = (attempts.get(item.id) ?? 0) + 1;
  attempts.set(item.id, n);

  // Self-heal: YouTube changed → update yt-dlp right now and retry once.
  if (n === 1 && (await healAfterFailure(detail))) {
    console.log(`[queue] yt-dlp updated after a failure — retrying "${item.title}"`);
    transition(item, 'pending', { progress: 0 });
    return 'next';
  }
  // Transient network trouble: retry twice, pausing so we don't hammer.
  if (n <= 2 && isCode(err, 'network')) {
    transition(item, 'pending', { progress: 0 });
    await Bun.sleep(15_000);
    return 'next';
  }
  transition(item, 'error', { progress: 0, error: userMessage(err, 'download'), errorDetail: detail.slice(-4000) });
  return 'next';
}

// --------------------------------------------------------------------------
// Stage 2: copy to USB
// --------------------------------------------------------------------------

let copyRunning = false;

async function runCopies(): Promise<void> {
  if (copyRunning || !deps) return;
  copyRunning = true;
  try {
    while (deps.usb.writableDrive()) {
      const item = queue.find(i => i.status === 'waiting-usb' && !i.error);
      if (!item) break;
      if ((await copyOne(item)) === 'stop') break;
    }
  } finally {
    copyRunning = false;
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
      return await copyToUsb({
        src, drive, title: item.title, replaceRelPath: item.replaceRelPath,
        signal: both, onProgress: pct => progress(item, pct),
      });
    });
    // Order matters for crash safety: record success (queue + History, both
    // written immediately) BEFORE deleting the staged copy.
    addToBackup({ title: item.title, youtubeUrl: item.youtubeUrl, filename, thumbnail: item.thumbnail });
    if (isLive(item) && item.status === 'copying') transition(item, 'complete', { progress: 100, usbFilename: filename });
    cleanupItemFiles(item.id);
    scheduleAutoRemove(item.id);
    void usb.afterWrite();
    return 'next';
  } catch (err) {
    if (ctrl.signal.aborted || !isLive(item)) return 'next';
    if (isCode(err, 'usb-full')) {
      // Keep it staged and say why; retried when space frees up.
      transition(item, 'waiting-usb', { progress: 0, error: err.message });
      return 'next';
    }
    if (isCode(err, 'usb-absent') || isCode(err, 'usb-busy') || isCode(err, 'usb-unreadable')) {
      // Not this song's fault — wait for the stick. We're kicked on attach;
      // also re-check shortly in case the "removal" was a hiccup.
      if (item.status === 'copying') transition(item, 'waiting-usb', { progress: 0 });
      setTimeout(() => void runCopies(), 5000);
      return 'stop';
    }
    transition(item, 'error', { progress: 0, error: userMessage(err, 'copy to USB'), errorDetail: err instanceof AppError ? err.detail : String(err) });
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
