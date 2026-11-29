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
import type { BackupSong, Song, UsbHealth, DamagedSong } from '../shared/types';
import type { DriveInternal } from './usb';
import { sanitizeFilename, PARTIAL_SUFFIX } from './usbWriter';

/** How the v0.0.x app turned a title into a file name. */
export function legacySanitize(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200);
}

const ALWAYS_JUNK = [
  new RegExp(`${PARTIAL_SUFFIX.replace('.', '\\.')}$`, 'i'),
  /\.part$/i, /\.part-Frag\d+(\.part)?$/i, /\.ytdl$/i, /\.temp\.(mp3|m4a|webm|opus|jpg|png|webp)$/i,
];
/** yt-dlp intermediates — junk only on a stick this app has written to. */
const INTERMEDIATE = /\.(webm|m4a|opus|weba|webp|jpg|jpeg|png)$/i;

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

/** Returns a reason string if the file looks broken, else null. */
export async function checkAudioFile(path: string, size: number): Promise<string | null> {
  if (size === 0) return 'empty file (0 bytes)';
  if (size < 16 * 1024) return 'file is too small to be a song';
  let fh;
  try { fh = await open(path, 'r'); } catch { return 'cannot be opened (read error)'; }
  try {
    const head = await readAt(fh, 0, 4096);
    if (head.length < 16) return 'cannot be read';
    if (allZero(head)) return 'contains no data (all zeros)';

    const ext = extname(path).toLowerCase();
    if (ext === '.mp3') {
      let audioStart = 0;
      if (head.toString('latin1', 0, 3) === 'ID3') {
        const tagSize = ((head[6]! & 0x7f) << 21) | ((head[7]! & 0x7f) << 14) | ((head[8]! & 0x7f) << 7) | (head[9]! & 0x7f);
        audioStart = 10 + tagSize + ((head[5]! & 0x10) ? 10 : 0);
        if (audioStart + 1024 > size) return 'song data missing (download was interrupted)';
      }
      const audio = audioStart === 0 ? head : await readAt(fh, audioStart, 4096);
      if (!hasMp3Sync(audio)) return 'not a valid MP3 (damaged or incomplete)';
    } else if (ext === '.flac' && head.toString('latin1', 0, 4) !== 'fLaC') return 'not a valid FLAC file';
    else if ((ext === '.ogg' || ext === '.opus') && head.toString('latin1', 0, 4) !== 'OggS') return 'not a valid Ogg file';
    else if (ext === '.wav' && head.toString('latin1', 0, 4) !== 'RIFF') return 'not a valid WAV file';
    else if (ext === '.m4a' && head.toString('latin1', 4, 8) !== 'ftyp') return 'not a valid M4A file';

    // Data never flushed to the stick before it was pulled reads back as zeros.
    const tailLen = Math.min(16 * 1024, size);
    const tail = await readAt(fh, size - tailLen, tailLen);
    if (allZero(tail)) return 'end of the song is missing (stick was removed while writing)';
    if (size > 256 * 1024) {
      const mid = await readAt(fh, Math.floor(size / 2), 8192);
      if (allZero(mid)) return 'part of the song is missing (file system damage)';
    }
    return null;
  } catch {
    return 'read error — the USB may be damaged';
  } finally {
    await fh.close().catch(() => {});
  }
}

// --------------------------------------------------------------------------
// The check
// --------------------------------------------------------------------------

export interface HealthResult {
  health: UsbHealth;
  /** History entries whose stored file name should be updated. */
  historyFixes: { id: string; filename: string }[];
}

