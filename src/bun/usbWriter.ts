/**
 * Everything that WRITES to the USB stick lives here. Callers must hold the
 * UsbController lock (`withUsb`) — nothing in this file writes concurrently.
 *
 * How the old design could damage sticks over time:
 *  - yt-dlp downloaded straight onto the stick: .part files, fragments, an
 *    intermediate .webm, a thumbnail, ffmpeg's conversion output, then a
 *    second ffmpeg pass to embed cover art — many rewrites per song on a
 *    FAT32 flash device (slow, wears it out, fragments the FAT).
 *  - Pulling the stick or cancelling mid-way left junk and half-written MP3s.
 *  - Cancel killed yt-dlp but not its ffmpeg child, which kept writing.
 *  - Nothing was flushed; there was no "safely remove".
 *  - Titles became file names verbatim: "CON", trailing dots, or two songs
 *    with the same title (silent overwrite / skip).
 *
 * Now: the finished MP3 is copied in ONE sequential pass to
 * `<name>.mp3.umm-partial`, fsynced, size-verified, then renamed to its
 * final name. A yanked stick leaves at most one *.umm-partial file, which is
 * removed automatically the next time the stick is plugged in.
 */

import { open, rename, stat, unlink, readdir, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join, extname, resolve, sep, dirname, basename } from 'path';
import { IS_WIN } from './paths';
import { runPowerShell, runProcess } from './proc';
import { AppError, cancelledError, usbFsError } from './errors';
import { AUDIO_EXTENSIONS, detectDrives, type DriveInternal } from './usb';
import { waitUntil } from './retry';

export const PARTIAL_SUFFIX = '.umm-partial';
const SAFETY_MARGIN = 2 * 1024 * 1024; // keep FAT/exFAT metadata headroom

// --------------------------------------------------------------------------
// File names safe for FAT32 / exFAT / NTFS and car stereos
// --------------------------------------------------------------------------

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * Tidy a YouTube title into a song name: drop bracketed clutter such as
 * "(Official Video)", "[HD]", "(Lyrics)", "| Official Audio". Conservative —
 * only brackets made of clutter words are removed, so "(Live)", "(Remix)"
 * and "(Remastered 2011)" stay.
 */
const CLUTTER = /^(official|music|video|audio|lyrics?|lyric|visuali[sz]er|hd|hq|4k|1080p|720p|full|clip|mv|m\/v|version|with|on|screen|explicit|clean|high|quality|\s|&|-)+$/i;
export function cleanTitle(title: string): string {
  let t = title.replace(/[([{【]([^)\]}】]*)[)\]}】]/g, (whole, inner: string) => (CLUTTER.test(inner.trim()) ? '' : whole));
  t = t.replace(/\s*[|｜]\s*(official\s+)?(music\s+)?(video|audio|lyrics?)\b.*$/i, '');
  t = t.replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim().replace(/[-–—:|]+$/, '').trim();
  return t || title.trim();
}

export function sanitizeFilename(name: string, maxLen = 120): string {
  let s = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '') // invisible / bidi controls
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > maxLen) {
    s = s.slice(0, maxLen);
    if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1); // don't split a surrogate pair
  }
  s = s.replace(/[. ]+$/g, '').replace(/^[. ]+/g, ''); // Windows strips these silently
  if (!s) s = 'Untitled';
  if (RESERVED.test(s.split('.')[0]!)) s = `_${s}`;
  return s;
}

/** Pick `<base>.mp3`, or `<base> (2).mp3`, … if taken (case-insensitive like FAT). */
export async function uniqueTarget(dir: string, base: string, ext = '.mp3'): Promise<string> {
  let names: Set<string>;
  try { names = new Set((await readdir(dir)).map(n => n.toLowerCase())); } catch { names = new Set(); }
  for (let i = 1; i < 1000; i++) {
    const candidate = i === 1 ? `${base}${ext}` : `${base} (${i})${ext}`;
    if (!names.has(candidate.toLowerCase()) && !names.has((candidate + PARTIAL_SUFFIX).toLowerCase())) return candidate;
  }
  return `${base} ${Date.now()}${ext}`;
}

// --------------------------------------------------------------------------
// Copy
// --------------------------------------------------------------------------

export interface CopyOptions {
  src: string;
  drive: DriveInternal;
  title: string;
  /**
   * Repair: relative path of a damaged song this copy replaces. The new file
   * is fully written and verified BEFORE the damaged one is removed, and it
   * takes over the damaged file's name and folder.
   */
  replaceRelPath?: string;
  signal: AbortSignal;
  onProgress: (pct: number) => void;
}

