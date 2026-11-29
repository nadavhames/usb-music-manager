/**
 * The app (loaded by index.ts once the single-instance lock is held): wires
 * the USB controller, the download queue, tool maintenance and the window
 * together, and owns the app's lifecycle. Holds no USB state of its own.
 *
 *   rpc.ts         the window's requests
 *   usbBridge.ts   USB status pushes and long USB operations
 *   fileServer.ts  local audio server for playback and previews
 *   appUpdate.ts   version and self-update
 *
 * Startup does as little as possible before the window appears: no child
 * processes, no network, no USB scan on the critical path. Tool checks,
 * the app update check and the first scan all run after the window is up.
 */

import { BrowserWindow, Utils } from 'electrobun/bun';
import type { QueueItem, QueueStatus, ToolsStatus } from '../shared/types';

import { flushAllStores } from './store';
import { setReportSources } from './incidents';
import { backup, findBackup } from './data';
import { fastDetection } from './usb';
import { UsbController } from './usbController';
import { UsbOperations, UsbStatusPush } from './usbBridge';
import { startFileServer } from './fileServer';
import { createAppRpc } from './rpc';
import { appVersion, checkForAppUpdate, loadAppVersion } from './appUpdate';
import { getToolsStatus, onToolsStatus, runToolMaintenance, stopToolMaintenance } from './tools';
import { boostSelf } from './winapi';
import { releaseInstanceLock, watchFocusRequests } from './instance';
import { waitUntil } from './retry';
import { AppError } from './errors';
import { initQueue, getQueue, addToQueue, kick, retryParked, stopAll } from './queue';

// --------------------------------------------------------------------------
// USB
// --------------------------------------------------------------------------

const usb = new UsbController({
  onChange: () => usbPush.schedule(),
  onReady: () => { retryParked(); kick(); },
  onSpaceFreed: () => retryParked(),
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

const usbPush = new UsbStatusPush(usb, status => send(s => s.usbStatusChanged({ status })));
const usbOps = new UsbOperations(usb, (op, result) => {
  send(s => s.usbOperationResult({ op, result }));
  if (op === 'repair' || op === 'format') send(s => s.backupChanged({}));
});

// --------------------------------------------------------------------------
// Window
// --------------------------------------------------------------------------

const win = new BrowserWindow({
  title: 'USB Music Manager',
  url: 'views://mainview/index.html',
  // No x/y → centered; 1000×680 fits a 1366×768 laptop with the taskbar.
  frame: { width: 1000, height: 680 },
  rpc: createAppRpc({
    usb, usbPush, usbOps,
    // readyPath, not writableDrive: songs on a locked (read-only) stick play too.
    fileServer: startFileServer(() => usb.readyPath()),
    historyChanged: () => send(s => s.backupChanged({})),
    updateAvailable: version => send(s => s.updateAvailable({ version })),
    prepareForRestart: async () => {
      // Never restart in the middle of writing a song to the stick (or ejecting, repairing, formatting).
      const idle = await waitUntil(() => !usb.isCopying() && usbOps.current === null, 5 * 60_000, 300);
      // A repair or format can take longer: never cut it off; the user updates afterwards.
      if (!idle) throw new AppError('usb-busy', 'The USB is still being repaired or formatted. Update again when it finishes.');
      shutdownWork();
    },
    closeNow: () => { forceClose = true; win.close(); },
  }),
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
  appVersion,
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
void loadAppVersion();

// Background timers, cleared on shutdown.
const timers: ReturnType<typeof setTimeout>[] = [];

// USB: first poll right away (FFI: microseconds), then keep polling.
void usb.poll();
void fastDetection().then(fast => {
  if (!workStopped) timers.push(setInterval(() => void usb.poll(), fast ? 2_000 : 8_000));
});

// Tools: check yt-dlp on EVERY launch (diligence), shortly after the window
// is up so startup is never slowed; installs anything missing.
timers.push(setTimeout(() => void runToolMaintenance({ checkYtdlpNow: true }), 1_500));

// App self-update: check after startup and every 6 hours.
async function backgroundUpdateCheck(): Promise<void> {
  try {
    const r = await checkForAppUpdate();
    if (r.version) send(s => s.updateAvailable({ version: r.version! }));
  } catch (e) {
    console.warn('[update] check failed:', e instanceof Error ? e.message : e);
  }
}
timers.push(setTimeout(() => void backgroundUpdateCheck(), 8_000));
timers.push(setInterval(() => void backgroundUpdateCheck(), 6 * 3_600_000));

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
  const op = usbOps.current;
  if (op === 'repair' || op === 'format') return op;
  return usb.isCopying() ? 'copy' : null;
}

let workStopped = false;
function shutdownWork(): void {
  if (workStopped) return;
  workStopped = true;
  for (const t of timers) clearTimeout(t); // clearTimeout also clears intervals
  stopToolMaintenance();
  usbPush.stop();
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
  void waitUntil(() => busyReason() === null || forceClose, 30 * 60_000, 300).then(() => {
    forceClose = true;
    win.close();
  });
});

// A second launch asks us to come to the front.
watchFocusRequests(() => {
  try { win.unminimize(); win.show(); win.focus(); } catch (e) { console.warn('[main] focus failed:', e); }
});

// A promise nobody handled is a bug, but it must not end the app in the
// middle of a copy: log it with its stack (it reaches app.log and reports).
process.on('unhandledRejection', e => console.error('[main] unhandled rejection (a bug):', e));

// Make sure nothing is lost however we exit.
process.on('exit', () => shutdownWork());
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(0));
