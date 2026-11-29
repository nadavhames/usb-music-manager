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

let onUsb: { from: Song[]; set: Set<string> } | null = null;
/** Lower-cased relative paths of the songs on the stick (History stores relative paths). */
function onUsbSet(): Set<string> {
  if (onUsb?.from !== state.songs) onUsb = { from: state.songs, set: new Set(state.songs.map(s => s.relPath.toLowerCase())) };
  return onUsb.set;
}

const onUsbMemo = new WeakMap<BackupSong, { set: Set<string>; v: boolean }>();
/** Is this History song on the stick under any name it could have (incl. the old app's naming)? */
export function isOnUsb(b: BackupSong): boolean {
  const set = onUsbSet();
  const m = onUsbMemo.get(b);
  if (m && m.set === set) return m.v;
  const v = [b.filename, `${legacyName(b.title)}.mp3`, `${safeName(b.title)}.mp3`, `Music/${safeName(b.title)}.mp3`]
    .some(n => set.has(n.toLowerCase()));
  onUsbMemo.set(b, { set, v });
  return v;
}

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