export async function checkUsbHealth(
  drive: DriveInternal,
  songs: Song[],
  scanErrors: number,
  history: BackupSong[],
  knownIds: string[],
  signal: AbortSignal,
): Promise<HealthResult> {
  const now = Date.now();
  if (!drive.readable) {
    return {
      historyFixes: [],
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
  const byLower = new Map(songs.map(s => [s.relPath.toLowerCase(), s] as const));
  const historyFixes: { id: string; filename: string }[] = [];
  const historyByFile = new Map<string, BackupSong>();
  for (const h of history) {
    const candidates = [h.filename, `${legacySanitize(h.title)}.mp3`, `${sanitizeFilename(h.title)}.mp3`];
    const found = candidates.find(c => byLower.has(c.toLowerCase()));
    if (found) {
      const real = byLower.get(found.toLowerCase())!.relPath;
      historyByFile.set(real.toLowerCase(), h);
      if (real !== h.filename) historyFixes.push({ id: h.id, filename: real });
    } else {
      // Not on the stick: remember its expected name so a damaged file can
      // still be matched by name below.
      for (const c of candidates) if (!historyByFile.has(c.toLowerCase())) historyByFile.set(c.toLowerCase(), h);
    }
  }

  const junkLeft = rootNames.filter(n => ALWAYS_JUNK.some(r => r.test(n)));
  const knownDrive = knownIds.includes(drive.id) || historyFixes.length > 0 ||
    songs.some(s => historyByFile.has(s.relPath.toLowerCase())) || junkLeft.length > 0;

  // ---- Leftovers at the root (where the old version wrote) ---------------
  const junk = [...junkLeft];
  const interrupted = new Set<string>(); // mp3 base names with an intermediate next to them
  if (knownDrive) {
    for (const n of rootNames) {
      if (!INTERMEDIATE.test(n) || junk.includes(n)) continue;
      const base = basename(n, extname(n));
      const hasMp3 = lowerRoot.has(`${base}.mp3`.toLowerCase());
      const isSong = historyByFile.has(`${base}.mp3`.toLowerCase());
      if (!hasMp3 && !isSong) continue; // could be the user's own file — leave it
      junk.push(n);
      if (hasMp3 && /\.(webm|m4a|opus|weba)$/i.test(n)) interrupted.add(`${base}.mp3`.toLowerCase());
    }
  }

  // ---- Song files ---------------------------------------------------------
  const damaged: DamagedSong[] = [];
  const CONC = 2; // gentle on slow USB 2.0 sticks; this runs in the background
  for (let i = 0; i < songs.length; i += CONC) {
    if (signal.aborted) break;
    const batch = songs.slice(i, i + CONC);
    const reasons = await Promise.all(batch.map(s =>
      interrupted.has(s.relPath.toLowerCase())
        ? Promise.resolve('conversion was interrupted (song is incomplete)')
        : checkAudioFile(join(root, s.relPath), s.size)));
    batch.forEach((s, j) => {
      const reason = reasons[j];
      if (!reason) return;
      if (/read error|cannot be opened/.test(reason)) fsErrors = true;
      const h = historyByFile.get(s.relPath.toLowerCase());
      damaged.push({ relPath: s.relPath, reason, historyId: h?.id, title: h?.title ?? s.title });
    });
  }

  // ---- Fragments saved by a previous chkdsk -------------------------------
  const recoverable: string[] = [];
  for (const dir of rootNames.filter(n => /^FOUND\.\d{3}$/i.test(n))) {
    let files: string[] = [];
    try { files = await readdir(join(root, dir)); } catch { fsErrors = true; continue; }
    for (const f of files.filter(x => /\.chk$/i.test(x)).slice(0, 2000)) {
      if (signal.aborted) break;
      const rel = `${dir}/${f}`;
      try {
        const fh = await open(join(root, dir, f), 'r');
        try {
          const head = await readAt(fh, 0, 4096);
          if (head.toString('latin1', 0, 3) === 'ID3' || hasMp3Sync(head.subarray(0, 512))) recoverable.push(rel);
        } finally { await fh.close(); }
      } catch { /* unreadable fragment */ }
    }
  }

  const parts: string[] = [];
  if (fsErrors) parts.push('file-system errors');
  if (damaged.length) parts.push(`${damaged.length} damaged song${damaged.length === 1 ? '' : 's'}`);
  if (junk.length) parts.push(`${junk.length} leftover temporary file${junk.length === 1 ? '' : 's'}`);
  if (recoverable.length) parts.push(`${recoverable.length} recoverable song fragment${recoverable.length === 1 ? '' : 's'}`);

  return {
    historyFixes,
    health: {
      checkedAt: now,
      state: fsErrors || damaged.length ? 'damaged' : junk.length || recoverable.length ? 'warn' : 'ok',
      knownDrive, fsErrors, junk, damaged, recoverable,
      summary: parts.length ? `Found ${parts.join(', ')}.` : 'No problems found.',
    },
  };
}
