/**
 * Main process.
 *
 * Startup does as little as possible before the window appears: no child
 * processes, no network, no USB scan on the critical path. Tool setup,
 * update checks and the first scan all happen after the window is up.
 */

import { BrowserWindow, BrowserView, Updater } from 'electrobun/bun';
import { extname } from 'path';
import type { AppRPC, DriveInfo, QueueItem, QueueStatus, RepairResult, ToolsStatus, UsbHealth, UsbStatus } from '../shared/types';

import { flushAllStores, type JsonStore } from './store';
import { settings, backup, getBackupList, removeFromBackup, findBackup, applyHistoryFixes, rememberDrive } from './data';
import { checkUsbHealth } from './health';
import { boostSelf } from './winapi';
import { repairUsb, formatUsb } from './repair';
import { detectDrives, fastDetection, scanAudioFiles, type DriveInternal } from './usb';
import { cleanupPartials, deleteFromUsb, ejectDrive, resolveOnDrive } from './usbWriter';
import { searchYoutube, getPreviewUrl } from './ytdlp';
import { getToolsStatus, onToolsStatus, runToolMaintenance } from './tools';
import {
  initQueue, getQueue, addToQueue, cancelQueueItem, retryQueueItem, removeQueueItem,
  clearFinished, kick, retryWaitingForSpace, isCopying, stopAll,
} from './queue';

// --------------------------------------------------------------------------
// Local audio file server (127.0.0.1 only, random token, Range support)
//
// Streams USB audio to the webview's <audio> element without pushing bytes
// through RPC. The old server listened on all interfaces (anyone on the
// same Wi-Fi could fetch files) and had no Range support (seeking broke).
// --------------------------------------------------------------------------

const FILE_TOKEN = crypto.randomUUID().replace(/-/g, '');
const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.opus': 'audio/ogg', '.wma': 'audio/x-ms-wma',
};

const fileServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const prefix = `/${FILE_TOKEN}/`;
    if (!url.pathname.startsWith(prefix)) return new Response('Forbidden', { status: 403 });
    const drive = targetDrive();
    if (!drive) return new Response('No USB', { status: 404 });

    let rel: string;
    try { rel = decodeURIComponent(url.pathname.slice(prefix.length)); } catch { return new Response('Bad Request', { status: 400 }); }
    const full = resolveOnDrive(drive.path, rel);
    if (!full) return new Response('Forbidden', { status: 403 });

    const file = Bun.file(full);
    if (!(await file.exists())) return new Response('Not Found', { status: 404 });
    const size = file.size;
    const type = MIME[extname(full).toLowerCase()] ?? 'application/octet-stream';

    const range = req.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
    if (range) {
      let start = range[1] ? Number(range[1]) : NaN;
      let end = range[2] ? Number(range[2]) : size - 1;
      if (Number.isNaN(start)) { start = Math.max(0, size - end); end = size - 1; } // suffix range
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
      });
    }
    return new Response(file, { headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
  },
});

// --------------------------------------------------------------------------
// USB state
// --------------------------------------------------------------------------

let drives: DriveInternal[] = [];
let selected: DriveInternal | null = null;
let songs: UsbStatus['songs'] = [];
let songsVersion = 0;
let pushedSongsVersion = -1;
let scanning = false;
let lastScanErrors = 0;
let ejecting = false;
let repairing = false;
let repairStep: string | undefined;
let copyBusy = false;
let lastScanKey = '';
let ejectedLabel: string | undefined;
let lastFree = 0;
let health: UsbHealth | undefined;
let healthAbort: AbortController | null = null;

/** The drive we may read/write songs on (null while ejecting/repairing/unreadable). */
function targetDrive(): DriveInternal | null {
  return ejecting || repairing || !selected?.readable ? null : selected;
}

