/**
 * Everything that WRITES to the USB stick lives here.
 *
 * How the old design could corrupt the stick over time:
 *  - yt-dlp downloaded straight onto the stick: .part files, fragments, an
 *    intermediate .webm, a thumbnail, ffmpeg's conversion output, then a
 *    second ffmpeg pass to embed cover art = many rewrites per song on a
 *    FAT32 flash device (slow, wears it out, fragments the FAT).
 *  - Pulling the stick or cancelling mid-way left .part/.webm/.temp.mp3
 *    junk and half-written .mp3 files that car stereos then choke on.
 *  - Cancel killed yt-dlp but not its ffmpeg child, which kept writing.
 *  - Nothing was ever flushed; an "eject" was never offered.
 *  - Song titles became file names verbatim: names like "CON", trailing dots
 *    or spaces, or two songs with the same title (silent overwrite / skip).
 *
 * Now: the finished MP3 is copied in ONE sequential pass to
 * `<name>.mp3.umm-partial`, fsynced, size-verified, then renamed to its
 * final name. A yanked stick leaves at most one *.umm-partial file, which is
 * cleaned up automatically the next time the stick is plugged in.
 */

import { open, rename, stat, unlink, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join, extname, resolve, sep } from 'path';
import { IS_WIN } from './paths';
import { runProcess } from './proc';
import { AUDIO_EXTENSIONS, detectDrives, type DriveInternal } from './usb';

export const PARTIAL_SUFFIX = '.umm-partial';
const SAFETY_MARGIN = 2 * 1024 * 1024; // keep FAT/exFAT metadata headroom

export class UsbFullError extends Error {
  constructor(need: number, free: number) {
    super(`USB is full — needs ${(need / 1048576).toFixed(1)} MB, only ${(free / 1048576).toFixed(1)} MB free.`);
  }
}
export class UsbGoneError extends Error {
  constructor() { super('USB was removed during copy — it will be copied again when you plug it back in.'); }
}

// --------------------------------------------------------------------------
// File names safe for FAT32 / exFAT / NTFS and car stereos
// --------------------------------------------------------------------------

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export function sanitizeFilename(name: string, maxLen = 120): string {
  let s = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '') // invisible / bidi controls
    .replace(/\s+/g, ' ')
    .trim();
  // Trim by UTF-16 length without splitting a surrogate pair.
  if (s.length > maxLen) {
    s = s.slice(0, maxLen);
    if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
  }
  s = s.replace(/[. ]+$/g, '').replace(/^[. ]+/g, ''); // Windows strips these silently
  if (!s) s = 'Untitled';
  if (RESERVED.test(s.split('.')[0]!)) s = `_${s}`;
  return s;
}

/** Pick `<base>.mp3`, or `<base> (2).mp3`, … if taken (case-insensitive on FAT). */
export async function uniqueTarget(root: string, base: string, ext = '.mp3'): Promise<string> {
  let names: Set<string>;
  try { names = new Set((await readdir(root)).map(n => n.toLowerCase())); } catch { names = new Set(); }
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
  signal: AbortSignal;
  onProgress: (pct: number) => void;
}