/** Copy one finished MP3 onto the stick safely. Returns the final relative path. */
export async function copyToUsb(opts: CopyOptions): Promise<string> {
  const { src, drive, title, signal, onProgress } = opts;
  const root = drive.path;
  const size = (await stat(src)).size;

  // Fresh free-space reading (cheap) — the cached one may be seconds old.
  const fresh = (await detectDrives())?.find(d => d.id === drive.id);
  if (fresh && fresh.freeBytes < size + SAFETY_MARGIN) {
    const missing = size + SAFETY_MARGIN - fresh.freeBytes;
    throw new AppError('usb-full', `Your USB is full. Free up ${(missing / 1048576).toFixed(1)} MB more to fit this song.`);
  }

  // A replacement whose damaged file (or folder) is gone becomes a normal copy.
  let replacing = opts.replaceRelPath ? resolveOnDrive(root, opts.replaceRelPath) : null;
  if (replacing && !existsSync(dirname(replacing))) replacing = null;
  const dir = replacing ? dirname(replacing) : await songFolder(drive);
  // Decide the final name FIRST; the temp file is named after it.
  const finalName = replacing ? basename(replacing) : await uniqueTarget(dir, sanitizeFilename(title));
  const tmpPath = join(dir, finalName + PARTIAL_SUFFIX);

  const input = await open(src, 'r');
  let output: Awaited<ReturnType<typeof open>> | null = null;
  try {
    output = await open(tmpPath, 'w');

    // 1 MiB chunks: large sequential writes are what flash controllers like.
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let done = 0;
    let lastPct = -1;
    while (done < size) {
      if (signal.aborted) throw cancelledError();
      const { bytesRead } = await input.read(buf, 0, buf.length, done);
      if (bytesRead === 0) break;
      let off = 0;
      while (off < bytesRead) {
        const { bytesWritten } = await output.write(buf, off, bytesRead - off);
        off += bytesWritten;
      }
      done += bytesRead;
      const pct = Math.floor((done / size) * 100);
      if (pct !== lastPct) { lastPct = pct; onProgress(pct); }
    }
    // Make sure the bytes are on the stick, not in a cache, before renaming.
    await output.sync();
    await output.close();
    output = null;

    const written = (await stat(tmpPath)).size;
    if (written !== size) throw new AppError('usb-io', 'The copy didn’t match the original, so your USB may be damaged. In “My songs”, open the ⋯ menu and choose Check this USB for problems.', `${written} of ${size} bytes`);

    // Last moment a cancel is honoured: after the rename the song is on the stick.
    if (signal.aborted) throw cancelledError();
    let finalPath = join(dir, finalName);
    if (replacing) {
      // New copy is safe on the stick; only now remove the damaged one.
      try { await unlink(replacing); } catch { /* already gone */ }
    }
    if (existsSync(finalPath)) {
      // Damaged file couldn't be removed, or something else took the name meanwhile.
      finalPath = join(dir, await uniqueTarget(dir, `${basename(finalName, extname(finalName))} (new)`));
    }
    await renameOnStick(tmpPath, finalPath);
    await flushMetadata(finalPath, dir);
    return relativeOnDrive(root, finalPath);
  } catch (e) {
    // Reported in USB terms: once the local source is open, failures come from the stick.
    try { await output?.close(); } catch { /* ignore */ }
    try { await unlink(tmpPath); } catch { /* stick may be gone */ }
    throw usbFsError(e);
  } finally {
    await input.close().catch(() => {});
  }
}

/**
 * Rename with retries: antivirus and the search indexer briefly hold fresh
 * files on Windows (EPERM/EBUSY/EACCES). A lock that outlasts the retries
 * is not a write-protected stick, so it isn't reported as one.
 */
async function renameOnStick(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try { await rename(from, to); return; } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const locked = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!locked) throw e;
      if (i >= 6) throw new AppError('usb-busy', 'Another program (often antivirus) is holding the song on your USB. The app tries again shortly.', String(e));
      await Bun.sleep(150 * (i + 1));
    }
  }
}

function relativeOnDrive(root: string, full: string): string {
  return full.slice(resolve(root).replace(/[\\/]+$/, '').length + 1).split(sep).join('/');
}

