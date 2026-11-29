import type { RPCSchema } from 'electrobun/bun';

// --------------------------------------------------------------------------
// Domain models
// --------------------------------------------------------------------------

/** Tags read from the file itself (ID3), when it has them. */
export interface SongTags { title?: string; artist?: string; album?: string }

export interface Song {
  id: string;
  filename: string;
  /** Path relative to the drive root, with forward slashes. */
  relPath: string;
  size: number;
  title: string;
  /** Last-modified time (≈ when it was put on the stick). */
  mtimeMs: number;
  /** From the file's ID3 tags; filled in by the health check (cached per file). */
  tags?: SongTags;
}

/**
 * Lifecycle of a queue item. Downloading and converting happen entirely on
 * the local disk; the USB is only touched during `copying`.
 *
 *   pending → downloading → converting → (waiting-usb) → copying → complete
 *                         ↘ error / cancelled
 */
export type QueueStatus =
  | 'pending' | 'downloading' | 'converting' | 'waiting-usb' | 'copying'
  | 'complete' | 'error' | 'cancelled';

export interface QueueItem {
  id: string;
  youtubeUrl: string;
  title: string;
  thumbnail?: string;
  status: QueueStatus;
  progress: number;
  /** Friendly one-line error for the UI. */
  error?: string;
  /** Why a downloaded song is parked instead of copied (with `error` as the text). */
  waitReason?: 'usb-full' | 'usb-readonly';
  /** Raw tool output — kept in the main process; fetch with getQueueItemDetail. */
  errorDetail?: string;
  /** Push messages omit errorDetail (it can be KBs per item); this says one exists. */
  hasDetail?: boolean;
  /** Problem code to read over the phone, e.g. "D22-7KQ4" (see docs/ERROR_CODES.md). */
  incident?: string;
  /** e.g. "1.2 MiB/s · 0:12 left" while downloading. */
  progressNote?: string;
  /** Final file name used on the USB (set once copied). */
  usbFilename?: string;
  /** Repair: damaged file on the stick this download replaces once copied. */
  replaceRelPath?: string;
  /** …and the stick it is on (ignored on any other stick). */
  replaceDriveId?: string;
  addedAt: number;
}

export interface BackupSong {
  id: string;
  title: string;
  youtubeUrl: string;
  filename: string;
  thumbnail?: string;
  downloadedAt: string;
}

export interface YoutubeSearchResult {
  id: string;
  title: string;
  url: string;
  thumbnail: string;
  duration: string;
  channelName: string;
}

export interface DriveInfo {
  /** Stable identity (volume serial / filesystem UUID) — survives drive-letter changes. */
  id: string;
  path: string;
  label: string;
  fsType: string;
  totalBytes: number;
  freeBytes: number;
  /** False when the stick is attached but its file system can't be read. */
  readable: boolean;
  /** Write-protected (lock switch) or a read-only file system. */
  readOnly?: boolean;
  problem?: string;
  /**
   * Unreadable because its format is one Windows doesn't know (Mac, Linux,
   * BitLocker): not damaged, so the window offers no Repair, only formatting
   * it for music if the user wants that.
   */
  foreign?: boolean;
}

export interface DamagedSong {
  relPath: string;
  title: string;
  reason: string;
  /** Set when the song is in History, so it can be re-downloaded. */
  historyId?: string;
}

export interface UsbHealth {
  checkedAt: number;
  state: 'ok' | 'warn' | 'damaged' | 'unreadable';
  /** Looks like a stick this app (or its previous version) wrote to. */
  knownDrive: boolean;
  fsErrors: boolean;
  junk: string[];
  damaged: DamagedSong[];
  recoverable: string[];
  summary: string;
}

export interface RepairResult {
  success: boolean;
  summary: string;
  /** Windows' own repair couldn't fix it — formatting is the only option left. */
  needsFormat?: boolean;
  /** User declined the Windows permission prompt. */
  cancelled?: boolean;
  requeued?: number;
  /** Problem code when it failed. */
  incident?: string;
}

/** See UsbController for the transition table. */
export type UsbPhase = 'absent' | 'ready' | 'unreadable' | 'ejecting' | 'repairing' | 'formatting';
/** What currently holds the USB lock (only one at a time). */
export type UsbActivity = 'scan' | 'health' | 'copy' | 'delete' | 'cleanup' | null;