function usbStatus(includeSongs = true): UsbStatus {
  const drive = selected;
  const list = songs ?? [];
  const avg = list.length ? list.reduce((s, x) => s + x.size, 0) / list.length : 8 * 1024 * 1024;
  const strip = (d: DriveInternal): DriveInfo => ({
    id: d.id, path: d.path, label: d.label, fsType: d.fsType, totalBytes: d.totalBytes,
    freeBytes: d.freeBytes, readable: d.readable, problem: d.problem,
  });
  return {
    connected: !!drive,
    drives: drives.map(strip),
    drive: drive ? strip(drive) : undefined,
    songs: drive && includeSongs ? list : undefined,
    songsVersion,
    scanning,
    avgSongSizeBytes: avg,
    estimatedSongsFit: drive?.readable ? Math.max(0, Math.floor(drive.freeBytes / avg)) : undefined,
    isFull: drive?.readable ? drive.freeBytes < avg : undefined,
    busy: copyBusy,
    ejecting,
    health: drive ? health : undefined,
    checkingHealth: !!healthAbort,
    repairing,
    repairStep,
    ejectedLabel,
  };
}

let lastPushKey = '';
function pushUsb(force = false): void {
  const includeSongs = pushedSongsVersion !== songsVersion;
  const status = usbStatus(includeSongs);
  const key = JSON.stringify({ ...status, songs: undefined });
  if (!force && !includeSongs && key === lastPushKey) return;
  lastPushKey = key;
  if (includeSongs) pushedSongsVersion = songsVersion;
  send(r => r.usbStatusChanged({ status }));
}

async function rescan(): Promise<void> {
  const drive = selected;
  if (!drive || scanning || repairing) return;
  if (!drive.readable) { songs = []; songsVersion++; pushUsb(true); return; }
  scanning = true;
  pushUsb(true);
  try {
    const stats = { errors: 0 };
    const result = await scanAudioFiles(drive.path, stats);
    if (selected?.id === drive.id) { songs = result; songsVersion++; lastScanErrors = stats.errors; }
  } finally {
    scanning = false;
    pushUsb(true);
  }
}

/** Read-only health check; result is shown in the UI with a Repair button. */
async function runHealthCheck(): Promise<UsbHealth | undefined> {
  const drive = selected;
  if (!drive) return undefined;
  healthAbort?.abort();
  const ctrl = new AbortController();
  healthAbort = ctrl;
  pushUsb(true);
  try {
    const res = await checkUsbHealth(drive, songs ?? [], lastScanErrors, backup.get(),
      settings.get().knownDriveIds ?? [], ctrl.signal);
    if (ctrl.signal.aborted || selected?.id !== drive.id) return health;
    if (res.historyFixes.length) { applyHistoryFixes(res.historyFixes); send(s => s.backupChanged({})); }
    health = res.health;
    if (health.state !== 'ok') console.log(`[health] ${drive.path}: ${health.summary}`);
    return health;
  } catch (e) {
    console.error('[health] check failed:', e);
    return health;
  } finally {
    if (healthAbort === ctrl) healthAbort = null;
    pushUsb(true);
  }
}

