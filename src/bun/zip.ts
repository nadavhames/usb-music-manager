/**
 * Minimal, dependency-free ZIP extractor (stored + deflate, zip64 aware).
 *
 * Used to unpack the yt-dlp / ffmpeg / Node.js release archives without relying
 * on tar.exe / PowerShell being present (and without spawning anything). It
 * reads one entry at a time from disk, so peak memory is the size of the
 * largest single file in the archive — not the whole archive.
 */

import { open, mkdir, chmod } from 'fs/promises';
import { inflateRaw } from 'zlib';
import { promisify } from 'util';
import { join, normalize, isAbsolute, sep } from 'path';

const inflateRawAsync = promisify(inflateRaw);

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  mode: number; // unix mode bits (0 if not recorded)
  isDir: boolean;
}

const SIG_EOCD    = 0x06054b50;
const SIG_EOCD64L = 0x07064b50;
const SIG_EOCD64  = 0x06064b50;
const SIG_CEN     = 0x02014b50;
const SIG_LOC     = 0x04034b50;

export async function listZip(file: string): Promise<ZipEntry[]> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file (no end-of-central-directory record)');

    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);

    // Zip64 end of central directory
    if (cdOffset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
      const loc = eocd - 20;
      if (loc >= 0 && tail.readUInt32LE(loc) === SIG_EOCD64L) {
        const e64Off = Number(tail.readBigUInt64LE(loc + 8));
        const e64 = Buffer.alloc(56);
        await fh.read(e64, 0, 56, e64Off);
        if (e64.readUInt32LE(0) !== SIG_EOCD64) throw new Error('Corrupt zip64 record');
        count    = Number(e64.readBigUInt64LE(32));
        cdSize   = Number(e64.readBigUInt64LE(40));
        cdOffset = Number(e64.readBigUInt64LE(48));
      }
    }

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    const entries: ZipEntry[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== SIG_CEN) throw new Error('Corrupt zip central directory');
      const method   = cd.readUInt16LE(p + 10);
      let compSize   = cd.readUInt32LE(p + 20);
      let uncompSize = cd.readUInt32LE(p + 24);
      const nameLen  = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const cmtLen   = cd.readUInt16LE(p + 32);
      const extAttr  = cd.readUInt32LE(p + 38);
      let locOff     = cd.readUInt32LE(p + 42);
      const name     = cd.toString('utf-8', p + 46, p + 46 + nameLen).replace(/\\/g, '/');

      // Zip64 extended info extra field
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (uncompSize === 0xffffffff) { uncompSize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (compSize === 0xffffffff)   { compSize   = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (locOff === 0xffffffff)     { locOff     = Number(cd.readBigUInt64LE(q)); q += 8; }
        }
        x += 4 + len;
      }

      entries.push({
        name, method, compressedSize: compSize, size: uncompSize, localHeaderOffset: locOff,
        mode: (extAttr >>> 16) & 0o7777, isDir: name.endsWith('/'),
      });
      p += 46 + nameLen + extraLen + cmtLen;
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/**
 * Extract entries for which `pick(name)` returns a relative output path
 * (or null to skip). Returns the list of written files.
 */
export async function extractZip(
  file: string,
  destDir: string,
  pick: (name: string) => string | null = n => n,
): Promise<string[]> {
  const entries = await listZip(file);
  const fh = await open(file, 'r');
  const written: string[] = [];
  const root = normalize(destDir);
  try {
    for (const e of entries) {
      if (e.isDir) continue;
      const rel = pick(e.name);
      if (!rel) continue;

      const out = normalize(join(root, rel));
      if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..') || !out.startsWith(root + sep)) {
        throw new Error(`Unsafe path in archive: ${e.name}`);
      }

      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, e.localHeaderOffset);
      if (lh.readUInt32LE(0) !== SIG_LOC) throw new Error(`Corrupt local header: ${e.name}`);
      const dataOff = e.localHeaderOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);

      const comp = Buffer.alloc(e.compressedSize);
      await fh.read(comp, 0, e.compressedSize, dataOff);

      let data: Buffer;
      if (e.method === 0) data = comp;
      else if (e.method === 8) data = await inflateRawAsync(comp);
      else throw new Error(`Unsupported zip compression method ${e.method} for ${e.name}`);
      if (data.length !== e.size) throw new Error(`Size mismatch extracting ${e.name}`);

      await mkdir(join(out, '..'), { recursive: true });
      await Bun.write(out, data);
      if (process.platform !== 'win32' && (e.mode & 0o111)) await chmod(out, 0o755);
      written.push(out);
    }
  } finally {
    await fh.close();
  }
  return written;
}