export interface UsbStatus {
  phase: UsbPhase;
  activity: UsbActivity;
  /** A background health check is in progress (may be yielding the lock). */
  healthRunning: boolean;
  /** All USB drives currently attached. */
  drives: DriveInfo[];
  /** The drive the app is using. */
  drive?: DriveInfo;
  /**
   * Omitted in push messages when unchanged since the last push (the song
   * list can be thousands of entries; don't re-send it every poll).
   */
  songs?: Song[];
  /** Bumped whenever `songs` changes. */
  songsVersion: number;
  health?: UsbHealth;
  /** Human-readable progress while ejecting / repairing / formatting. */
  maintenanceStep?: string;
  /** Set after a successful eject until a stick is attached again. */
  ejectedLabel?: string;
  avgSongSizeBytes?: number;
  estimatedSongsFit?: number;
  isFull?: boolean;
}

export type ToolName = 'ytdlp' | 'ffmpeg' | 'node';

export interface ToolState {
  name: ToolName;
  label: string;
  /**
   * missing → installing → ready ⇄ updating;  installing → error → installing
   * ('ready' and 'updating' are both usable.)
   */
  status: 'missing' | 'installing' | 'ready' | 'updating' | 'error';
  version?: string;
  /** 0-100 while installing/updating */
  progress?: number;
  /** yt-dlp only: release channel in use. */
  channel?: 'stable' | 'nightly';
  error?: string;
  /** The error is only a missing internet connection (it fixes itself; Settings shows no badge). */
  offline?: boolean;
  /** Problem code for `error`. */
  incident?: string;
  checkedAt?: number;
  source?: 'managed' | 'system';
}

export interface ToolsStatus {
  tools: ToolState[];
  /** Everything needed to download is present. */
  ready: boolean;
  /** Search works (only needs yt-dlp). */
  canSearch: boolean;
}

export type Theme = 'dark' | 'light' | 'system';

export interface SearchResponse {
  results: YoutubeSearchResult[];
  isLink: boolean;
  isPlaylist: boolean;
  /** Single video from a playlist link: the whole playlist, offered as a button. */
  playlistUrl?: string;
  error?: string;
  /** AppError code, e.g. 'tools-not-ready' (search is retried automatically), 'network', 'video', 'cancelled'. */
  errorCode?: string;
  /** Problem code to read over the phone. */
  incident?: string;
}

/** How songs are converted (Settings → Songs). */
export interface SoundOptions {
  /** Level every song to the same loudness. */
  evenVolume: boolean;
  /** Cut non-music parts of music videos (SponsorBlock) and leading/trailing silence. */
  skipNonMusic: boolean;
}

export interface AppSettings {
  theme: Theme;
  sound: SoundOptions;
  fileServerPort: number;
  fileServerToken: string;
  appVersion: string;
  /** Data file that had to be recovered at startup, if any. */
  recoveredFiles: string[];
  /** Build-time support contact: "Report a problem…" then offers email first ("Send report" with `oneClick`, else "Open email"). */
  support: { email: boolean; oneClick: boolean };
}

// --------------------------------------------------------------------------
// RPC contract
// --------------------------------------------------------------------------

type Empty = Record<string, never>;
type Ok = { success: boolean; error?: string; incident?: string };
type Started = { started: boolean; error?: string };
export type UsbOperation = 'eject' | 'repair' | 'format';

