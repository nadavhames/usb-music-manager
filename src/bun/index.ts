/**
 * Main process: wires the window, RPC, the USB controller, the download
 * queue and tool maintenance together. Holds no USB state of its own.
 *
 * Startup does as little as possible before the window appears: no child
 * processes, no network, no USB scan on the critical path. Tool checks,
 * the app update check and the first scan all run after the window is up.
 *
 * Every RPC handler returns a result object and never throws: failures carry
 * a user-facing `error`/`summary` built with `userMessage()` (see errors.ts).
 */

import { BrowserWindow, BrowserView, Updater } from 'electrobun/bun';
import { extname } from 'path';
import type { AppRPC, QueueItem, QueueStatus, RepairResult, ToolsStatus, UsbOperation } from '../shared/types';

import { flushAllStores, type JsonStore } from './store';
import { userMessage } from './errors';
import { settings, backup, getBackupList, removeFromBackup, findBackup } from './data';
import { fastDetection } from './usb';
import { resolveOnDrive } from './usbWriter';
import { UsbController } from './usbController';
import { searchYoutube, getPreview, getCachedPreviewByKey, previewKey } from './ytdlp';
import { getToolsStatus, onToolsStatus, runToolMaintenance, stopToolMaintenance } from './tools';
import { boostSelf } from './winapi';
import {
  initQueue, getQueue, addToQueue, cancelQueueItem, retryQueueItem, removeQueueItem,
  clearFinished, kick, retryWaitingForSpace, stopAll,
} from './queue';

const ok = { success: true } as const;
const fail = (e: unknown, context: string) => ({ success: false, error: userMessage(e, context) });

// --------------------------------------------------------------------------
// USB controller
// --------------------------------------------------------------------------

const usb = new UsbController({
  onChange: () => scheduleUsbPush(),
  onReady: () => { retryWaitingForSpace(); kick(); },
  onSpaceFreed: () => retryWaitingForSpace(),
  onHistoryChanged: () => send(s => s.backupChanged({})),
  requeueReplacements: items => {
    const byId = new Map(findBackup(items.map(i => i.historyId)).map(b => [b.id, b]));
    return addToQueue(items.flatMap(i => {
      const b = byId.get(i.historyId);
      return b ? [{ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail, replaceRelPath: i.replaceRelPath }] : [];
    })).added;
  },
  requeueAll: () => addToQueue(backup.get().map(b => ({ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }))).added,
});

// Push USB status to the UI at most every 100 ms; include the (possibly
// large) song list only when it changed since the last push.
let pushedSongsVersion = -1;
let usbPushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleUsbPush(): void {
  if (usbPushTimer) return;
  usbPushTimer = setTimeout(() => {
    usbPushTimer = null;
    const include = pushedSongsVersion !== usb.getSongsVersion();
    if (include) pushedSongsVersion = usb.getSongsVersion();
    send(s => s.usbStatusChanged({ status: usb.status(include) }));
  }, 100);
}
function fullUsbStatus() {
  pushedSongsVersion = usb.getSongsVersion();
  return usb.status(true);
}

/**
 * Eject/repair/format can outlast any RPC timeout (chkdsk on a big stick
 * takes minutes), so they start in the background and report back by message.
 */
let usbOpRunning: UsbOperation | null = null;
function startUsbOperation(op: UsbOperation, run: () => Promise<RepairResult>): { started: boolean; error?: string } {
  if (usbOpRunning) return { started: false, error: 'Another USB operation is already running.' };
  usbOpRunning = op;
  void run()
    .catch(e => ({ success: false, summary: userMessage(e, op) }))
    .then(result => {
      send(s => s.usbOperationResult({ op, result }));
      if (op === 'repair' || op === 'format') send(s => s.backupChanged({}));
    })
    .finally(() => { usbOpRunning = null; });
  return { started: true };
}

// --------------------------------------------------------------------------
// Local audio file server (127.0.0.1 only, random token, Range support)
//
// Streams USB audio to the webview's <audio> element without pushing bytes
// through RPC. Only audio files inside the current stick are served.
// --------------------------------------------------------------------------

const FILE_TOKEN = crypto.randomUUID().replace(/-/g, '');
const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.opus': 'audio/ogg', '.wma': 'audio/x-ms-wma',
};

// Don't let WebView2 copy songs into its disk cache (pointless local disk
// writes and space on a slow PC; the file is right there on the stick).
const NO_CACHE = { 'Cache-Control': 'no-store' };

/**
 * YouTube previews are streamed through here: the stream URLs yt-dlp gets
 * often only work with the headers it negotiated, which the webview can't
 * send. Passes the player's Range header through (fast start + seeking),
 * buffers nothing, stores nothing, and stops when the player stops.
 */
async function proxyPreview(req: Request, key: string): Promise<Response> {
  const info = getCachedPreviewByKey(key);
  if (!info) return new Response('Preview expired', { status: 404 });
  const headers: Record<string, string> = { ...info.headers };
  const range = req.headers.get('range');
  if (range) headers['Range'] = range;
  try {
    const upstream = await fetch(info.mediaUrl, { headers, signal: req.signal });
    const out = new Headers(NO_CACHE);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return new Response('Upstream failed', { status: 502 });
  }
}

const fileServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const prefix = `/${FILE_TOKEN}/`;
    if (!url.pathname.startsWith(prefix)) return new Response('Forbidden', { status: 403 });
    if (url.pathname.startsWith(`${prefix}preview/`)) return proxyPreview(req, url.pathname.slice(prefix.length + 8));
    const drive = usb.writableDrive();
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
      if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      return new Response(file.slice(start, end + 1), {
        status: 206,
        headers: { ...NO_CACHE, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
      });
    }
    return new Response(file, { headers: { ...NO_CACHE, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
  },
});

// --------------------------------------------------------------------------
// RPC
// --------------------------------------------------------------------------

let appVersion = 'dev';

const appRpc = BrowserView.defineRPC<AppRPC>({
  // yt-dlp search/preview can take a while on slow machines/connections.
  maxRequestTime: 120_000,
  handlers: {
    requests: {
      // ── USB ──
      getUsbStatus: () => fullUsbStatus(),
      async refreshUsb() { await usb.poll(); await usb.scan(); return fullUsbStatus(); },
      async selectDrive({ id }) { await usb.selectDrive(id); return fullUsbStatus(); },
      async checkUsbHealth() { await usb.recheck(); return fullUsbStatus(); },
      ejectUsb: () => startUsbOperation('eject', async () => {
        try { await usb.eject(); return { success: true, summary: 'USB ejected — safe to unplug.' }; }
        catch (e) { return { success: false, summary: userMessage(e, 'eject') }; }
      }),
      repairUsb: () => startUsbOperation('repair', () => usb.repair()),
      formatUsb: () => startUsbOperation('format', () => usb.format()),
      async deleteSong({ relPath }) {
        try { await usb.deleteSong(relPath); return ok; } catch (e) { return fail(e, 'delete song'); }
      },

      // ── YouTube ──
      async searchYoutube({ query }) {
        try { return { results: await searchYoutube(query) }; }
        catch (e) { return { results: [], error: userMessage(e, 'search') }; }
      },
      async getYoutubePreviewUrl({ youtubeUrl }) {
        try {
          await getPreview(youtubeUrl);
          return { path: `preview/${previewKey(youtubeUrl)}` };
        } catch (e) { return { url: '', error: userMessage(e, 'preview') }; }
      },

      // ── Queue ──
      addToQueue: ({ items }) => addToQueue(items.filter(i => /^https?:\/\//i.test(i.url))),
      cancelQueueItem: ({ id }) => { cancelQueueItem(id); return ok; },
      retryQueueItem: ({ id }) => { retryQueueItem(id); return ok; },
      removeQueueItem: ({ id }) => { removeQueueItem(id); return ok; },
      clearFinished: () => { clearFinished(); return ok; },
      getQueue: () => getQueue(),

      // ── History ──
      getBackupList: () => getBackupList(),
      removeFromBackup: ({ id }) => { removeFromBackup(id); return ok; },
      restoreFromBackup({ ids }) {
        const onUsb = new Set(usb.getSongs().map(s => s.relPath.toLowerCase()));
        const wanted = findBackup(ids);
        const items = wanted
          .filter(s => !onUsb.has(s.filename.toLowerCase()))
          .map(s => ({ url: s.youtubeUrl, title: s.title, thumbnail: s.thumbnail }));
        const res = addToQueue(items);
        return { added: res.added, skipped: res.skipped + (wanted.length - items.length) };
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
      checkToolUpdates() {
        void runToolMaintenance({ force: true });
        return { started: true };
      },

      // ── App update ──
      async applyUpdate() {
        try {
          await Updater.downloadUpdate();
          if (Updater.updateInfo()?.updateReady) {
            stopAll();
            flushAllStores();
            await Updater.applyUpdate();
          }
          return ok;
        } catch (e) { return fail(e, 'app update'); }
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
// Wiring (after the window exists)
// --------------------------------------------------------------------------

initQueue({
  usb,
  onChange: (items: QueueItem[]) => send(s => s.queueUpdated({ items })),
  onProgress: (id: string, progress: number, status: QueueStatus) => send(s => s.queueProgress({ id, progress, status })),
});

let toolsWereReady = getToolsStatus().ready;
onToolsStatus((status: ToolsStatus) => {
  send(s => s.toolsStatusChanged({ status }));
  if (status.ready && !toolsWereReady) kick();
  toolsWereReady = status.ready;
});

// Ask Windows to favour this app (Above Normal — see winapi.ts for why not higher).
void boostSelf();

// USB: first poll right away (FFI: microseconds), then keep polling.
void usb.poll();
void fastDetection().then(fast => setInterval(() => void usb.poll(), fast ? 2_000 : 8_000));

// Tools: check yt-dlp on EVERY launch (diligence), shortly after the window
// is up so startup is never slowed; installs anything missing.
setTimeout(() => void runToolMaintenance({ checkYtdlpNow: true }), 1_500);

// App self-update: check after startup and every 6 hours.
async function checkAppUpdate(): Promise<void> {
  try {
    const info = await Updater.getLocalInfo();
    appVersion = info.version || appVersion;
    if (!info.baseUrl || info.channel === 'dev') return;
    const res = await Updater.checkForUpdate();
    if (res?.updateAvailable) send(s => s.updateAvailable({ version: res.version || 'new version' }));
  } catch (e) {
    console.warn('[update] check failed (normal for dev builds):', e instanceof Error ? e.message : e);
  }
}
setTimeout(() => void checkAppUpdate(), 8_000);
setInterval(() => void checkAppUpdate(), 6 * 3_600_000);

// Make sure nothing is lost on exit.
process.on('exit', () => { stopToolMaintenance(); usb.shutdown(); stopAll(); flushAllStores(); });
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));
