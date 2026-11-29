/**
 * USB health check — READ-ONLY. Runs in the background after a stick is
 * scanned and never needs admin rights.
 *
 * Finds the kinds of damage the previous app version could leave behind:
 *  - a file system Windows can't read at all (RAW / corrupted boot sector);
 *  - directory/file read errors (FAT damage, cross-linked or lost clusters);
 *  - yt-dlp leftovers: .part / .ytdl / .temp.mp3 / un-converted .webm/.m4a /
 *    stray thumbnails (.webp/.jpg) next to songs;
 *  - songs whose download/conversion was interrupted: no valid audio header,
 *    zero-filled (never-flushed) data, or an MP3 sitting next to the
 *    .webm it was being converted from;
 *  - song fragments a previous Windows "chkdsk" saved as FOUND.000\FILE0000.CHK.
 *
 * Also reconciles the History list with the real file names on the stick
 * (the old version stored the unsanitised title as the file name, so
 * "On USB" / restore matching was broken for old entries).
 */

import { open, readdir } from 'fs/promises';
import { join, extname, basename } from 'path';
import { id3v2Size, mergeTags, parseId3v1, parseId3v2 } from './id3';
import type { BackupSong, Song, UsbHealth, DamagedSong, SongTags } from '../shared/types';
import type { DriveInternal } from './usb';
import { sanitizeFilename, PARTIAL_SUFFIX } from './usbWriter';

