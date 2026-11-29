/**
 * The app (loaded by index.ts once the single-instance lock is held): wires
 * the window, RPC, the USB controller, the download queue and tool
 * maintenance together. Holds no USB state of its own.
 *
 * Startup does as little as possible before the window appears: no child
 * processes, no network, no USB scan on the critical path. Tool checks,
 * the app update check and the first scan all run after the window is up.
 *
 * Every RPC handler returns a result object and never throws: failures carry
 * a user-facing `error`/`summary` built with `userMessage()` (see errors.ts).
 */

import { BrowserWindow, BrowserView, Updater, Utils, BuildConfig } from 'electrobun/bun';
import { extname, join } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import type { AppRPC, QueueItem, QueueStatus, RepairResult, ToolsStatus, UsbOperation } from '../shared/types';

import { flushAllStores, type JsonStore } from './store';
import { AppError, isCode, userMessage } from './errors';
import { recordIncident, buildReport, setReportSources, type Area } from './incidents';
import { settings, backup, getBackupList, removeFromBackup, findBackup, exportHistoryTo, importHistoryFrom } from './data';
import { LOG_DIR, flushLog } from './log';
import { fastDetection } from './usb';
import { resolveOnDrive, sanitizeFilename } from './usbWriter';
import { UsbController } from './usbController';
import { searchYoutube, getPreview, getCachedPreviewByKey, previewKey } from './ytdlp';
import { getToolsStatus, onToolsStatus, runToolMaintenance, stopToolMaintenance } from './tools';
import { boostSelf } from './winapi';
import { releaseInstanceLock, watchFocusRequests } from './instance';
import {
  initQueue, getQueue, addToQueue, cancelQueueItem, retryQueueItem, removeQueueItem,
  clearFinished, kick, retryWaitingForSpace, stopAll, resumeNow,
  retryAllFailed, cancelAllWaiting, getQueueItemDetail,
} from './queue';
import { legacySanitize } from './health';

const ok = { success: true } as const;
/** A failure the user will see: plain message + phone-friendly problem code (see incidents.ts). */
function problem(area: Area, e: unknown, context: string, data: Record<string, string | number | undefined> = {}) {
  const error = userMessage(e, context);
  return { error, incident: recordIncident(area, e, { action: context, ...data }, error) };
}
const fail = (e: unknown, context: string, area: Area = 'A') => ({ success: false, ...problem(area, e, context) });

// --------------------------------------------------------------------------
// USB controller
// --------------------------------------------------------------------------

const usb = new UsbController({
  onChange: () => scheduleUsbPush(),
  onReady: () => { retryWaitingForSpace(); kick(); },
  onSpaceFreed: () => retryWaitingForSpace(),
  onHistoryChanged: () => send(s => s.backupChanged({})),
  requeueReplacements: (items, driveId) => {
    const byId = new Map(findBackup(items.map(i => i.historyId)).map(b => [b.id, b]));
    return addToQueue(items.flatMap(i => {
      const b = byId.get(i.historyId);
      return b ? [{ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail, replaceRelPath: i.replaceRelPath, replaceDriveId: driveId }] : [];
    })).added;
  },
  requeueAll: () => addToQueue(backup.get().map(b => ({ url: b.youtubeUrl, title: b.title, thumbnail: b.thumbnail }))).added,
});

// Push USB status to the UI at most every 100 ms; include the (possibly
// large) song list only when it changed since the last push. The stick is
// polled every 2 s and almost every poll finds nothing new: an identical
// status isn't sent at all, so the UI does no work (and no redraw) for it.
let pushedSongsVersion = -1;
let pushedUsbSig = '';
let usbPushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleUsbPush(): void {
  if (usbPushTimer) return;
  usbPushTimer = setTimeout(() => {
    usbPushTimer = null;
    const include = pushedSongsVersion !== usb.getSongsVersion();
    const status = usb.status(include);
    const { songs: _songs, ...rest } = status;
    const sig = JSON.stringify(rest);
    if (!include && sig === pushedUsbSig) return;
    pushedUsbSig = sig;
    if (include) pushedSongsVersion = usb.getSongsVersion();
    send(s => s.usbStatusChanged({ status }));
  }, 100);
}
function fullUsbStatus() {
  pushedSongsVersion = usb.getSongsVersion();
  const status = usb.status(true);
  // The UI now has exactly this; the next push is compared against it.
  const { songs: _songs, ...rest } = status;
  pushedUsbSig = JSON.stringify(rest);
  return status;
}

/**
 * Eject/repair/format can outlast any RPC timeout (chkdsk on a big stick
 * takes minutes), so they start in the background and report back by message.
 */
