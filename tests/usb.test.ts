import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, statSync, mkdirSync } from 'fs';
import { join, sep } from 'path';
import { tmpdir } from 'os';
import { sanitizeFilename, uniqueTarget, resolveOnDrive, cleanupPartials, copyToUsb, PARTIAL_SUFFIX } from '../src/bun/usbWriter';
import { scanAudioFiles } from '../src/bun/usb';

describe('sanitizeFilename', () => {
  test('strips characters FAT32 forbids', () => {
    expect(sanitizeFilename('AC/DC: Back <in> "Black"?*|')).toBe('AC_DC_ Back _in_ _Black____');
  });
  test('reserved device names get a prefix', () => {
    expect(sanitizeFilename('CON')).toBe('_CON');
    expect(sanitizeFilename('nul.remix')).toBe('_nul.remix');
    expect(sanitizeFilename('Console')).toBe('Console');
  });
  test('trailing dots/spaces removed (Windows drops them silently)', () => {
    expect(sanitizeFilename('Song...  ')).toBe('Song');
  });
  test('control and bidi characters removed; empty → Untitled', () => {
    expect(sanitizeFilename('\u0007‮')).toBe('Untitled');
  });
  test('length capped without splitting surrogate pairs', () => {
    const s = sanitizeFilename('a'.repeat(119) + '😀😀');
    expect(s.length).toBeLessThanOrEqual(120);
    expect(/[\ud800-\udbff]$/.test(s)).toBe(false);
  });
});

describe('uniqueTarget', () => {
  test('never overwrites an existing song (case-insensitive)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'umm-usb-'));
    writeFileSync(join(d, 'hello.MP3'), 'x');
    writeFileSync(join(d, 'Hello (2).mp3' + PARTIAL_SUFFIX), 'x');
    expect(await uniqueTarget(d, 'Hello')).toBe('Hello (3).mp3');
  });
});

describe('resolveOnDrive', () => {
  const root = mkdtempSync(join(tmpdir(), 'umm-root-'));
  test('allows audio files inside the drive', () => {
    expect(resolveOnDrive(root, 'Music/a.mp3')).toBe(join(root, 'Music', 'a.mp3'));
  });
  test('blocks path traversal and non-audio files', () => {
    expect(resolveOnDrive(root, '../secret.mp3')).toBeNull();
    expect(resolveOnDrive(root, `..${sep}..${sep}etc${sep}passwd`)).toBeNull();
    expect(resolveOnDrive(root, 'notes.txt')).toBeNull();
    expect(resolveOnDrive(root, '/etc/x.mp3')).toBeNull();
  });
});

describe('cleanupPartials', () => {
  test('automatically removes ONLY this app’s interrupted copies — never other programs’ files', async () => {
    const d = mkdtempSync(join(tmpdir(), 'umm-clean-'));
    for (const n of ['Song.mp3', 'Song.mp3' + PARTIAL_SUFFIX, 'browser-download.zip.part', 'x.ytdl', 'y.temp.mp3', 'keep.m4a'])
      writeFileSync(join(d, n), 'x');
    expect(await cleanupPartials(d)).toBe(1);
    expect(readdirSync(d).sort()).toEqual(['Song.mp3', 'browser-download.zip.part', 'keep.m4a', 'x.ytdl', 'y.temp.mp3']);
  });
});

describe('copyToUsb', () => {
  const drive = (root: string) => ({ id: 'vol-x', path: root, label: '', fsType: '', totalBytes: 1e9, freeBytes: 5e8, readable: true });
  test('writes via .umm-partial, verifies, renames; never overwrites an existing song', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-src-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-dst-'));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(3_000_000, 7));
    writeFileSync(join(root, 'My Song.mp3'), 'existing');
    const rel = await copyToUsb({ src: join(src, 'a.mp3'), drive: drive(root), title: 'My Song', signal: new AbortController().signal, onProgress: () => {} });
    expect(rel).toBe('My Song (2).mp3');
    expect(readFileSync(join(root, 'My Song.mp3'), 'utf-8')).toBe('existing');
    expect(statSync(join(root, rel)).size).toBe(3_000_000);
    expect(readdirSync(root).some(n => n.endsWith(PARTIAL_SUFFIX))).toBe(false);
  });
  test('replace: keeps the damaged file until the new copy is complete, then takes its name and folder', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-src-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-dst-'));
    mkdirSync(join(root, 'Rock'));
    writeFileSync(join(root, 'Rock', 'Broken.mp3'), Buffer.alloc(10));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(100_000, 9));
    const rel = await copyToUsb({ src: join(src, 'a.mp3'), drive: drive(root), title: 'Whatever', replaceRelPath: 'Rock/Broken.mp3', signal: new AbortController().signal, onProgress: () => {} });
    expect(rel).toBe('Rock/Broken.mp3');
    expect(statSync(join(root, 'Rock', 'Broken.mp3')).size).toBe(100_000);
  });
  test('FAT16 sticks get songs in a Music folder (root holds only 512 entries)', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-src-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-dst-'));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(1000, 2));
    const rel = await copyToUsb({ src: join(src, 'a.mp3'), drive: { ...drive(root), fsType: 'FAT' }, title: 'Old Stick', signal: new AbortController().signal, onProgress: () => {} });
    expect(rel).toBe('Music/Old Stick.mp3');
  });
  test('cancel mid-copy leaves nothing behind', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-src-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-dst-'));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(5_000_000, 1));
    const ctrl = new AbortController();
    const p = copyToUsb({ src: join(src, 'a.mp3'), drive: drive(root), title: 'X', signal: ctrl.signal, onProgress: pct => { if (pct > 20) ctrl.abort(); } });
    await expect(p).rejects.toThrow(/Cancelled/);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe('scanAudioFiles', () => {
  test('finds audio in subfolders, skips system/hidden folders and partials', async () => {
    const d = mkdtempSync(join(tmpdir(), 'umm-scan-'));
    mkdirSync(join(d, 'Rock'));
    mkdirSync(join(d, 'System Volume Information'));
    writeFileSync(join(d, 'a.mp3'), 'xx');
    writeFileSync(join(d, 'Rock', 'b.FLAC'), 'xxx');
    writeFileSync(join(d, 'System Volume Information', 'c.mp3'), 'x');
    writeFileSync(join(d, 'd.mp3' + PARTIAL_SUFFIX), 'x');
    writeFileSync(join(d, '._e.mp3'), 'x');
    const songs = await scanAudioFiles(d);
    expect(songs.map(s => s.relPath).sort()).toEqual(['Rock/b.FLAC', 'a.mp3']);
    expect(songs.find(s => s.relPath === 'Rock/b.FLAC')!.size).toBe(3);
  });
});
