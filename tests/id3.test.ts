import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { id3v2Size, mergeTags, parseId3v1, parseId3v2 } from '../src/bun/id3';
import { inspectAudioFile } from '../src/bun/health';

const syncsafe = (n: number) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
function frame(ver: 3 | 4, id: string, enc: number, text: Buffer): Buffer {
  const data = Buffer.concat([Buffer.from([enc]), text]);
  const size = ver === 4 ? Buffer.from(syncsafe(data.length)) : (() => { const b = Buffer.alloc(4); b.writeUInt32BE(data.length); return b; })();
  return Buffer.concat([Buffer.from(id, 'latin1'), size, Buffer.from([0, 0]), data]);
}
function tag(ver: 3 | 4, frames: Buffer[], padding = 64): Buffer {
  const body = Buffer.concat([...frames, Buffer.alloc(padding)]);
  return Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([ver, 0, 0]), Buffer.from(syncsafe(body.length)), body]);
}
const utf16bom = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
const utf16be = (s: string) => { const b = Buffer.from(s, 'utf16le'); b.swap16(); return b; };

describe('ID3 tags', () => {
  test('v2.3 with UTF-16 (BOM) and Latin-1', () => {
    const t = tag(3, [frame(3, 'TIT2', 1, utf16bom('Héllo ♪')), frame(3, 'TPE1', 0, Buffer.from('Adele', 'latin1')), frame(3, 'TALB', 0, Buffer.from('25\0', 'latin1'))]);
    expect(parseId3v2(t)).toEqual({ title: 'Héllo ♪', artist: 'Adele', album: '25' });
    expect(id3v2Size(t)).toBe(t.length);
  });
  test('v2.4 with UTF-8, UTF-16BE and multiple values', () => {
    const t = tag(4, [frame(4, 'TIT2', 3, Buffer.from('夜に駆ける', 'utf8')), frame(4, 'TPE1', 3, Buffer.from('YOASOBI\0Ayase', 'utf8')), frame(4, 'TALB', 2, utf16be('THE BOOK'))]);
    expect(parseId3v2(t)).toEqual({ title: '夜に駆ける', artist: 'YOASOBI, Ayase', album: 'THE BOOK' });
  });
  test('a truncated buffer yields the frames that fit, never throws', () => {
    const big = frame(3, 'APIC', 0, Buffer.alloc(20000));
    const t = tag(3, [frame(3, 'TIT2', 0, Buffer.from('First')), big, frame(3, 'TPE1', 0, Buffer.from('Later'))]);
    expect(parseId3v2(t.subarray(0, 4096))).toEqual({ title: 'First' });
    expect(parseId3v2(t)).toEqual({ title: 'First', artist: 'Later' });
    expect(parseId3v2(Buffer.from('not a tag at all'))).toBeNull();
    expect(parseId3v2(Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0x7f, 0x7f, 0x7f, 0x7f, 0xff]))).toEqual({});
  });
  test('ID3v1 at the end, merged under v2', () => {
    const v1 = Buffer.alloc(128);
    v1.write('TAG', 0, 'latin1'); v1.write('Old title', 3, 'latin1'); v1.write('Old artist', 33, 'latin1'); v1.write('Old album', 63, 'latin1');
    expect(parseId3v1(v1)).toEqual({ title: 'Old title', artist: 'Old artist', album: 'Old album' });
    expect(mergeTags({ title: 'New' }, parseId3v1(v1))).toEqual({ title: 'New', artist: 'Old artist', album: 'Old album' });
    expect(mergeTags(null, null)).toBeUndefined();
  });
  test('health check reads tags of a real-looking MP3, even behind a big picture', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'umm-id3-'));
    try {
      const frameHdr = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
      const audio = Buffer.concat(Array.from({ length: 200 }, () => Buffer.concat([frameHdr, Buffer.alloc(413, 0x55)])));
      const t = tag(3, [frame(3, 'APIC', 0, Buffer.alloc(30000, 1)), frame(3, 'TIT2', 0, Buffer.from('Behind art')), frame(3, 'TPE1', 0, Buffer.from('Band'))]);
      const p = join(dir, 'song.mp3');
      writeFileSync(p, Buffer.concat([t, audio]));
      const r = await inspectAudioFile(p, t.length + audio.length);
      expect(r.reason).toBeNull();
      expect(r.tags).toEqual({ title: 'Behind art', artist: 'Band' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