let usbOpRunning: UsbOperation | null = null;
function startUsbOperation(op: UsbOperation, run: () => Promise<RepairResult>): { started: boolean; error?: string } {
  if (usbOpRunning) return { started: false, error: 'Another USB operation is already running.' };
  usbOpRunning = op;
  const area: Area = op === 'eject' ? 'U' : op === 'repair' ? 'R' : 'F';
  void run()
    .catch((e): RepairResult => { const p = problem(area, e, op); return { success: false, summary: p.error, incident: p.incident }; })
    .then(result => {
      if (!result.success && !result.cancelled && !result.incident) {
        // Repair/format report failure as a result, not a throw: classify it for the code.
        const kind = result.needsFormat ? 'usb-unreadable' : /unplugged|removed/i.test(result.summary) ? 'usb-absent' : 'usb-io';
        const u = usb.status(false);
        result.incident = recordIncident(area, new AppError(kind, result.summary), { action: op, fs: u.drive?.fsType, phase: u.phase }, result.summary);
      }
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

/** Build-time support contact (see electrobun.config.ts → runtime). */
const runtimeCfg = (BuildConfig.getSync().runtime ?? {}) as Record<string, unknown>;
const SUPPORT_EMAIL = typeof runtimeCfg['supportEmail'] === 'string' && /@/.test(runtimeCfg['supportEmail']) ? runtimeCfg['supportEmail'] : '';
const REPORT_FORM_KEY = typeof runtimeCfg['reportFormKey'] === 'string' ? runtimeCfg['reportFormKey'] : '';

function reportSubject(report: string, code?: string): string {
  const first = report.match(/^\[([A-Z0-9-]+)\][^\n]*\n\s+shown: ([^\n]*)/m);
  return `USB Music problem ${first?.[1] ?? code ?? ''}: ${first?.[2] ?? 'report'}`.slice(0, 140);
}

/** Where "Report on GitHub" opens a pre-filled new issue (this app's repository). */
const ISSUES_URL = 'https://github.com/nadavhames/usb-music-manager/issues/new';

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
      ejectUsb: ({ driveId }) => startUsbOperation('eject', async () => {
        try { await usb.eject(driveId); return { success: true, summary: 'USB ejected — safe to unplug.' }; }
        catch (e) { const p = problem('U', e, 'eject'); return { success: false, summary: p.error, incident: p.incident }; }
      }),
      repairUsb: ({ driveId }) => startUsbOperation('repair', () => usb.repair(driveId)),
      formatUsb: ({ driveId }) => startUsbOperation('format', () => usb.format(driveId)),
      async deleteSong({ relPath, driveId }) {
        try { await usb.deleteSong(relPath, driveId); return ok; } catch (e) { return fail(e, 'delete song', 'U'); }
      },
      async deleteSongs({ relPaths, driveId }) {
        try { return { deleted: await usb.deleteSongs(relPaths, driveId) }; }
        catch (e) { return { deleted: 0, ...problem('U', e, 'delete songs', { count: relPaths.length }) }; }
      },
      openUsbFolder() {
        const p = usb.readyPath();
        if (!p) return { success: false, error: 'No USB plugged in.' };
        return { success: Utils.openPath(p) };
      },

      // ── YouTube ──
      async searchYoutube({ query, count }) {
        try { return await searchYoutube(query, count); }
        catch (e) {
          if (isCode(e, 'tools-not-ready')) void runToolMaintenance();
          const transient = isCode(e, 'tools-not-ready') || isCode(e, 'cancelled');
          const p = transient ? { error: userMessage(e, 'search'), incident: undefined } : problem('S', e, 'search', { query: query.slice(0, 120) });
          return { results: [], isLink: false, isPlaylist: false, ...p, errorCode: e instanceof AppError ? e.code : 'internal' };
        }
      },
      async getYoutubePreviewUrl({ youtubeUrl }) {
        try {
          await getPreview(youtubeUrl);
          return { path: `preview/${previewKey(youtubeUrl)}` };
        } catch (e) {
          const transient = isCode(e, 'tools-not-ready') || isCode(e, 'cancelled');
          const p = transient ? { error: userMessage(e, 'preview'), incident: undefined } : problem('P', e, 'preview', { url: youtubeUrl });
          return { ...p, errorCode: e instanceof AppError ? e.code : 'internal' };
        }
      },

      // ── Queue ──
      addToQueue: ({ items }) => addToQueue(items.filter(i => /^https?:\/\//i.test(i.url))),
      cancelQueueItem: ({ id }) => { cancelQueueItem(id); return ok; },
      retryQueueItem: ({ id }) => { retryQueueItem(id); return ok; },
      removeQueueItem: ({ id }) => { removeQueueItem(id); return ok; },
      clearFinished: () => { clearFinished(); return ok; },
      retryAllFailed: () => ({ retried: retryAllFailed() }),
      cancelAllWaiting: () => ({ cancelled: cancelAllWaiting() }),
      getQueueItemDetail: ({ id }) => ({ detail: getQueueItemDetail(id) }),
      resumeDownloads: () => { resumeNow(); return ok; },
      getQueue: () => getQueue(),

      // ── History ──
      getBackupList: () => getBackupList(),
      removeFromBackup: ({ id }) => { removeFromBackup(id); return ok; },
      restoreFromBackup({ ids }) {
        const onUsb = new Set(usb.getSongs().map(s => s.relPath.toLowerCase()));
        const wanted = findBackup(ids);
        // Match every name a song could have on the stick (incl. the old app's naming).
        const present = (b: { filename: string; title: string }) =>
          [b.filename, `${legacySanitize(b.title)}.mp3`, `${sanitizeFilename(b.title)}.mp3`, `Music/${sanitizeFilename(b.title)}.mp3`]
            .some(n => onUsb.has(n.toLowerCase()));
        const items = wanted
          .filter(s => !present(s))
          .map(s => ({ url: s.youtubeUrl, title: s.title, thumbnail: s.thumbnail }));
        const res = addToQueue(items);
        return { added: res.added, skipped: res.skipped + (wanted.length - items.length) };
      },

      exportHistory() {
        try {
          const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.';
          const dir = existsSync(join(home, 'Documents')) ? join(home, 'Documents') : home;
          mkdirSync(dir, { recursive: true });
          const path = join(dir, `USB Music History ${new Date().toISOString().slice(0, 10)}.json`);
          exportHistoryTo(path);
          Utils.showItemInFolder(path);
          return { path };
        } catch (e) { return problem('H', e, 'export History'); }
      },
      async importHistory() {
        try {
          const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '~/';
          const picked = await Utils.openFileDialog({
            startingFolder: existsSync(join(home, 'Documents')) ? join(home, 'Documents') : home,
            allowedFileTypes: 'json', canChooseFiles: true, canChooseDirectory: false, allowsMultipleSelection: false,
          });
          const file = picked.find(Boolean);
          if (!file) return { added: 0 };
          const added = importHistoryFrom(readFileSync(file, 'utf-8'));
          send(s => s.backupChanged({}));
          return { added };
        } catch (e) {
          if (e instanceof SyntaxError) return { added: 0, error: 'That file isn’t a History export.' };
          return { added: 0, ...problem('H', e, 'import History') };
        }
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
        support: { email: !!SUPPORT_EMAIL, oneClick: !!(SUPPORT_EMAIL && REPORT_FORM_KEY) },
      }),
      setTheme: ({ theme }) => { settings.update(s => { s.theme = theme; }); return {}; },
      getToolsStatus: () => getToolsStatus(),
      async checkAppUpdate() {
        try {
          const info = await Updater.getLocalInfo();
          if (!info.baseUrl || info.channel === 'dev') return { available: false, error: 'Updates are only available in installed builds.' };
          const res = await Updater.checkForUpdate();
          if (res?.updateAvailable) send(s => s.updateAvailable({ version: res.version || 'new version' }));
          return { available: !!res?.updateAvailable, version: res?.version };
        } catch (e) { return { available: false, ...problem('A', e, 'app update check') }; }
      },
      copyProblemReport({ code }) {
        try { Utils.clipboardWriteText(buildReport(code)); return ok; }
        catch (e) { return fail(e, 'copy problem report'); }
      },
      saveProblemReport({ code }) {
        try {
          const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '.';
          const dir = existsSync(join(home, 'Desktop')) ? join(home, 'Desktop') : home;
          const path = join(dir, `USB Music problem report${code ? ' ' + code : ''}.txt`);
          writeFileSync(path, buildReport(code), 'utf-8');
          Utils.showItemInFolder(path);
          return { path };
        } catch (e) { return problem('A', e, 'save problem report'); }
      },
      reportOnGithub({ code }) {
        try {
          const report = buildReport(code);
          Utils.clipboardWriteText(report);
          // GitHub limits link length, so the link carries a summary and the
          // full report is pasted from the clipboard.
          const summary = report.split('\n--- Log')[0]!.slice(0, 3500);
          const first = summary.match(/^\[([A-Z0-9-]+)\][^\n]*\n\s+shown: ([^\n]*)/m);
          const title = `[${first?.[1] ?? code ?? 'problem'}] ${first?.[2] ?? 'Problem report'}`.slice(0, 120);
          const body = `<!-- Paste the full report (already copied to your clipboard) below this line, then click "Submit new issue". -->\n\n\n<details><summary>Summary</summary>\n\n\`\`\`\n${summary}\n\`\`\`\n</details>\n`;
          const url = `${ISSUES_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
          return { success: Utils.openExternal(url) };
        } catch (e) { return fail(e, 'report on GitHub'); }
      },
      getEmailReport({ code }) {
        const report = buildReport(code);
        return { subject: reportSubject(report, code), report, formKey: REPORT_FORM_KEY || undefined };
      },
      openReportEmail({ code }) {
        if (!SUPPORT_EMAIL) return { success: false, error: 'No support email was set up for this copy of the app.' };
        try {
          const report = buildReport(code);
          Utils.clipboardWriteText(report);
          // mailto links are short on Windows (~2,000 chars): a summary goes in
          // the body; the full report is pasted from the clipboard.
          const summary = report.split('\n--- Recent problems')[0]!.slice(0, 900);
          const body = `Please describe what you were doing:\n\n\n--- Paste the full report below (it is already copied — press Ctrl+V) ---\n\n\n${summary}`;
          const url = `mailto:${encodeURIComponent(SUPPORT_EMAIL)}?subject=${encodeURIComponent(reportSubject(report, code))}&body=${encodeURIComponent(body)}`;
          return { success: Utils.openExternal(url) };
        } catch (e) { return fail(e, 'email problem report'); }
      },
      openLogsFolder() {
        flushLog();
        mkdirSync(LOG_DIR, { recursive: true });
        return { success: Utils.openPath(LOG_DIR) };
      },
      checkToolUpdates() {
        void runToolMaintenance({ force: true });
        return { started: true };
      },

      // ── App update ──
      async applyUpdate() {
        try {
          await Updater.downloadUpdate();
          if (Updater.updateInfo()?.updateReady) {
            // Never restart in the middle of writing a song to the stick.
            await waitUntil(() => !usb.isCopying() && !usbOpRunning, 5 * 60_000);
            shutdownWork();
            await Updater.applyUpdate();
          }
          return ok;
        } catch (e) { return fail(e, 'app update', 'A'); }
      },
      closeNow() {
        forceClose = true;
        win.close();
        return {};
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

let windowFocused = true;
win.on('focus', () => { windowFocused = true; });
win.on('blur', () => { windowFocused = false; });

type WebviewSend = NonNullable<typeof win.webview.rpc>['send'];
function send(fn: (s: WebviewSend) => void): void {
  const r = win.webview.rpc;
  if (r) { try { fn(r.send); } catch (e) { console.error('[rpc] send failed:', e); } }
}

// --------------------------------------------------------------------------
// Wiring (after the window exists)
// --------------------------------------------------------------------------

setReportSources({
  appVersion: () => appVersion,
  tools: () => getToolsStatus(),
  usb: () => usb.status(false),
  queue: () => getQueue(),
});

initQueue({
  usb,
  onHistoryChanged: () => send(s => s.backupChanged({})),
  onBatchCopied: n => {
    // Only worth interrupting someone who is looking at another window.
    if (windowFocused) return;
    try { Utils.showNotification({ title: 'Songs copied to your USB', body: `${n} song${n === 1 ? ' is' : 's are'} on your USB now.` }); }
    catch (e) { console.warn('[main] notification failed:', e); }
  },
  onChange: (items: QueueItem[]) => send(s => s.queueUpdated({ items })),
  onProgress: (id: string, progress: number, status: QueueStatus, note?: string) => send(s => s.queueProgress({ id, progress, status, note })),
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

// --------------------------------------------------------------------------
// Closing
//
// Closing while a song is being written to the stick, or while a repair /
// format runs, waits for that step to finish (the UI shows why, with a
// "Close now" button). Downloads in progress are simply stopped — they
// resume on the next launch. Child processes die with us (Job Object).
// --------------------------------------------------------------------------

let forceClose = false;
let closePending = false;

function busyReason(): 'copy' | 'repair' | 'format' | null {
  if (usbOpRunning === 'repair' || usbOpRunning === 'format') return usbOpRunning;
  return usb.isCopying() ? 'copy' : null;
}

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond() && Date.now() < end) await Bun.sleep(300);
}

let workStopped = false;
function shutdownWork(): void {
  if (workStopped) return;
  workStopped = true;
  stopToolMaintenance();
  usb.shutdown();
  stopAll();
  flushAllStores();
  releaseInstanceLock();
}

win.on('will-close', (event: unknown) => {
  const e = event as { response?: { allow: boolean } };
  const reason = busyReason();
  if (forceClose || !reason) { shutdownWork(); return; }
  e.response = { allow: false };
  if (closePending) return;
  closePending = true;
  send(s => s.closePending({ reason }));
  void waitUntil(() => busyReason() === null || forceClose, 30 * 60_000).then(() => {
    forceClose = true;
    win.close();
  });
});

// A second launch asks us to come to the front.
watchFocusRequests(() => {
  try { win.unminimize(); win.show(); win.focus(); } catch (e) { console.warn('[main] focus failed:', e); }
});

// Make sure nothing is lost however we exit.
process.on('exit', () => shutdownWork());
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));