let polling = false;
async function pollUsb(): Promise<void> {
  if (polling || ejecting || repairing) return;
  polling = true;
  try {
    drives = await detectDrives();
    if (ejectedLabel && drives.length) ejectedLabel = undefined;
    const pref = settings.get().selectedDriveId;
    const prevId = selected?.id;
    selected = drives.find(d => d.id === pref) ?? drives.find(d => d.id === prevId) ?? drives[0] ?? null;

    if (!selected) {
      if (prevId) { songs = []; songsVersion++; lastScanKey = ''; health = undefined; healthAbort?.abort(); }
      pushUsb();
      return;
    }

    const newlyAttached = selected.id !== prevId;
    if (newlyAttached) {
      songs = []; songsVersion++; health = undefined;
      healthAbort?.abort();
      if (!selected.readable) {
        lastScanKey = selected.id;
        void runHealthCheck();
        pushUsb();
        return;
      }
      // Unambiguous leftovers of interrupted copies: always safe to remove.
      await cleanupPartials(selected.path);
    }
    if (!selected.readable) { pushUsb(); return; }

    // Space was freed (e.g. files deleted in Explorer): retry "USB full" items.
    if (!newlyAttached && selected.freeBytes > lastFree + 1024 * 1024) retryWaitingForSpace();
    lastFree = selected.freeBytes;

    // Rescan only when something changed (and not while we're writing —
    // the copy worker triggers its own rescan when it finishes).
    const scanKey = `${selected.id}|${selected.freeBytes}`;
    if (newlyAttached || (scanKey !== lastScanKey && !copyBusy)) {
      lastScanKey = scanKey;
      if (newlyAttached) void rescan().then(() => runHealthCheck());
      else void rescan();
    }
    if (newlyAttached) { retryWaitingForSpace(); kick(); }
    pushUsb();
  } catch (e) {
    console.error('[usb] poll failed:', e);
  } finally {
    polling = false;
  }
}

// --------------------------------------------------------------------------
// RPC
// --------------------------------------------------------------------------

const ok = { success: true } as const;
const fail = (e: unknown) => ({ success: false, error: e instanceof Error ? e.message : String(e) });

let appVersion = 'dev';

