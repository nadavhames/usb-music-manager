import { describe, expect, test } from 'bun:test';
import { deflateRawSync } from 'zlib';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractZip, listZip } from '../src/bun/zip';

/** Minimal zip writer for fixtures (stored + deflate). */
function makeZip(files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const comp = f.deflate ? deflateRawSync(f.data) : f.data;
    const name = Buffer.from(f.name);
    const crc = Bun.hash.crc32(f.data) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(f.deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(f.deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE((0o100755 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe('zip extractor', () => {
  const d = mkdtempSync(join(tmpdir(), 'umm-zip-'));
  const big = Buffer.alloc(300_000, 'abc');
  const zipPath = join(d, 't.zip');
  writeFileSync(zipPath, makeZip([
    { name: 'yt-dlp.exe', data: Buffer.from('exe') },
    { name: '_internal/lib/x.dll', data: big, deflate: true },
    { name: 'ffmpeg-x/bin/ffplay.exe', data: Buffer.from('no') },
  ]));

  test('lists entries', async () => {
    expect((await listZip(zipPath)).map(e => e.name)).toEqual(['yt-dlp.exe', '_internal/lib/x.dll', 'ffmpeg-x/bin/ffplay.exe']);
  });

  test('extracts stored + deflated entries byte-exact, honours pick()', async () => {
    const out = join(d, 'out');
    await extractZip(zipPath, out, n => (n.includes('ffplay') ? null : n));
    expect(readFileSync(join(out, 'yt-dlp.exe'), 'utf-8')).toBe('exe');
    expect(readFileSync(join(out, '_internal/lib/x.dll')).equals(big)).toBe(true);
    expect(existsSync(join(out, 'ffmpeg-x'))).toBe(false);
  });

  test('rejects zip-slip paths', async () => {
    const evil = join(d, 'evil.zip');
    writeFileSync(evil, makeZip([{ name: '../../escape.txt', data: Buffer.from('x') }]));
    await expect(extractZip(evil, join(d, 'o2'))).rejects.toThrow(/Unsafe path/);
  });

  test('rejects non-zip input', async () => {
    const bad = join(d, 'bad.zip');
    writeFileSync(bad, 'definitely not a zip');
    await expect(listZip(bad)).rejects.toThrow();
  });
});