/**
 * Windows caches file-system metadata (directory entries, the FAT) even when
 * file data is written through — "to store any metadata changes to disk, the
 * file must either be flushed or be opened with FILE_FLAG_WRITE_THROUGH"
 * (Microsoft, File Caching). The data was flushed before the rename; flush
 * again afterwards so the rename itself reaches the stick. FlushFileBuffers
 * needs a writable handle, hence 'r+'. On Linux, fsync the directory.
 */
async function flushMetadata(file: string, dir: string): Promise<void> {
  try {
    const h = await open(IS_WIN ? file : dir, IS_WIN ? 'r+' : 'r');
    try { await h.sync(); } finally { await h.close(); }
  } catch (e) {
    console.warn('[usb] metadata flush failed (data is already flushed):', (e as Error).message);
  }
}

/**
 * Where new songs go. The root normally (what car stereos expect), except on
 * FAT16 — sticks ≤ 2 GB — whose root folder holds only 512 entries (a long
 * file name uses several), so copies would fail with space still free.
 */
async function songFolder(drive: DriveInternal): Promise<string> {
  if (drive.fsType.toUpperCase() !== 'FAT') return drive.path;
  const dir = join(drive.path, 'Music');
  await mkdir(dir, { recursive: true }).catch(e => { throw usbFsError(e); });
  return dir;
}

// --------------------------------------------------------------------------
// Automatic cleanup — ONLY this app's own unambiguous leftovers.
// (Older versions' leftovers are removed by Repair, with checks; see health.ts.)
// --------------------------------------------------------------------------

export async function cleanupPartials(root: string): Promise<number> {
  let removed = 0;
  // Songs go to the root, or to Music\ on FAT16 sticks.
  for (const dir of [root, join(root, 'Music')]) {
    let names: string[];
    try { names = await readdir(dir); } catch { continue; }
    for (const n of names) {
      if (n.toLowerCase().endsWith(PARTIAL_SUFFIX)) {
        try { await unlink(join(dir, n)); removed++; } catch { /* ignore */ }
      }
    }
  }
  if (removed) console.log(`[usb] removed ${removed} interrupted copy file(s) from ${root}`);
  return removed;
}

// --------------------------------------------------------------------------
// Delete (validated) and eject
// --------------------------------------------------------------------------

/** Resolve a UI-supplied relative path safely inside the drive root. Audio files only. */
export function resolveOnDrive(root: string, relPath: string): string | null {
  const full = resolve(root, relPath);
  const rootNorm = resolve(root);
  const prefix = (rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep).toLowerCase();
  if (!full.toLowerCase().startsWith(prefix)) return null;
  if (!AUDIO_EXTENSIONS.has(extname(full).toLowerCase())) return null;
  return full;
}

export async function deleteFromUsb(root: string, relPath: string): Promise<void> {
  const full = resolveOnDrive(root, relPath);
  if (!full) throw new AppError('internal', 'That file isn’t on your USB, so it wasn’t deleted.');
  if (!existsSync(full)) return; // already gone
  try { await unlink(full); } catch (e) { throw usbFsError(e); }
}

export async function ejectDrive(drive: DriveInternal): Promise<void> {
  if (IS_WIN) {
    const letter = drive.path.slice(0, 2); // "E:"
    // Shell "Eject" verb — same as Explorer's right-click → Eject.
    await runPowerShell(`$d=(New-Object -ComObject Shell.Application).Namespace(17).ParseName('${letter}'); if($d){$d.InvokeVerb('Eject')}`, 20_000);
  } else if (drive.device) {
    // udisksctl needs no root; plain umount is the fallback where udisks isn't installed.
    const tryRun = (cmd: string[]) => runProcess(cmd, { timeoutMs: 20_000 }).catch(e => ({ code: -1, stderrTail: String(e) }));
    const r = await tryRun(['udisksctl', 'unmount', '-b', drive.device]);
    if (r.code !== 0) {
      const u = await tryRun(['umount', drive.path]);
      if (u.code !== 0) throw new AppError('usb-busy', 'Couldn’t safely remove your USB. Close any program using it, then try again.', r.stderrTail + u.stderrTail);
    }
    void tryRun(['udisksctl', 'power-off', '-b', drive.device]);
  }

  // The eject request returns before Windows has finished: wait for the volume to disappear.
  const gone = await waitUntil(async () => {
    const now = await detectDrives();
    return !!now && !now.some(d => d.id === drive.id);
  }, 10_000, 500);
  if (!gone) throw new AppError('usb-busy', 'Windows couldn’t safely remove your USB. Close any program or File Explorer window using it, then try again.');
}
