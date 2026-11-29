import type { BackupSong, QueueItem, Song } from '../shared/types';
import { legacyName, safeName, videoKey } from './format';
import { state } from './store';

// ============================================================
// "Is this added / on the stick?" — asked for every visible row on every
// update. Each lookup is rebuilt only when its list is replaced, so a refresh
// costs O(rows), not O(rows × queue × songs).
// ============================================================

const FINISHED = new Set(['error', 'cancelled', 'complete']);

let queued: { from: QueueItem[]; keys: Set<string> } | null = null;
/** Video ids that are in the queue and not finished. */
function activeQueueKeys(): Set<string> {
  // Progress ticks mutate items in place, but only between active stages,
  // so the set stays valid until the queue array itself is replaced.
  if (queued?.from !== state.queue) {
    queued = { from: state.queue, keys: new Set(state.queue.filter(i => !FINISHED.has(i.status)).map(i => videoKey(i.youtubeUrl))) };
  }
  return queued.keys;
}

let historyIndex: { from: BackupSong[]; map: Map<string, BackupSong> } | null = null;
function historyFor(key: string): BackupSong | undefined {
  if (historyIndex?.from !== state.backup) {
    const map = new Map<string, BackupSong>();
    for (const b of state.backup) { const k = videoKey(b.youtubeUrl); if (!map.has(k)) map.set(k, b); }
    historyIndex = { from: state.backup, map };
  }
  return historyIndex.map.get(key);
}

/**
 * Which file on the stick each History song is, and the other way round.
 * A History song can be on the stick under any name it could have had: the
 * stored file name, or the names the old app (v0.0.x) used. Rebuilt only when
 * the song list or History is replaced.
 */
interface Match { songs: Song[]; backup: BackupSong[]; fileOf: Map<BackupSong, Song>; historyOf: Map<Song, BackupSong> }
let match: Match | null = null;
function matched(): Match {
  if (match?.songs === state.songs && match.backup === state.backup) return match;
  const byPath = new Map<string, Song>();
  for (const s of state.songs) byPath.set(s.relPath.toLowerCase(), s);
  const fileOf = new Map<BackupSong, Song>();
  const historyOf = new Map<Song, BackupSong>();
  for (const b of state.backup) {
    for (const n of [b.filename, `${legacyName(b.title)}.mp3`, `${safeName(b.title)}.mp3`, `Music/${safeName(b.title)}.mp3`]) {
      const s = byPath.get(n.toLowerCase());
      if (!s) continue;
      fileOf.set(b, s);
      if (!historyOf.has(s)) historyOf.set(s, b);
      break;
    }
  }
  match = { songs: state.songs, backup: state.backup, fileOf, historyOf };
  return match;
}

/** Is this History song on the stick under any name it could have (incl. the old app's naming)? */
export function isOnUsb(b: BackupSong): boolean { return matched().fileOf.has(b); }
/** The file on the stick for a History song, if it's there. */
export function usbFileOf(b: BackupSong): Song | undefined { return matched().fileOf.get(b); }
/** The History entry for a file on the stick (none for files the app didn't add, e.g. copied by hand). */
export function historyOf(s: Song): BackupSong | undefined { return matched().historyOf.get(s); }

export type AddState = 'queued' | 'on-usb' | 'none';
/** What "Add to USB" should say for a YouTube video. */
export function addState(url: string): AddState {
  const key = videoKey(url);
  if (activeQueueKeys().has(key)) return 'queued';
  const b = historyFor(key);
  return b && isOnUsb(b) ? 'on-usb' : 'none';
}

/** The label of an "Add to USB" button in each state (the views add the icon: download, or a check). */
export const ADD_LABELS: Record<AddState, string> = { queued: 'Added', 'on-usb': 'On your USB', none: 'Add to USB' };
