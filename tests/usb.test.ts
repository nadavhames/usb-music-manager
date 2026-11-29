import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readdirSync } from 'fs';
import { join, sep } from 'path';
import { tmpdir } from 'os';
import { sanitizeFilename, uniqueTarget, resolveOnDrive, cleanupPartials, PARTIAL_SUFFIX } from '../src/bun/usbWriter';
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
  test('removes interrupted copies and old yt-dlp leftovers only', async () => {
    const d = mkdtempSync(join(tmpdir(), 'umm-clean-'));
    for (const n of ['Song.mp3', 'Song.mp3' + PARTIAL_SUFFIX, 'x.webm.part', 'x.f251.webm.part-Frag3', 'y.temp.mp3', 'z.ytdl', 'keep.m4a'])
      writeFileSync(join(d, n), 'x');
    expect(await cleanupPartials(d)).toBe(5);
    expect(readdirSync(d).sort()).toEqual(['Song.mp3', 'keep.m4a']);
  });
});

describe('scanAudioFiles', () => {
  test('finds audio in subfolders, skips system/hidden folders and partials', async () => {
    const d = mkdtempSync(join(tmpdir(), 'umm-scan-'));
    const { mkdirSync } = await import('fs');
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
