import type { AppSettings, BackupSong, QueueItem, Song, Theme, ToolsStatus, UsbStatus } from '../shared/types';

// ============================================================
// Shared state. State that only one screen needs lives in that screen's module.
//
// Changes go through the setters below, which publish a topic. Screens
// subscribe and re-render (batched with `schedule`) only while they are shown.
// ============================================================

/** 'library' is "My songs" (the USB's songs and History in one list). */
export type View = 'library' | 'search' | 'queue' | 'settings';

export interface PlayerState {
  kind: 'usb' | 'preview' | null;
  /** USB: the song's relPath. Preview: the YouTube URL. */
  key: string;
  title: string;
  /** USB: from the file's tags, when it has them. */
  artist: string;
  thumb: string;
  /** USB: the stick it plays from (playback stops if that stick goes away). */
  driveId: string;
  /** Preview: the stream couldn't be loaded (don't offer to add a broken video). */
  failed: boolean;
}

export const state = {
  view: 'library' as View,
  usb: { phase: 'absent', activity: null, healthRunning: false, drives: [], songsVersion: -1 } as UsbStatus,
  /** Songs on the current stick (the last list the main process sent). */
  songs: [] as Song[],
  queue: [] as QueueItem[],
  backup: [] as BackupSong[],
  backupLoaded: false,
  tools: null as ToolsStatus | null,
  settings: null as AppSettings | null,
  theme: 'system' as Theme,
  player: { kind: null, key: '', title: '', artist: '', thumb: '', driveId: '', failed: false } as PlayerState,
};

// ── Topics ──

export type Topic = 'usb' | 'queue' | 'backup' | 'tools' | 'player';
const subscribers: Record<Topic, (() => void)[]> = { usb: [], queue: [], backup: [], tools: [], player: [] };

/** Call `fn` (synchronously) after each change of any of `topics`. Renders should `schedule` themselves. */
export function subscribe(topics: Topic | Topic[], fn: () => void): void {
  for (const t of Array.isArray(topics) ? topics : [topics]) subscribers[t].push(fn);
}
export function publish(topic: Topic): void {
  for (const fn of subscribers[topic]) fn();
}

export function setUsb(status: UsbStatus): void {
  // Pushes omit `songs` when they haven't changed.
  if (status.songs) state.songs = status.songs;
  else if (!isAttached(status)) state.songs = [];
  state.usb = status;
  publish('usb');
}
export function setQueue(items: QueueItem[]): void { state.queue = items; publish('queue'); }
export function setBackup(list: BackupSong[]): void { state.backup = list; state.backupLoaded = true; publish('backup'); }
export function setTools(tools: ToolsStatus): void { state.tools = tools; publish('tools'); }

// ── USB phase (the main process's UsbController owns the state machine) ──

export const isAttached = (u: UsbStatus): boolean => u.phase !== 'absent';
export const isReady = (u: UsbStatus): boolean => u.phase === 'ready';
export const inMaintenance = (u: UsbStatus): boolean => u.phase === 'ejecting' || u.phase === 'repairing' || u.phase === 'formatting';

// ── Per-viewer preferences (localStorage can be unavailable: never required) ──

export function loadPref(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
export function savePref(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* not essential */ }
}
