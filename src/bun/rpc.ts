/**
 * The window's requests (see AppRPC in shared/types.ts).
 *
 * Every handler returns a result object and never throws: failures carry a
 * user-facing `error`/`summary` and, if worth reporting, a problem code
 * (reportProblem → incidents.ts).
 */

import { BrowserView, Utils } from 'electrobun/bun';
import { mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { AppRPC } from '../shared/types';

import type { JsonStore } from './store';
import { errorCode, isCode, userMessage } from './errors';
import { reportProblem, type Area, type IncidentContext } from './incidents';
import { settings, soundOptions, backup, getBackupList, removeFromBackup, findBackup, exportHistoryTo, importHistoryFrom } from './data';
import { LOG_DIR, userFolder } from './paths';
import { flushLog } from './log';
import { sanitizeFilename } from './usbWriter';
import { titleFileNames } from './health';
import type { UsbController } from './usbController';
import type { UsbOperations, UsbStatusPush } from './usbBridge';
import { previewPath, type FileServer } from './fileServer';
import { searchYoutube, getPreview } from './ytdlp';
import { getToolsStatus, runToolMaintenance } from './tools';
import { checkForAppUpdate, installAppUpdate, loadAppVersion } from './appUpdate';
import { copyReport, emailReport, openGithubIssue, openReportEmail, saveReportToDesktop, supportOptions } from './support';
import {
  getQueue, addToQueue, cancelQueueItem, retryQueueItem, removeQueueItem,
  clearFinished, resumeNow, retryAllFailed, cancelAllWaiting, getQueueItemDetail,
} from './queue';

export interface RpcContext {
  usb: UsbController;
  usbPush: UsbStatusPush;
  usbOps: UsbOperations;
  fileServer: FileServer;
  historyChanged: () => void;
  updateAvailable: (version: string) => void;
  /** Before restarting into an update: wait for the stick to be idle, then stop work. */
  prepareForRestart: () => Promise<void>;
  /** Close the window even though a copy/repair is still running. */
  closeNow: () => void;
}

const ok = { success: true } as const;
const fail = (area: Area, e: unknown, action: string, context?: IncidentContext) =>
  ({ success: false, ...reportProblem(area, e, action, context) });

/** Search/preview: "still setting up" and "superseded by a newer request" aren't problems worth a code. */
function lookupFailure(area: Area, e: unknown, action: string, context: IncidentContext) {
  const p = isCode(e, 'tools-not-ready', 'cancelled') ? { error: userMessage(e, action) } : reportProblem(area, e, action, context);
  return { ...p, errorCode: errorCode(e) };
}

export function createAppRpc(ctx: RpcContext) {
  const { usb, usbPush, usbOps } = ctx;
  return BrowserView.defineRPC<AppRPC>({
    // yt-dlp search/preview can take a while on slow machines/connections.
    maxRequestTime: 120_000,
    handlers: {
      requests: {
        // ── USB ──
        getUsbStatus: () => usbPush.full(),
        async refreshUsb() { await usb.poll(); await usb.scan(); return usbPush.full(); },
        async selectDrive({ id }) { await usb.selectDrive(id); return usbPush.full(); },
        async checkUsbHealth() { await usb.recheck(); return usbPush.full(); },
        ejectUsb: ({ driveId }) => usbOps.start('eject', async () => {
          await usb.eject(driveId);
          return { success: true, summary: 'You can unplug your USB now.' };
        }),
        repairUsb: ({ driveId }) => usbOps.start('repair', () => usb.repair(driveId)),
        formatUsb: ({ driveId }) => usbOps.start('format', () => usb.format(driveId)),
        async deleteSong({ relPath, driveId }) {
          try { await usb.deleteSong(relPath, driveId); return ok; } catch (e) { return fail('U', e, 'delete song'); }
        },
        async deleteSongs({ relPaths, driveId }) {
          try { return { deleted: await usb.deleteSongs(relPaths, driveId) }; }
          catch (e) { return { deleted: 0, ...reportProblem('U', e, 'delete songs', { count: relPaths.length }) }; }
        },
        openUsbFolder() {
          const p = usb.readyPath();
          if (!p) return { success: false, error: 'No USB is plugged in.' };
          return { success: Utils.openPath(p) };
        },

        // ── YouTube ──
        async searchYoutube({ query, count }) {
          try { return await searchYoutube(query, count); }
          catch (e) {
            if (isCode(e, 'tools-not-ready')) void runToolMaintenance();
            return { results: [], isLink: false, isPlaylist: false, ...lookupFailure('S', e, 'search', { query: query.slice(0, 120) }) };
          }
        },
        async getYoutubePreviewUrl({ youtubeUrl }) {
          try { return { path: previewPath((await getPreview(youtubeUrl)).key) }; }
          catch (e) { return lookupFailure('P', e, 'preview', { url: youtubeUrl }); }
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
            [b.filename, ...titleFileNames(b.title), `Music/${sanitizeFilename(b.title)}.mp3`]
              .some(n => onUsb.has(n.toLowerCase()));
          const items = wanted
            .filter(s => !present(s))
            .map(s => ({ url: s.youtubeUrl, title: s.title, thumbnail: s.thumbnail }));
          const res = addToQueue(items);
          return { added: res.added, skipped: res.skipped + (wanted.length - items.length) };
        },
        exportHistory() {
          try {
            const dir = userFolder('Documents');
            mkdirSync(dir, { recursive: true });
            const path = join(dir, `USB Music History ${new Date().toISOString().slice(0, 10)}.json`);
            exportHistoryTo(path);
            Utils.showItemInFolder(path);
            return { path };
          } catch (e) { return reportProblem('H', e, 'export History'); }
        },
        async importHistory() {
          try {
            const picked = await Utils.openFileDialog({
              startingFolder: userFolder('Documents'),
              allowedFileTypes: 'json', canChooseFiles: true, canChooseDirectory: false, allowsMultipleSelection: false,
            });
            const file = picked.find(Boolean);
            if (!file) return { added: 0, cancelled: true };
            const added = importHistoryFrom(readFileSync(file, 'utf-8'));
            ctx.historyChanged();
            return { added };
          } catch (e) {
            if (e instanceof SyntaxError) return { added: 0, error: 'That file isn’t a History export.' };
            return { added: 0, ...reportProblem('H', e, 'import History') };
          }
        },

        // ── Settings / tools ──
        getSettings: async () => ({
          theme: settings.get().theme,
          sound: soundOptions(),
          fileServerPort: ctx.fileServer.port,
          fileServerToken: ctx.fileServer.token,
          appVersion: await loadAppVersion(),
          recoveredFiles: ([settings, backup] as JsonStore<unknown>[])
            .filter(s => s.recoveredFrom === 'backup')
            .map(s => s.file),
          support: supportOptions,
        }),
        setTheme: ({ theme }) => { settings.update(s => { s.theme = theme; }); return {}; },
        // Applies to songs converted from now on (already-converted ones stay as they are).
        setSound: patch => {
          const clean = Object.fromEntries(Object.entries(patch).filter(([k, v]) => (k === 'evenVolume' || k === 'skipNonMusic') && typeof v === 'boolean'));
          settings.update(s => { s.sound = { ...s.sound, ...clean }; });
          return soundOptions();
        },
        getToolsStatus: () => getToolsStatus(),
        checkToolUpdates() {
          void runToolMaintenance({ force: true });
          return { started: true };
        },
        openLogsFolder() {
          flushLog();
          mkdirSync(LOG_DIR, { recursive: true });
          return { success: Utils.openPath(LOG_DIR) };
        },

        // ── Problem reports ──
        copyProblemReport({ code }) {
          try { copyReport(code); return ok; } catch (e) { return fail('A', e, 'copy problem report'); }
        },
        saveProblemReport({ code }) {
          try { return { path: saveReportToDesktop(code) }; } catch (e) { return reportProblem('A', e, 'save problem report'); }
        },
        reportOnGithub({ code }) {
          try { return { success: openGithubIssue(code) }; } catch (e) { return fail('A', e, 'report on GitHub'); }
        },
        getEmailReport: ({ code }) => emailReport(code),
        openReportEmail({ code }) {
          if (!supportOptions.email) return { success: false, error: 'No support email was set up for this copy of the app.' };
          try { return { success: openReportEmail(code) }; } catch (e) { return fail('A', e, 'email problem report'); }
        },

        // ── App update / closing ──
        async checkAppUpdate() {
          try {
            const r = await checkForAppUpdate();
            if (!r.installed) return { available: false, error: 'Updates work only in the installed app.' };
            if (r.version) ctx.updateAvailable(r.version);
            return { available: r.available, version: r.version };
          } catch (e) { return { available: false, ...reportProblem('A', e, 'app update check') }; }
        },
        async applyUpdate() {
          try { await installAppUpdate(ctx.prepareForRestart); return ok; }
          catch (e) { return fail('A', e, 'app update'); }
        },
        closeNow() {
          ctx.closeNow();
          return {};
        },
      },
      messages: {
        log: ({ msg }) => console.log('[renderer]', msg),
      },
    },
  });
}
