import { Electroview } from 'electrobun/view';
import type { AppRPC, Theme, SoundOptions } from '../shared/types';

// ============================================================
// The window's side of the RPC contract (src/shared/types.ts).
// RPC handlers in the main process never throw; a rejected promise here means
// the call itself failed (app still starting, timeout).
// ============================================================

type Messages = AppRPC['webview']['messages'];
/** One handler per push message from the main process. */
export type MessageHandlers = { [K in keyof Messages]: (payload: Messages[K]) => void };

function defineRpc(messages: MessageHandlers) {
  return Electroview.defineRPC<AppRPC>({ maxRequestTime: 120_000, handlers: { requests: {}, messages } });
}

let view: Electroview<ReturnType<typeof defineRpc>> | null = null;

export function connect(messages: MessageHandlers): void {
  view = new Electroview({ rpc: defineRpc(messages) });
}

function req(): NonNullable<NonNullable<typeof view>['rpc']>['request'] {
  if (!view?.rpc) throw new Error('The app is still starting — try again in a moment.');
  return view.rpc.request;
}

export type NewSong = { url: string; title: string; thumbnail?: string };

/** Every call returns a promise (also when the app is still starting: it then rejects). */
export const api = {
  // USB
  getUsbStatus:     async () => req().getUsbStatus({}),
  selectDrive:      async (id: string) => req().selectDrive({ id }),
  ejectUsb:         async (driveId?: string) => req().ejectUsb({ driveId }),
  deleteSong:       async (relPath: string, driveId?: string) => req().deleteSong({ relPath, driveId }),
  deleteSongs:      async (relPaths: string[], driveId?: string) => req().deleteSongs({ relPaths, driveId }),
  openUsbFolder:    async () => req().openUsbFolder({}),
  checkHealth:      async () => req().checkUsbHealth({}),
  repair:           async (driveId?: string) => req().repairUsb({ driveId }),
  format:           async (driveId?: string) => req().formatUsb({ driveId }),
  // YouTube
  search:           async (query: string, count?: number) => req().searchYoutube({ query, count }),
  previewUrl:       async (youtubeUrl: string) => req().getYoutubePreviewUrl({ youtubeUrl }),
  // Downloads
  add:              async (items: NewSong[]) => req().addToQueue({ items }),
  cancel:           async (id: string) => req().cancelQueueItem({ id }),
  retry:            async (id: string) => req().retryQueueItem({ id }),
  remove:           async (id: string) => req().removeQueueItem({ id }),
  clearFinished:    async () => req().clearFinished({}),
  retryAllFailed:   async () => req().retryAllFailed({}),
  cancelAllWaiting: async () => req().cancelAllWaiting({}),
  queueItemDetail:  async (id: string) => req().getQueueItemDetail({ id }),
  resumeDownloads:  async () => req().resumeDownloads({}),
  getQueue:         async () => req().getQueue({}),
  // History
  getBackup:        async () => req().getBackupList({}),
  removeBackup:     async (id: string) => req().removeFromBackup({ id }),
  restore:          async (ids: string[]) => req().restoreFromBackup({ ids }),
  exportHistory:    async () => req().exportHistory({}),
  importHistory:    async () => req().importHistory({}),
  // Settings, tools, app
  getSettings:      async () => req().getSettings({}),
  setTheme:         async (theme: Theme) => req().setTheme({ theme }),
  setSound:         async (patch: Partial<SoundOptions>) => req().setSound(patch),
  getTools:         async () => req().getToolsStatus({}),
  checkTools:       async () => req().checkToolUpdates({}),
  checkAppUpdate:   async () => req().checkAppUpdate({}),
  applyUpdate:      async () => req().applyUpdate({}),
  openLogsFolder:   async () => req().openLogsFolder({}),
  closeNow:         async () => req().closeNow({}),
  // Problem reports
  copyReport:       async (code?: string) => req().copyProblemReport({ code }),
  saveReport:       async () => req().saveProblemReport({}),
  reportOnGithub:   async () => req().reportOnGithub({}),
  getEmailReport:   async (code?: string) => req().getEmailReport({ code }),
  openReportEmail:  async (code?: string) => req().openReportEmail({ code }),
};