const appRpc = BrowserView.defineRPC<AppRPC>({
  // yt-dlp search/preview can take a while on slow machines/connections.
  maxRequestTime: 120_000,
  handlers: {
    requests: {
      // ── USB ──
      getUsbStatus: () => { pushedSongsVersion = songsVersion; return usbStatus(true); },
      async refreshUsb() {
        lastScanKey = '';
        await pollUsb();
        await rescan();
        pushedSongsVersion = songsVersion;
        return usbStatus(true);
      },
      async selectDrive({ id }) {
        settings.update(s => { s.selectedDriveId = id; });
        await pollUsb();
        pushedSongsVersion = songsVersion;
        return usbStatus(true);
      },
      async ejectUsb() {
        const drive = selected;
        if (!drive) return { success: false, error: 'No USB connected.' };
        if (isCopying() || repairing) return { success: false, error: 'The USB is busy — wait a moment and try again.' };
        healthAbort?.abort();
        ejecting = true;
        pushUsb(true);
        try {
          await ejectDrive(drive);
          ejectedLabel = drive.label || drive.path;
          selected = null; songs = []; songsVersion++;
          return ok;
        } catch (e) {
          return fail(e);
        } finally {
          ejecting = false;
          await pollUsb();
          pushUsb(true);
        }
      },
      async checkUsbHealth() {
        lastScanKey = '';
        await pollUsb();
        await rescan();
        await runHealthCheck();
        pushedSongsVersion = songsVersion;
        return usbStatus(true);
      },
      async repairUsb(): Promise<RepairResult> {
        const drive = selected;
        if (!drive) return { success: false, summary: 'No USB connected.' };
        if (repairing) return { success: false, summary: 'A repair is already running.' };
        if (isCopying()) return { success: false, summary: 'A song is being copied — wait a moment and try again.' };
        const h = health ?? (await runHealthCheck());
        if (!h) return { success: false, summary: 'Could not check the USB.' };
        healthAbort?.abort();
        repairing = true;
        repairStep = 'Starting repair…';
        pushUsb(true);
        try {
          const res = await repairUsb(drive, h, {
            setStep: step => { repairStep = step; pushUsb(true); },
            redetect: async () => {
              await Bun.sleep(1500); // let Windows remount the volume
              for (let i = 0; i < 10; i++) {
                drives = await detectDrives();
                const d = drives.find(x => x.id === drive.id) ?? drives.find(x => x.path === drive.path) ?? null;
                if (d) { selected = d; return d; }
                await Bun.sleep(1000);
              }
              return null;
            },
            recheck: async d => {
              const stats = { errors: 0 };
              songs = await scanAudioFiles(d.path, stats); songsVersion++;
              const r = await checkUsbHealth(d, songs, stats.errors, backup.get(), settings.get().knownDriveIds ?? [], new AbortController().signal);
              if (r.historyFixes.length) applyHistoryFixes(r.historyFixes);
              return r.health;
            },
            requeue: ids => addToQueue(findBackup(ids).map(b => ({ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }))).added,
          });
          return res;
        } catch (e) {
          return { success: false, summary: `Repair failed: ${e instanceof Error ? e.message : String(e)}` };
        } finally {
          repairing = false;
          repairStep = undefined;
          lastScanKey = '';
          selected = null; // force "newly attached" → fresh scan + health check
          await pollUsb();
          send(s => s.backupChanged({}));
        }
      },
      async formatUsb(): Promise<RepairResult> {
        const drive = selected;
        if (!drive) return { success: false, summary: 'No USB connected.' };
        if (repairing || isCopying()) return { success: false, summary: 'Busy — try again in a moment.' };
        healthAbort?.abort();
        repairing = true;
        repairStep = 'Formatting the USB (Windows will ask for permission)…';
        pushUsb(true);
        try {
          const r = await formatUsb(drive, drive.readable ? drive.label : 'MUSIC');
          if (r.cancelled) return { success: false, cancelled: true, summary: 'Formatting needs your permission — choose “Yes” when Windows asks.' };
          if (!r.ok) return { success: false, summary: 'Windows could not format this USB. It may be physically damaged — try another stick.' };
          // Put every song from History back.
          const all = backup.get().map(b => ({ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }));
          const { added } = addToQueue(all);
          return { success: true, requeued: added, summary: `USB formatted. Putting ${added} song${added === 1 ? '' : 's'} back from your History.` };
        } finally {
          repairing = false;
          repairStep = undefined;
          lastScanKey = '';
          selected = null;
          await Bun.sleep(1500);
          await pollUsb();
        }
      },
      async deleteSong({ relPath }) {
        const drive = targetDrive();
        if (!drive) return { success: false, error: 'No USB connected.' };
        try {
          await deleteFromUsb(drive.path, relPath);
          songs = (songs ?? []).filter(s => s.relPath !== relPath);
          songsVersion++;
          drives = await detectDrives();
          selected = drives.find(d => d.id === drive.id) ?? null;
          lastScanKey = selected ? `${selected.id}|${selected.freeBytes}` : '';
          pushUsb(true);
          retryWaitingForSpace();
          return ok;
        } catch (e) { return fail(e); }
      },

      // ── YouTube ──
      async searchYoutube({ query }) {
        try { return { results: await searchYoutube(query) }; }
        catch (e) { return { results: [], error: e instanceof Error ? e.message : String(e) }; }
      },
      async getYoutubePreviewUrl({ youtubeUrl }) {
        try { return { url: await getPreviewUrl(youtubeUrl) }; }
        catch (e) { return { url: '', error: e instanceof Error ? e.message : String(e) }; }
      },

      // ── Queue ──
      addToQueue: ({ items }) => addToQueue(items),
      cancelQueueItem: ({ id }) => { cancelQueueItem(id); return ok; },
      retryQueueItem: ({ id }) => { retryQueueItem(id); return ok; },
      removeQueueItem: ({ id }) => { removeQueueItem(id); return ok; },
      clearFinished: () => { clearFinished(); return ok; },
      getQueue: () => getQueue(),

      // ── Backup ──
      getBackupList: () => getBackupList(),
      removeFromBackup: ({ id }) => { removeFromBackup(id); return ok; },
      restoreFromBackup({ ids }) {
        // Skip songs whose file is already on the stick.
        const onUsb = new Set((songs ?? []).map(s => s.filename.toLowerCase()));
        const items = findBackup(ids)
          .filter(s => !onUsb.has(s.filename.toLowerCase()))
          .map(s => ({ url: s.youtubeUrl, title: s.title, thumbnail: s.thumbnail }));
        const res = addToQueue(items);
        return { added: res.added, skipped: res.skipped + (ids.length - items.length) };
      },

      // ── Settings / tools ──
      getSettings: () => ({
        theme: settings.get().theme,
        fileServerPort: fileServer.port ?? 0,
        fileServerToken: FILE_TOKEN,
        appVersion,
        recoveredFiles: ([settings, backup] as JsonStore<unknown>[])
          .filter(s => s.recoveredFrom === 'backup')
          .map(s => s.file),
      }),
      setTheme: ({ theme }) => { settings.update(s => { s.theme = theme; }); return {}; },
      getToolsStatus: () => getToolsStatus(),
      async checkToolUpdates() {
        await runToolMaintenance({ force: true });
        return getToolsStatus();
      },

      // ── App update ──
      async applyUpdate() {
        try {
          await Updater.downloadUpdate();
          if (Updater.updateInfo()?.updateReady) {
            flushAllStores();
            await Updater.applyUpdate();
          }
          return ok;
        } catch (e) { return fail(e); }
      },
    },
    messages: {
      log: ({ msg }) => console.log('[renderer]', msg),
    },
  },
});