/** How the v0.0.x app turned a title into a file name. */
export function legacySanitize(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Root-level names a History song may have on the stick if its stored file name is out of date. */
export function titleFileNames(title: string): string[] {
  return [`${legacySanitize(title)}.mp3`, `${sanitizeFilename(title)}.mp3`, `Music/${sanitizeFilename(title)}.mp3`];
}

/**
 * Which file on the stick each History song is. Pass 1 claims exact stored
 * names; pass 2 tries title-derived names (incl. the old app's naming), never
 * re-using a file another entry already owns: two songs can share a title.
 * Used by the health check and by "Add missing songs", so they always agree.
 */
export function matchHistoryToFiles(history: BackupSong[], relPaths: string[]): { owner: Map<string, BackupSong>; missing: BackupSong[] } {
  const present = new Set(relPaths.map(p => p.toLowerCase()));
  const owner = new Map<string, BackupSong>(); // lower relPath → history entry
  const unmatched: BackupSong[] = [];
  for (const h of history) {
    const k = h.filename.toLowerCase();
    if (present.has(k) && !owner.has(k)) owner.set(k, h); else unmatched.push(h);
  }
  const missing: BackupSong[] = [];
  for (const h of unmatched) {
    const hit = titleFileNames(h.title).map(c => c.toLowerCase()).find(c => present.has(c) && !owner.has(c));
    if (hit) owner.set(hit, h); else missing.push(h);
  }
  return { owner, missing };
}

const ALWAYS_JUNK = [
  new RegExp(`${PARTIAL_SUFFIX.replace('.', '\\.')}$`, 'i'),
  /\.part$/i, /\.part-Frag\d+(\.part)?$/i, /\.ytdl$/i, /\.temp\.(mp3|m4a|webm|opus|jpg|png|webp)$/i,
];
/**
 * Non-audio yt-dlp intermediates (un-converted video stream, thumbnails).
 * Audio formats (.m4a, .opus…) are NEVER treated as junk — they may be songs.
 */
const INTERMEDIATE = /\.(webm|webp|jpg|jpeg|png)$/i;

// --------------------------------------------------------------------------
// Audio sanity checks
// --------------------------------------------------------------------------

async function readAt(fh: Awaited<ReturnType<typeof open>>, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return buf.subarray(0, bytesRead);
}

function hasMp3Sync(b: Buffer): boolean {
  for (let i = 0; i + 1 < b.length; i++) {
    if (b[i] === 0xff && (b[i + 1]! & 0xe0) === 0xe0 && (b[i + 1]! & 0x06) !== 0) return true;
  }
  return false;
}
const allZero = (b: Buffer) => b.length > 0 && b.every(x => x === 0);

/**
 * The result of checking one file. `readError`: the USB couldn't be read
 * (not a fact about the file's content: never cached). `gone`: the file was
 * deleted since the scan (not a problem at all).
 */
export interface FileCheck { reason: string | null; tags?: SongTags; readError?: boolean; gone?: boolean }

/** Returns a reason string if the file looks broken, else null. */
export async function checkAudioFile(path: string, size: number): Promise<string | null> {
  return (await inspectAudioFile(path, size)).reason;
}

/** Text frames are near the start of the tag; never read more than this looking for them. */
const MAX_TAG_READ = 64 * 1024;

/**
 * Check a song file and read its tags in the same pass. The tags come from
 * bytes the check reads anyway (the first 4 KB and the last 16 KB); only an
 * MP3 whose tag puts a big picture before the text gets one more read.
 */
export async function inspectAudioFile(path: string, size: number): Promise<FileCheck> {
  if (size === 0) return { reason: 'the file is empty' };
  if (size < 16 * 1024) return { reason: 'the file is too small to be a song' };
  let fh;
  try { fh = await open(path, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { reason: null, gone: true };
    return { reason: 'the file can’t be opened (read error)', readError: true };
  }
  try {
    const head = await readAt(fh, 0, 4096);
    if (head.length < 16) return { reason: 'the file can’t be read' };
    if (allZero(head)) return { reason: 'the file has no music in it' };

    const ext = extname(path).toLowerCase();
    let v2: SongTags | null = null;
    if (ext === '.mp3') {
      const audioStart = id3v2Size(head);
      if (audioStart && audioStart + 1024 > size) return { reason: 'the music is missing (the copy was interrupted)' };
      if (audioStart) {
        v2 = parseId3v2(head);
        if (audioStart > head.length && !(v2?.title && v2.artist && v2.album)) {
          v2 = parseId3v2(await readAt(fh, 0, Math.min(audioStart, MAX_TAG_READ)));
        }
      }
      const audio = audioStart === 0 ? head : await readAt(fh, audioStart, 4096);
      if (!hasMp3Sync(audio)) return { reason: 'not a valid MP3 (damaged or incomplete)' };
    } else if (ext === '.flac' && head.toString('latin1', 0, 4) !== 'fLaC') return { reason: 'not a valid FLAC file' };
    else if ((ext === '.ogg' || ext === '.opus') && head.toString('latin1', 0, 4) !== 'OggS') return { reason: 'not a valid Ogg file' };
    else if (ext === '.wav' && head.toString('latin1', 0, 4) !== 'RIFF') return { reason: 'not a valid WAV file' };
    else if (ext === '.m4a' && head.toString('latin1', 4, 8) !== 'ftyp') return { reason: 'not a valid M4A file' };

    // Data never flushed to the stick before it was pulled reads back as zeros.
    // (Skipped for WAV: uncompressed digital silence is legitimately zeros.)
    if (ext === '.wav') return { reason: null };
    const tailLen = Math.min(16 * 1024, size);
    const tail = await readAt(fh, size - tailLen, tailLen);
    if (allZero(tail)) return { reason: 'the end of the song is missing (the USB was removed during a copy)' };
    if (size > 256 * 1024) {
      const mid = await readAt(fh, Math.floor(size / 2), 8192);
      if (allZero(mid)) return { reason: 'part of the song is missing (the USB’s file system is damaged)' };
    }
    return { reason: null, tags: ext === '.mp3' ? mergeTags(v2, parseId3v1(tail)) : undefined };
  } catch {
    return { reason: 'read error (the USB may be damaged)', readError: true };
  } finally {
    await fh.close().catch(() => {});
  }
}

// --------------------------------------------------------------------------
// The check
// --------------------------------------------------------------------------

/**
 * Per-file results from earlier checks, keyed by lower-case relPath. A file
 * whose size and modified time are unchanged isn't read again — re-plugging
 * a big stick costs a directory scan instead of thousands of reads.
 */
export type FileVerdicts = Record<string, FileVerdict>;
export interface FileVerdict {
  size: number;
  mtimeMs: number;
  reason: string | null;
  tags?: SongTags;
  /** 2 = tags were read too (verdicts from before tag reading are re-read once). */
  v?: number;
}
export const VERDICT_VERSION = 2;

/** A cached verdict that still describes this file. */
export function freshVerdict(cached: FileVerdicts, s: Song): FileVerdict | undefined {
  const prev = cached[s.relPath.toLowerCase()];
  return prev && prev.size === s.size && prev.mtimeMs === s.mtimeMs && prev.v === VERDICT_VERSION ? prev : undefined;
}

/** Songs with the tags known for them (a new array; songs without a fresh verdict keep their tags). */
export function withTags(songs: Song[], verdicts: FileVerdicts): Song[] {
  return songs.map(s => {
    const v = freshVerdict(verdicts, s);
    return v ? { ...s, tags: v.tags } : s;
  });
}

export interface HealthResult {
  health: UsbHealth;
  /** History entries whose stored file name should be updated. */
  historyFixes: { id: string; filename: string }[];
  /** Fresh per-file verdicts to cache for next time. */
  verdicts: FileVerdicts;
}

export async function checkUsbHealth(
  drive: DriveInternal,
  songs: Song[],
  scanErrors: number,
  history: BackupSong[],
  knownIds: string[],
  signal: AbortSignal,
  /** Called between batches so a waiting copy/delete can use the stick first. */
  yieldLock: () => Promise<void> = async () => {},
  /** Previous verdicts for this stick (omit to re-read every file, e.g. during repair). */
  cached: FileVerdicts = {},
): Promise<HealthResult> {
  const verdicts: FileVerdicts = {};
  const now = Date.now();
  if (!drive.readable) {
    return {
      historyFixes: [],
      verdicts: {},
      health: {
        checkedAt: now, state: 'unreadable', knownDrive: true, fsErrors: true,
        junk: [], damaged: [], recoverable: [],
        summary: drive.problem ?? 'Windows can’t read this USB.',
      },
    };
  }

  const root = drive.path;
  let rootNames: string[] = [];
  let fsErrors = scanErrors > 0;
  try { rootNames = await readdir(root); } catch { fsErrors = true; }
  const lowerRoot = new Set(rootNames.map(n => n.toLowerCase()));

  // ---- Map History → files actually on the stick ------------------------
  // Pass 1 claims exact stored names; pass 2 tries title-derived names, never
  // re-using a file another entry already owns (two songs can share a title).
  const byLower = new Map(songs.map(s => [s.relPath.toLowerCase(), s] as const));
  const { owner, missing } = matchHistoryToFiles(history, songs.map(s => s.relPath));
  // Found under another name (e.g. the old app's): remember the real name.
  const historyFixes = [...owner].filter(([k, h]) => k !== h.filename.toLowerCase())
    .map(([k, h]) => ({ id: h.id, filename: byLower.get(k)!.relPath }));
  const expected = new Map<string, BackupSong>(); // names of History songs NOT on the stick
  for (const h of missing) {
    for (const c of [h.filename, ...titleFileNames(h.title)].map(n => n.toLowerCase())) if (!expected.has(c)) expected.set(c, h);
  }
  const historyFor = (lowerName: string) => owner.get(lowerName) ?? expected.get(lowerName);

  const junkLeft = rootNames.filter(n => ALWAYS_JUNK.some(r => r.test(n)));
  const knownDrive = knownIds.includes(drive.id) || owner.size > 0 || junkLeft.length > 0;

  // ---- Leftovers at the root (where the old version wrote) ---------------
  // Only on a stick this app wrote to, and only files whose name matches a
  // song in History — anything else might be the user's own file.
  const junk = knownDrive ? [...junkLeft] : [];
  const possiblyIncomplete = new Set<string>(); // mp3s whose .webm source was never cleaned up
  if (knownDrive) {
    for (const n of rootNames) {
      if (!INTERMEDIATE.test(n) || junk.includes(n)) continue;
      const mp3 = `${basename(n, extname(n))}.mp3`.toLowerCase();
      if (!historyFor(mp3)) continue;
      const isImage = !/\.webm$/i.test(n);
      if (isImage && !lowerRoot.has(mp3)) continue; // a lone picture: leave it
      junk.push(n);
      if (!isImage && lowerRoot.has(mp3)) possiblyIncomplete.add(mp3);
    }
  }

  // ---- Song files ---------------------------------------------------------
  const damaged: DamagedSong[] = [];
  const CONC = 2; // gentle on slow USB 2.0 sticks; this runs in the background
  for (let i = 0; i < songs.length; i += CONC) {
    if (signal.aborted) break;
    if (i % 16 === 0) { await yieldLock(); if (signal.aborted) break; }
    const batch = songs.slice(i, i + CONC);
    const checks = await Promise.all(batch.map(async (s): Promise<FileCheck> => {
      const key = s.relPath.toLowerCase();
      const prev = freshVerdict(cached, s);
      const c: FileCheck = prev ?? await inspectAudioFile(join(root, s.relPath), s.size);
      if (c.gone) return c; // deleted since the scan
      // Read errors are not a property of the file — don't remember them.
      if (!c.readError) verdicts[key] = { size: s.size, mtimeMs: s.mtimeMs, reason: c.reason, tags: c.tags, v: VERDICT_VERSION };
      if (c.reason) return c;
      // Its .webm source is still there: conversion may have been cut short.
      // Only flagged when we can re-download it, and repair replaces it only
      // after the fresh copy is safely on the stick.
      return possiblyIncomplete.has(key) ? { reason: 'may be incomplete (its conversion was interrupted)' } : c;
    }));
    batch.forEach((s, j) => {
      const { reason, readError } = checks[j]!;
      if (!reason) return;
      if (readError) fsErrors = true;
      const h = historyFor(s.relPath.toLowerCase());
      damaged.push({ relPath: s.relPath, reason, historyId: h?.id, title: h?.title ?? s.title });
    });
  }

  // ---- Fragments saved by a previous chkdsk -------------------------------
  // chkdsk on FAT saves lost chains as File<nnnn>.chk in the root (per
  // Microsoft's docs); some Windows versions use FOUND.<nnn>\ folders.
  const recoverable: string[] = [];
  const chkFiles: string[] = rootNames.filter(n => /^file\d{4}\.chk$/i.test(n));
  for (const dir of rootNames.filter(n => /^FOUND\.\d{3}$/i.test(n))) {
    try { chkFiles.push(...(await readdir(join(root, dir))).filter(x => /\.chk$/i.test(x)).map(f => `${dir}/${f}`)); }
    catch { fsErrors = true; }
  }
  for (const rel of chkFiles.slice(0, 2000)) {
    if (signal.aborted) break;
    try {
      const fh = await open(join(root, rel), 'r');
      try {
        const head = await readAt(fh, 0, 4096);
        if (head.toString('latin1', 0, 3) === 'ID3' || hasMp3Sync(head.subarray(0, 512))) recoverable.push(rel);
      } finally { await fh.close(); }
    } catch { /* unreadable fragment */ }
  }

  const parts: string[] = [];
  if (fsErrors) parts.push('file system errors');
  if (damaged.length) parts.push(`${damaged.length} damaged song${damaged.length === 1 ? '' : 's'}`);
  if (junk.length) parts.push(`${junk.length} leftover temporary file${junk.length === 1 ? '' : 's'}`);
  if (recoverable.length) parts.push(`${recoverable.length} recoverable song fragment${recoverable.length === 1 ? '' : 's'}`);

  return {
    historyFixes,
    verdicts,
    health: {
      checkedAt: now,
      state: fsErrors || damaged.length ? 'damaged' : junk.length || recoverable.length ? 'warn' : 'ok',
      knownDrive, fsErrors, junk, damaged, recoverable,
      summary: parts.length ? `Found ${parts.join(', ')}.` : 'No problems found.',
    },
  };
}
