/**
 * Download queue — a two-stage pipeline, persisted to disk.
 *
 *   Stage 1 (download worker): yt-dlp + ffmpeg → local staging folder.
 *     Runs whether or not a USB is plugged in. One at a time, so a slow PC
 *     gives its full CPU/bandwidth to the current song.
 *   Stage 2 (copy worker): staged MP3 → USB (atomic, see usbWriter.ts).
 *     Runs whenever the stick is present; overlaps with stage 1 of the next
 *     song (one is network/CPU-bound, the other USB-I/O-bound).
 *
 * The queue survives restarts (queue.json). Items that were mid-download
 * restart; items already converted wait for the USB without re-downloading.
 * Everything starts automatically — there is no "start" button to forget.
 */

import { join } from 'path';
import type { QueueItem, QueueStatus } from '../shared/types';
import { DATA_DIR } from './paths';
import { JsonStore, isObj, num, str } from './store';
import { addToBackup, videoKey } from './data';
import {
  downloadToStaging, findStagedFile, cleanupItemFiles, YtdlpError, ToolsNotReadyError,
} from './ytdlp';
import { healAfterFailure, getToolsStatus, ensureTool, runToolMaintenance } from './tools';
import { copyToUsb, UsbFullError, UsbGoneError } from './usbWriter';
import type { DriveInternal } from './usb';

// --------------------------------------------------------------------------
// Persistence
// --------------------------------------------------------------------------

const STATUSES: QueueStatus[] = ['pending', 'downloading', 'converting', 'waiting-usb', 'copying', 'complete', 'error', 'cancelled'];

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
      addedAt: num(r['addedAt']) ?? Date.now(),
    });
  }
  return out;
}

const store = new JsonStore<QueueItem[]>(join(DATA_DIR, 'queue.json'), () => [], normalizeQueue, 1000);
const queue: QueueItem[] = store.get();
const attempts = new Map<string, number>();

// Recover from a crash / app close mid-way.
for (const item of queue) {
  if (item.status === 'downloading' || item.status === 'converting') {
    cleanupItemFiles(item.id);
    Object.assign(item, { status: 'pending', progress: 0 });
  } else if (item.status === 'copying' || item.status === 'waiting-usb') {
    Object.assign(item, findStagedFile(item.id)
      ? { status: 'waiting-usb', progress: 0 }
      : { status: 'pending', progress: 0 });
  } else if (item.status === 'complete') {
    item.status = 'cancelled'; // filtered out below
  }
}
for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.status === 'complete' || (queue[i]!.status === 'cancelled' && !queue[i]!.error)) queue.splice(i, 1);
store.set(queue);

// --------------------------------------------------------------------------
// Dependencies injected by index.ts (avoids import cycles)
// --------------------------------------------------------------------------

export interface QueueDeps {
  getTargetDrive: () => DriveInternal | null;
  canWriteUsb: () => boolean;
  onChange: (items: QueueItem[]) => void;
  onProgress: (id: string, progress: number, status: QueueStatus) => void;
  onCopied: () => void;
  onCopyStateChange: (busy: boolean) => void;
}

let deps: QueueDeps | null = null;

export function initQueue(d: QueueDeps): void {
  deps = d;
  kick();
}

function persist(): void { store.set(queue); }
function notify(): void { persist(); deps?.onChange(queue.map(i => ({ ...i }))); }

function patch(item: QueueItem, p: Partial<QueueItem>): void {
  Object.assign(item, p);
  notify();
}

// Progress ticks are frequent — send a light message, persist lazily.
let lastProgressSent = new Map<string, number>();
function progress(item: QueueItem, status: QueueStatus, pct: number): void {
  const changedStatus = item.status !== status;
  item.status = status;
  item.progress = Math.round(pct);
  if (changedStatus) { notify(); return; }
  const now = Date.now();
  if (now - (lastProgressSent.get(item.id) ?? 0) < 250 && pct < 100) return;
  lastProgressSent.set(item.id, now);
  deps?.onProgress(item.id, item.progress, status);
}

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

