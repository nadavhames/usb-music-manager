/**
 * Persisted user data: settings and the "every song ever downloaded" backup
 * list. Both use the crash-safe JsonStore (atomic writes + .bak fallback +
 * validation), and both are cached in memory — nothing re-reads the disk on
 * every request like the old code did.
 */

import { join } from 'path';
import type { BackupSong, SoundOptions, Theme } from '../shared/types';
import { DATA_DIR } from './paths';
import { JsonStore, isObj, parseJson, str, writeJsonAtomic } from './store';
import { videoKey } from './links';

// --------------------------------------------------------------------------
// Settings
// --------------------------------------------------------------------------

export interface PersistedSettings {
  theme: Theme;
  /** Drive the user picked when several removable drives are attached. */
  selectedDriveId?: string;
  /** Volumes this app has written songs to (helps the health check). */
  knownDriveIds?: string[];
  /** Conversion options; missing = the defaults (all on). */
  sound?: Partial<SoundOptions>;
}

const SOUND_DEFAULTS: SoundOptions = { evenVolume: true, skipNonMusic: true };

/** The conversion options in effect (defaults filled in). */
export function soundOptions(): SoundOptions {
  return { ...SOUND_DEFAULTS, ...settings.get().sound };
}

const THEMES: Theme[] = ['dark', 'light', 'system'];

function normalizeSettings(raw: unknown): PersistedSettings | null {
  if (!isObj(raw)) return null;
  const theme = str(raw['theme']);
  return {
    theme: theme && (THEMES as string[]).includes(theme) ? (theme as Theme) : 'system',
    selectedDriveId: str(raw['selectedDriveId']),
    knownDriveIds: Array.isArray(raw['knownDriveIds'])
      ? (raw['knownDriveIds'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(-50)
      : undefined,
    sound: isObj(raw['sound'])
      ? Object.fromEntries((Object.keys(SOUND_DEFAULTS) as (keyof SoundOptions)[])
        .filter(k => typeof (raw['sound'] as Record<string, unknown>)[k] === 'boolean')
        .map(k => [k, (raw['sound'] as Record<string, unknown>)[k]]))
      : undefined,
  };
}

export const settings = new JsonStore<PersistedSettings>(
  join(DATA_DIR, 'settings.json'),
  () => ({ theme: 'system' }),
  normalizeSettings,
);

// --------------------------------------------------------------------------
// Backup list
// --------------------------------------------------------------------------

function normalizeBackup(raw: unknown): BackupSong[] | null {
  if (!Array.isArray(raw)) return null;
  const out: BackupSong[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!isObj(r)) continue; // drop junk entries but keep the rest
    const youtubeUrl = str(r['youtubeUrl']);
    const title = str(r['title']);
    if (!youtubeUrl || !title) continue;
    const key = videoKey(youtubeUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = str(r['downloadedAt']);
    out.push({
      id: str(r['id']) ?? crypto.randomUUID(),
      title,
      youtubeUrl,
      filename: str(r['filename']) ?? `${title}.mp3`,
      thumbnail: str(r['thumbnail']),
      downloadedAt: at && !Number.isNaN(Date.parse(at)) ? at : new Date(0).toISOString(),
    });
  }
  return out;
}

export const backup = new JsonStore<BackupSong[]>(join(DATA_DIR, 'backup.json'), () => [], normalizeBackup);

export function getBackupList(): BackupSong[] {
  return [...backup.get()].sort((a, b) => Date.parse(b.downloadedAt) - Date.parse(a.downloadedAt));
}

export function addToBackup(song: Omit<BackupSong, 'id' | 'downloadedAt'>): void {
  backup.update(list => {
    const key = videoKey(song.youtubeUrl);
    const existing = list.find(s => videoKey(s.youtubeUrl) === key);
    if (existing) {
      existing.downloadedAt = new Date().toISOString();
      existing.filename = song.filename;
      if (song.thumbnail) existing.thumbnail = song.thumbnail;
      return;
    }
    list.unshift({ ...song, id: crypto.randomUUID(), downloadedAt: new Date().toISOString() });
  }, { immediate: true });
}

export function removeFromBackup(id: string): void {
  backup.update(list => list.filter(s => s.id !== id), { immediate: true });
}

export function findBackup(ids: string[]): BackupSong[] {
  const set = new Set(ids);
  return backup.get().filter(s => set.has(s.id));
}

/** Correct stored file names to what is actually on the stick. */
export function applyHistoryFixes(fixes: { id: string; filename: string }[]): void {
  if (!fixes.length) return;
  const byId = new Map(fixes.map(f => [f.id, f.filename]));
  backup.update(list => { for (const s of list) { const f = byId.get(s.id); if (f) s.filename = f; } }, { immediate: true });
}

export function rememberDrive(id: string): void {
  if (!id.startsWith('vol-') && !id.startsWith('uuid-')) return;
  const cur = settings.get().knownDriveIds ?? [];
  if (cur.includes(id)) return;
  settings.update(s => { s.knownDriveIds = [...cur, id].slice(-50); });
}

/** Write History as a portable JSON file (Settings → Export). */
export function exportHistoryTo(path: string): void {
  writeJsonAtomic(path, { app: 'usb-music-manager', kind: 'history', version: 1, exportedAt: new Date().toISOString(), songs: backup.get() });
}

/** Merge an exported History file; returns how many songs were new. */
export function importHistoryFrom(text: string): number {
  const raw = parseJson(text);
  const list = normalizeBackup(isObj(raw) && Array.isArray(raw['songs']) ? raw['songs'] : raw);
  if (!list) throw new SyntaxError('not a History file');
  let added = 0;
  backup.update(cur => {
    const have = new Set(cur.map(s => videoKey(s.youtubeUrl)));
    for (const s of list) {
      const key = videoKey(s.youtubeUrl);
      if (have.has(key)) continue;
      have.add(key);
      cur.push({ ...s, id: crypto.randomUUID() });
      added++;
    }
  }, { immediate: true });
  return added;
}
