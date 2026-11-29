import type { BackupSong, Song } from '../shared/types';
import { esc } from './dom';
import { formatBytes } from './format';
import { historyOf } from './lookups';

// ============================================================
// How a song is shown: its title and artist (from the file's ID3 tags when
// it has them), the muted second line and the tooltip. Used by "My songs"
// and the player bar, so both say the same thing.
// ============================================================

/** Line 1: the tag title, else the History title (it keeps characters file names can't), else the file name. */
export function songTitle(s: Song, hist: BackupSong | undefined = historyOf(s)): string {
  return s.tags?.title || hist?.title || s.title;
}

export const songArtist = (s: Song): string => s.tags?.artist ?? '';

/** Lower-case, letters and digits only: "AC/DC – Back in Black" ≈ "ac_dc - back in black". */
const loose = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** The file name without its extension and a " (2)"-style suffix. */
const fileStem = (filename: string): string => filename.replace(/\.[^.]+$/, '').replace(/\s*\(\d+\)$/, '');

/**
 * The file name is worth showing only when it says something line 1 doesn't:
 * when line 1 came from the tags, and the name isn't simply the title or
 * "artist - title" (compared loosely: case, spaces, punctuation).
 */
function fileAddsInfo(s: Song, title: string): boolean {
  if (!s.tags?.title || title === s.title) return false; // untagged rows look as they always did
  const stem = loose(fileStem(s.filename));
  const t = loose(title);
  const a = loose(songArtist(s));
  return stem !== t && stem !== loose(fileStem(title)) && !(a && (stem === a + t || stem === t + a));
}

/**
 * Line 2: artist · album · folder/file name · size, skipping what's missing.
 * The file part shrinks first (it's the least useful), the size never.
 */
export function songMeta(s: Song, title: string): string {
  const slash = s.relPath.lastIndexOf('/');
  const folder = slash > 0 ? s.relPath.slice(0, slash) : '';
  const where = fileAddsInfo(s, title) ? s.relPath : folder;
  const main = [s.tags?.artist, s.tags?.album].filter(Boolean).join(' · ');
  return `<div class="row-meta meta-parts">${main ? `<span>${esc(main)}</span>` : ''}${where ? `<span class="meta-file">${esc(where)}</span>` : ''}<span class="meta-fixed">${formatBytes(s.size)}</span></div>`;
}

/** The row's tooltip: every detail, one per line (escaped for an attribute). */
export function songTooltip(s: Song, title: string): string {
  const t = s.tags ?? {};
  return esc([`Title: ${title}`, t.artist && `Artist: ${t.artist}`, t.album && `Album: ${t.album}`, `File: ${s.relPath}`].filter(Boolean).join('\n'));
}

/** What the filter box matches: title, artist, album and the file's path. */
export function songSearchText(s: Song, hist?: BackupSong): string {
  return [s.tags?.title, s.tags?.artist, s.tags?.album, hist?.title, s.relPath].filter(Boolean).join('\n').toLowerCase();
}