export type AppRPC = {
  bun: RPCSchema<{
    requests: {
      // USB
      getUsbStatus:         { params: Empty; response: UsbStatus };
      refreshUsb:           { params: Empty; response: UsbStatus };
      selectDrive:          { params: { id: string }; response: UsbStatus };
      // Long-running: these return at once; the outcome arrives as a
      // `usbOperationResult` message (chkdsk can take many minutes).
      ejectUsb:             { params: { driveId?: string }; response: Started };
      // Destructive actions name the stick the user was looking at; they are
      // refused if a different stick is selected by the time they run.
      deleteSong:           { params: { relPath: string; driveId?: string }; response: Ok };
      deleteSongs:          { params: { relPaths: string[]; driveId?: string }; response: { deleted: number; error?: string; incident?: string } };
      openUsbFolder:        { params: Empty; response: Ok };
      checkUsbHealth:       { params: Empty; response: UsbStatus };
      repairUsb:            { params: { driveId?: string }; response: Started };
      formatUsb:            { params: { driveId?: string }; response: Started };
      // YouTube
      /** `count`: how many search results (12 by default; "More results" asks for more). */
      searchYoutube:        { params: { query: string; count?: number }; response: SearchResponse };
      /** Resolves the stream; `path` is then played via the local server. */
      getYoutubePreviewUrl: { params: { youtubeUrl: string }; response: { path?: string; error?: string; errorCode?: string; incident?: string } };
      // Queue
      addToQueue:           { params: { items: { url: string; title: string; thumbnail?: string }[] }; response: { added: number; skipped: number } };
      cancelQueueItem:      { params: { id: string }; response: Ok };
      retryQueueItem:       { params: { id: string }; response: Ok };
      removeQueueItem:      { params: { id: string }; response: Ok };
      clearFinished:        { params: Empty; response: Ok };
      retryAllFailed:       { params: Empty; response: { retried: number } };
      cancelAllWaiting:     { params: Empty; response: { cancelled: number } };
      getQueueItemDetail:   { params: { id: string }; response: { detail: string } };
      /** Connection is back: resume downloads paused for the network now. */
      resumeDownloads:      { params: Empty; response: Ok };
      getQueue:             { params: Empty; response: QueueItem[] };
      // Backup
      getBackupList:        { params: Empty; response: BackupSong[] };
      removeFromBackup:     { params: { id: string }; response: Ok };
      restoreFromBackup:    { params: { ids: string[] }; response: { added: number; skipped: number } };
      /** Saves History to Documents and shows it in Explorer. */
      exportHistory:        { params: Empty; response: { path?: string; error?: string; incident?: string } };
      /** Asks for a file, merges it into History. */
      importHistory:        { params: Empty; response: { added: number; cancelled?: boolean; error?: string; incident?: string } };
      // Settings / tools
      getSettings:          { params: Empty; response: AppSettings };
      setTheme:             { params: { theme: Theme }; response: Empty };
      setSound:             { params: Partial<SoundOptions>; response: SoundOptions };
      getToolsStatus:       { params: Empty; response: ToolsStatus };
      /** Starts a check; progress/outcome arrive as `toolsStatusChanged`. */
      checkToolUpdates:     { params: Empty; response: Started };
      checkAppUpdate:       { params: Empty; response: { available: boolean; version?: string; error?: string; incident?: string } };
      openLogsFolder:       { params: Empty; response: Ok };
      /** Copies a full problem report (newest problems first; `code` first if given) to the clipboard. */
      copyProblemReport:    { params: { code?: string }; response: Ok };
      /** Saves the same report to the Desktop and shows it in Explorer (to attach to an email). */
      saveProblemReport:    { params: { code?: string }; response: { path?: string; error?: string; incident?: string } };
      /** Copies the report and opens a pre-filled GitHub issue in the browser (public!). */
      reportOnGithub:       { params: { code?: string }; response: Ok };
      /**
       * What emailing the report ("Send report" / "Open email") needs. With `formKey` the UI posts the report
       * itself (Web3Forms only allows browser-side sending on its free plan);
       * otherwise — or if that fails — call `openReportEmail`.
       */
      getEmailReport:       { params: { code?: string }; response: { subject: string; report: string; formKey?: string } };
      /** Copies the full report and opens the user's mail app addressed to the developer. */
      openReportEmail:      { params: { code?: string }; response: Ok };
      // App update / closing
      applyUpdate:          { params: Empty; response: Ok };
      /** Close even though a copy/repair is still running. */
      closeNow:             { params: Empty; response: Empty };
    };
    messages: {
      log: { msg: string };
    };
  }>;
  webview: RPCSchema<{
    requests: Empty;
    messages: {
      queueUpdated:       { items: QueueItem[] };
      queueProgress:      { id: string; progress: number; status: QueueStatus; note?: string };
      usbStatusChanged:   { status: UsbStatus };
      toolsStatusChanged: { status: ToolsStatus };
      backupChanged:      Empty;
      updateAvailable:    { version: string };
      notify:             { msg: string; level: 'info' | 'error' };
      usbOperationResult: { op: UsbOperation; result: RepairResult };
      /** The user closed the window during a copy/repair; we close when it ends. */
      closePending:       { reason: 'copy' | 'repair' | 'format' };
    };
  }>;
};