export function getQueue(): QueueItem[] { return queue.map(i => ({ ...i })); }

const ACTIVE: QueueStatus[] = ['pending', 'downloading', 'converting', 'waiting-usb', 'copying'];

export function addToQueue(items: { url: string; title: string; thumbnail?: string }[]): { added: number; skipped: number } {
  let added = 0, skipped = 0;
  const activeKeys = new Set(queue.filter(i => ACTIVE.includes(i.status)).map(i => videoKey(i.youtubeUrl)));
  for (const it of items) {
    const key = videoKey(it.url);
    if (!it.url || activeKeys.has(key)) { skipped++; continue; }
    activeKeys.add(key);
    queue.push({
      id: crypto.randomUUID(), youtubeUrl: it.url, title: it.title || 'Untitled',
      thumbnail: it.thumbnail, status: 'pending', progress: 0, addedAt: Date.now(),
    });
    added++;
  }
  if (added) { notify(); kick(); }
  return { added, skipped };
}

const controllers = new Map<string, AbortController>();

export function cancelQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || !ACTIVE.includes(item.status)) return;
  controllers.get(id)?.abort();
  cleanupItemFiles(id);
  patch(item, { status: 'cancelled', progress: 0, error: undefined, errorDetail: undefined });
}

export function retryQueueItem(id: string): void {
  const item = queue.find(i => i.id === id);
  if (!item || (item.status !== 'error' && item.status !== 'cancelled')) return;
  attempts.delete(id);
  patch(item, { status: findStagedFile(id) ? 'waiting-usb' : 'pending', progress: 0, error: undefined, errorDetail: undefined });
  kick();
}

export function removeQueueItem(id: string): void {
  const idx = queue.findIndex(i => i.id === id);
  if (idx === -1) return;
  if (ACTIVE.includes(queue[idx]!.status)) cancelQueueItem(id);
  cleanupItemFiles(id);
  queue.splice(idx, 1);
  notify();
}

export function clearFinished(): void {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!ACTIVE.includes(queue[i]!.status)) { cleanupItemFiles(queue[i]!.id); queue.splice(i, 1); }
  }
  notify();
}

export function isCopying(): boolean { return copyRunning; }

/** Wake both workers (new items, USB plugged in, tools became ready…). */
export function kick(): void {
  void runDownloads();
  void runCopies();
}

// --------------------------------------------------------------------------
// Stage 1: download + convert (local disk only)
// --------------------------------------------------------------------------

let downloadRunning = false;

async function runDownloads(): Promise<void> {
  if (downloadRunning || !deps) return;
  downloadRunning = true;
  try {
    while (true) {
      const item = queue.find(i => i.status === 'pending');
      if (!item) break;
      if (!getToolsStatus().ready) {
        // Tools are installing in the background; we are kicked again when ready.
        void ensureTool('ytdlp', { onlyIfMissing: true });
        void ensureTool('ffmpeg', { onlyIfMissing: true });
        void ensureTool('node', { onlyIfMissing: true });
        break;
      }

      const ctrl = new AbortController();
      controllers.set(item.id, ctrl);
      patch(item, { status: 'downloading', progress: 0, error: undefined, errorDetail: undefined });
      try {
        await downloadToStaging({
          id: item.id, youtubeUrl: item.youtubeUrl, signal: ctrl.signal,
          onProgress: (stage, pct) => { if (!ctrl.signal.aborted) progress(item, stage, pct); },
        });
        if (ctrl.signal.aborted) continue;
        patch(item, { status: 'waiting-usb', progress: 0 });
        void runCopies();
      } catch (err) {
        if (ctrl.signal.aborted) continue;
        if (err instanceof ToolsNotReadyError) {
          // A tool went missing (e.g. deleted by antivirus). Reinstall, and
          // stop here — we're kicked again once tools are ready. Never spin.
          patch(item, { status: 'pending', progress: 0 });
          void runToolMaintenance();
          break;
        }
        await handleDownloadError(item, err);
      } finally {
        controllers.delete(item.id);
      }
    }
  } finally {
    downloadRunning = false;
  }
}

