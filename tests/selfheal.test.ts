import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { classifyFailure } from '../src/bun/ytdlp';
import { looksLikeStaleYtdlp } from '../src/bun/tools';
import { VIDEO_REASONS } from '../src/bun/errors';
import { checkUsbHealth, inspectAudioFile } from '../src/bun/health';

describe('yt-dlp self-heal is reachable for "YouTube changed" failures', () => {
  const stale = [
    'ERROR: [youtube] dQw4w9WgXcQ: Unable to extract nsig function code; please report this issue on https://github.com/yt-dlp/yt-dlp/issues',
    'ERROR: unable to download video data: HTTP Error 403: Forbidden',
    'ERROR: [youtube] dQw4w9WgXcQ: Requested format is not available. Use --list-formats for a list of available formats',
    'ERROR: [youtube] dQw4w9WgXcQ: Only images are available for download. use --list-formats to see them',
    'ERROR: [youtube] dQw4w9WgXcQ: Signature extraction failed: Some formats may be missing',
  ];
  for (const s of stale) {
    test(s.slice(0, 60), () => {
      const e = classifyFailure(s);
      expect(looksLikeStaleYtdlp(s)).toBe(true);
      // The queue heals unless the reason is about the video itself, or the network.
      expect(e.code).not.toBe('network');
      expect(e.reason && VIDEO_REASONS.has(e.reason)).toBeFalsy();
    });
  }
  test('unknown "please report" errors read plainly, not as raw yt-dlp text', () => {
    const e = classifyFailure('ERROR: [youtube] x: Unable to extract nsig function code; please report this issue');
    expect(e.reason).toBe('downloader-outdated');
    expect(e.message).toMatch(/downloader needs an update/);
  });
  test('problems with the video itself never trigger an update', () => {
    for (const s of ['ERROR: Private video', 'ERROR: [youtube] x: Sign in to confirm your age']) {
      const e = classifyFailure(s);
      expect(e.reason && VIDEO_REASONS.has(e.reason)).toBe(true);
    }
  });
});

describe('health check never caches "damaged" for files it simply couldn’t read', () => {
  test('a file deleted since the scan is not a problem', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'umm-gone-'));
    try {
      expect(await inspectAudioFile(join(dir, 'nope.mp3'), 5_000_000)).toEqual({ reason: null, gone: true });
      const songs = [{ id: 'a', filename: 'a.mp3', relPath: 'a.mp3', size: 5_000_000, mtimeMs: 1, title: 'a' }];
      const r = await checkUsbHealth({ id: 'v', path: dir, label: '', fsType: 'FAT32', totalBytes: 1, freeBytes: 1, readable: true } as never,
        songs, 0, [], [], new AbortController().signal);
      expect(r.health.damaged).toHaveLength(0);
      expect(r.health.fsErrors).toBe(false);
      expect(r.verdicts).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('a file that really is broken is still reported and remembered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'umm-rd-'));
    try {
      const p = join(dir, 'b.mp3');
      writeFileSync(p, Buffer.alloc(0));
      const songs = [{ id: 'b', filename: 'b.mp3', relPath: 'b.mp3', size: 5_000_000, mtimeMs: 1, title: 'b' }];
      const r = await checkUsbHealth({ id: 'v', path: dir, label: '', fsType: 'FAT32', totalBytes: 1, freeBytes: 1, readable: true } as never,
        songs, 0, [], [], new AbortController().signal);
      expect(r.health.damaged).toHaveLength(1);
      expect(r.verdicts['b.mp3']?.reason).toBeTruthy();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('History ↔ files on the USB', () => {
  const { matchHistoryToFiles } = require('../src/bun/health') as typeof import('../src/bun/health');
  const h = (id: string, title: string, filename: string) => ({ id, title, filename, youtubeUrl: `https://youtu.be/${id.padEnd(11, 'x')}`, downloadedAt: '' });
  test('two songs with the same title never share one file', () => {
    const a = h('a', 'Daft Punk - One More Time', 'Daft Punk - One More Time.mp3');
    const b = h('b', 'Daft Punk - One More Time', 'Daft Punk - One More Time (2).mp3');
    const { owner, missing } = matchHistoryToFiles([b, a], ['Daft Punk - One More Time.mp3']);
    expect([...owner.values()].map(x => x.id)).toEqual(['a']); // exact name wins, even listed second
    expect(missing.map(x => x.id)).toEqual(['b']);
  });
  test('old-app and Music/ names are found when nobody owns them', () => {
    const { owner, missing } = matchHistoryToFiles([h('c', 'A: B', 'renamed.mp3')], ['Music/A_ B.mp3']);
    expect(missing).toHaveLength(0);
    expect([...owner.keys()]).toEqual(['music/a_ b.mp3']);
  });
});