/** Copy one finished MP3 onto the stick safely. Returns the final file name. */
export async function copyToUsb(opts: CopyOptions): Promise<string> {
  const { src, drive, title, signal, onProgress } = opts;
  const root = drive.path;
  const size = (await stat(src)).size;

  // Fresh free-space reading (cheap) — the cached one may be seconds old.
  const fresh = (await detectDrives()).find(d => d.id === drive.id);
  if (!fresh) throw new UsbGoneError();
  if (fresh.freeBytes < size + SAFETY_MARGIN) throw new UsbFullError(size + SAFETY_MARGIN, fresh.freeBytes);

  const finalName = await uniqueTarget(root, sanitizeFilename(title));
  const finalPath = join(root, finalName);
  const tmpPath = finalPath + PARTIAL_SUFFIX;

  const input = await open(src, 'r');
  let output;
  try {
    output = await open(tmpPath, 'w');
  } catch (e) {
    await input.close();
    throw mapFsError(e);
  }

  try {
    // 1 MiB chunks: large sequential writes are what flash controllers like.
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let done = 0;
    let lastPct = -1;
    while (done < size) {
      if (signal.aborted) throw new Error('Cancelled');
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
    await input.close();

    const written = (await stat(tmpPath)).size;
    if (written !== size) throw new Error(`Copy verification failed (${written} of ${size} bytes)`);

    await rename(tmpPath, finalPath);
    if (!IS_WIN) await fsyncDir(root);
    return finalName;
  } catch (e) {
    try { await output?.close(); } catch { /* ignore */ }
    try { await input.close(); } catch { /* ignore */ }
    try { await unlink(tmpPath); } catch { /* stick may be gone */ }
    throw mapFsError(e);
  }
}

async function fsyncDir(dir: string): Promise<void> {
  try { const h = await open(dir, 'r'); await h.sync(); await h.close(); } catch { /* not supported everywhere */ }
}

function mapFsError(e: unknown): Error {
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return new Error('USB is full.');
  if (code === 'ENOENT' || code === 'EIO' || code === 'ENODEV' || code === 'ENXIO') return new UsbGoneError();
  if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return new Error('USB is write-protected or read-only (check the lock switch on the stick).');
  return e instanceof Error ? e : new Error(String(e));
}

// --------------------------------------------------------------------------
// Cleanup of leftovers (ours and from older app versions that wrote yt-dlp
// temp files straight to the stick)
// --------------------------------------------------------------------------

const JUNK = [
  new RegExp(`${PARTIAL_SUFFIX.replace('.', '\\.')}$`, 'i'),
  /\.part$/i, /\.part-Frag\d+(\.part)?$/i, /\.ytdl$/i, /\.temp\.(mp3|m4a|webm|opus)$/i,
];

export async function cleanupPartials(root: string): Promise<number> {
  let removed = 0;
  let names: string[];
  try { names = await readdir(root); } catch { return 0; }
  for (const n of names) {
    if (JUNK.some(r => r.test(n))) {
      try { await unlink(join(root, n)); removed++; } catch { /* ignore */ }
    }
  }
  if (removed) console.log(`[usb] removed ${removed} partial/temporary file(s) from ${root}`);
  return removed;
}

// --------------------------------------------------------------------------
// Delete (validated) and eject
// --------------------------------------------------------------------------

/** Resolve a UI-supplied relative path safely inside the drive root. */
export function resolveOnDrive(root: string, relPath: string): string | null {
  const full = resolve(root, relPath);
  const rootNorm = resolve(root);
  const inside = full.toLowerCase().startsWith((rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep).toLowerCase());
  if (!inside) return null;
  if (!AUDIO_EXTENSIONS.has(extname(full).toLowerCase())) return null;
  return full;
}

export async function deleteFromUsb(root: string, relPath: string): Promise<void> {
  const full = resolveOnDrive(root, relPath);
  if (!full) throw new Error('Refusing to delete a file outside the USB music folder.');
  if (!existsSync(full)) return; // already gone
  try { await unlink(full); } catch (e) { throw mapFsError(e); }
}

export async function ejectDrive(drive: DriveInternal): Promise<void> {
  if (IS_WIN) {
    const letter = drive.path.slice(0, 2); // "E:"
    // Shell "Eject" verb — same as Explorer's right-click → Eject.
    const script = `$d=(New-Object -ComObject Shell.Application).Namespace(17).ParseName('${letter}'); if($d){$d.InvokeVerb('Eject')}`;
    await runProcess(['powershell', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 20_000 });
  } else if (drive.device) {
    const r = await runProcess(['udisksctl', 'unmount', '-b', drive.device], { timeoutMs: 20_000 });
    if (r.code !== 0) {
      const u = await runProcess(['umount', drive.path], { timeoutMs: 20_000 });
      if (u.code !== 0) throw new Error('Could not eject — close any program using the USB and try again.');
    }
    void runProcess(['udisksctl', 'power-off', '-b', drive.device], { timeoutMs: 20_000 });
  }

  // Wait for the volume to actually disappear.
  for (let i = 0; i < 20; i++) {
    await Bun.sleep(500);
    if (!(await detectDrives()).some(d => d.id === drive.id)) return;
  }
  throw new Error('Windows could not eject the USB — close any program or window using it and try again.');
}