// --------------------------------------------------------------------------
// Window
// --------------------------------------------------------------------------

const win = new BrowserWindow({
  title: 'USB Music Manager',
  url: 'views://mainview/index.html',
  // No x/y → centered; 1000×680 fits a 1366×768 laptop with the taskbar.
  frame: { width: 1000, height: 680 },
  rpc: appRpc,
});

type WebviewSend = NonNullable<typeof win.webview.rpc>['send'];
function send(fn: (s: WebviewSend) => void): void {
  const r = win.webview.rpc;
  if (r) { try { fn(r.send); } catch (e) { console.error('[rpc] send failed:', e); } }
}

// --------------------------------------------------------------------------
// Wiring
// --------------------------------------------------------------------------

initQueue({
  getTargetDrive: targetDrive,
  canWriteUsb: () => targetDrive() !== null,
  onChange: (items: QueueItem[]) => send(s => s.queueUpdated({ items })),
  onProgress: (id: string, progress: number, status: QueueStatus) => send(s => s.queueProgress({ id, progress, status })),
  onCopied: () => {
    if (selected) rememberDrive(selected.id);
    send(s => s.backupChanged({}));
    lastScanKey = '';
    void pollUsb();
  },
  onCopyStateChange: busy => { copyBusy = busy; pushUsb(); },
});

let wasReady = getToolsStatus().ready;
onToolsStatus((status: ToolsStatus) => {
  send(s => s.toolsStatusChanged({ status }));
  if (status.ready && !wasReady) kick();
  wasReady = status.ready;
});

// Ask Windows to favour this app (Above Normal — see winapi.ts for why not higher).
void boostSelf();

// First poll right away (FFI: microseconds), then keep polling.
void pollUsb();
void fastDetection().then(fast => setInterval(() => void pollUsb(), fast ? 2_000 : 8_000));

// Tools: install/update in the background shortly after the window shows.
setTimeout(() => void runToolMaintenance(), 1_500);

// App self-update: check after startup and every 6 hours.
async function checkAppUpdate(): Promise<void> {
  try {
    const info = await Updater.getLocalInfo();
    appVersion = info.version || appVersion;
    if (!info.baseUrl || info.channel === 'dev') return;
    const res = await Updater.checkForUpdate();
    if (res?.updateAvailable) send(s => s.updateAvailable({ version: res.version || 'new version' }));
  } catch { /* updater only works in packaged builds */ }
}
setTimeout(() => void checkAppUpdate(), 8_000);
setInterval(() => void checkAppUpdate(), 6 * 3_600_000);

// Make sure nothing is lost on exit.
process.on('exit', () => { stopAll(); flushAllStores(); });
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));