async function handleDownloadError(item: QueueItem, err: unknown): Promise<void> {
  const detail = err instanceof YtdlpError ? err.detail : String(err);
  const n = (attempts.get(item.id) ?? 0) + 1;
  attempts.set(item.id, n);

  // Self-heal: YouTube changed → update yt-dlp right now and retry once.
  if (n <= 1 && (await healAfterFailure(detail))) {
    console.log(`[queue] yt-dlp updated after failure — retrying "${item.title}"`);
    patch(item, { status: 'pending', progress: 0 });
    return;
  }
  // Transient network issues: retry a couple of times with a pause.
  if (n <= 2 && /Network problem|timed out|Connection reset|temporarily/i.test(err instanceof Error ? err.message : '')) {
    patch(item, { status: 'pending', progress: 0 });
    await Bun.sleep(15_000);
    return;
  }
  patch(item, {
    status: 'error', progress: 0,
    error: err instanceof Error ? err.message : String(err),
    errorDetail: detail.slice(-4000),
  });
}

// --------------------------------------------------------------------------
// Stage 2: copy to USB
// --------------------------------------------------------------------------

let copyRunning = false;

async function runCopies(): Promise<void> {
  if (copyRunning || !deps) return;
  copyRunning = true;
  try {
    while (true) {
      const drive = deps.getTargetDrive();
      if (!drive || !deps.canWriteUsb()) break;
      const item = queue.find(i => i.status === 'waiting-usb' && !i.error);
      if (!item) break;

      const src = findStagedFile(item.id);
      if (!src) { patch(item, { status: 'pending', progress: 0 }); void runDownloads(); continue; }

      const ctrl = new AbortController();
      controllers.set(item.id, ctrl);
      deps.onCopyStateChange(true);
      progress(item, 'copying', 0);
      try {
        const filename = await copyToUsb({
          src, drive, title: item.title, signal: ctrl.signal,
          onProgress: pct => { if (!ctrl.signal.aborted) progress(item, 'copying', pct); },
        });
        cleanupItemFiles(item.id);
        addToBackup({ title: item.title, youtubeUrl: item.youtubeUrl, filename, thumbnail: item.thumbnail });
        patch(item, { status: 'complete', progress: 100, usbFilename: filename });
        deps.onCopied();
        scheduleAutoRemove(item.id);
      } catch (err) {
        if (ctrl.signal.aborted) continue;
        if (err instanceof UsbFullError) {
          // Keep it staged; show why it's waiting. Cleared when space frees up.
          patch(item, { status: 'waiting-usb', progress: 0, error: err.message });
          continue;
        }
        if (err instanceof UsbGoneError) { patch(item, { status: 'waiting-usb', progress: 0 }); break; }
        patch(item, { status: 'error', progress: 0, error: err instanceof Error ? err.message : String(err) });
      } finally {
        controllers.delete(item.id);
        deps.onCopyStateChange(false);
      }
    }
  } finally {
    copyRunning = false;
  }
}

/** Free space changed / new drive: let "USB full" items try again. */
export function retryWaitingForSpace(): void {
  let changed = false;
  for (const i of queue) if (i.status === 'waiting-usb' && i.error) { i.error = undefined; changed = true; }
  if (changed) notify();
  void runCopies();
}

function scheduleAutoRemove(id: string): void {
  setTimeout(() => {
    const idx = queue.findIndex(i => i.id === id);
    if (idx !== -1 && queue[idx]!.status === 'complete') { queue.splice(idx, 1); notify(); }
  }, 6000);
}

/** Abort in-flight work (on shutdown). */
export function stopAll(): void {
  for (const c of controllers.values()) c.abort();
  persist();
}
