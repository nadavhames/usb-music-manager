import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readdirSync, mkdirSync, utimesSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { classifyFailure } from '../src/bun/ytdlp';
import { interpretLink } from '../src/bun/links';
import { looksLikeStaleYtdlp } from '../src/bun/tools';
import { cleanupPartials, copyToUsb, PARTIAL_SUFFIX } from '../src/bun/usbWriter';
import { acquireInstanceLock, releaseInstanceLock } from '../src/bun/instance';
import { addToQueue, getQueue, clearFinished, cancelQueueItem } from '../src/bun/queue';
import { DATA_DIR } from '../src/bun/paths';

describe('links', () => {
  test('watch link inside a playlist = that one video, playlist offered', () => {
    for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123', 'https://youtu.be/dQw4w9WgXcQ?list=PL123']) {
      const r = interpretLink(u);
      expect(r.isPlaylist).toBe(false);
      expect(r.playlistUrl).toBe('https://www.youtube.com/playlist?list=PL123');
    }
  });
  test('playlist link, channel link, upper-case scheme', () => {
    expect(interpretLink('https://music.youtube.com/playlist?list=PL9').isPlaylist).toBe(true);
    const ch = interpretLink('youtube.com/@someband');
    expect(ch.isPlaylist).toBe(true);
    expect(ch.target).toBe('https://youtube.com/@someband/videos');
    expect(interpretLink('HTTPS://www.youtube.com/watch?v=dQw4w9WgXcQ').target).toMatch(/^https:\/\/www\.youtube\.com\/watch/);
  });
});

describe('error handling', () => {
  test('progress markers never become the error message', () => {
    expect(classifyFailure('UMMPROG  45.3%\nUMMPROG  46.0%').message).toBe('Couldn’t download this song.');
  });
  test('age/bot checks do not trigger a yt-dlp self-update', () => {
    expect(looksLikeStaleYtdlp('ERROR: Sign in to confirm your age')).toBe(false);
    expect(looksLikeStaleYtdlp('ERROR: Sign in to confirm you’re not a bot')).toBe(false);
    expect(looksLikeStaleYtdlp('ERROR: Unable to extract nsig')).toBe(true);
  });
});

describe('USB writes', () => {
  const drive = (root: string) => ({ id: 'vol-x', path: root, label: '', fsType: 'FAT32', totalBytes: 1e9, freeBytes: 5e8, readable: true });
  test('interrupted copies are cleaned from Music\\ too', async () => {
    const root = mkdtempSync(join(tmpdir(), 'umm-c-'));
    mkdirSync(join(root, 'Music'));
    writeFileSync(join(root, 'Music', 'a.mp3' + PARTIAL_SUFFIX), 'x');
    expect(await cleanupPartials(root)).toBe(1);
    expect(readdirSync(join(root, 'Music'))).toEqual([]);
  });
  test('a replacement whose folder vanished becomes a normal copy (never blocks the queue)', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-s-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-d-'));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(2000, 1));
    const rel = await copyToUsb({ src: join(src, 'a.mp3'), drive: drive(root), title: 'Song', replaceRelPath: 'Gone/Old.mp3', signal: new AbortController().signal, onProgress: () => {} });
    expect(rel).toBe('Song.mp3');
  });
  test('a fresh song keeps its plain name (no " (2)")', async () => {
    const src = mkdtempSync(join(tmpdir(), 'umm-s-'));
    const root = mkdtempSync(join(tmpdir(), 'umm-d-'));
    writeFileSync(join(src, 'a.mp3'), Buffer.alloc(2000, 1));
    expect(await copyToUsb({ src: join(src, 'a.mp3'), drive: drive(root), title: 'Fresh', signal: new AbortController().signal, onProgress: () => {} })).toBe('Fresh.mp3');
  });
});

describe('single instance', () => {
  test('second launch is refused; a stale lock (crashed app) is taken over', () => {
    expect(acquireInstanceLock()).toBe(true);
    expect(acquireInstanceLock()).toBe(false);           // second instance
    expect(existsSync(join(DATA_DIR, 'focus.request'))).toBe(true); // asked the first to show itself
    releaseInstanceLock();
    expect(acquireInstanceLock()).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(DATA_DIR, 'instance.lock'), old, old);  // heartbeat stopped = crashed
    expect(acquireInstanceLock()).toBe(true);
    releaseInstanceLock();
  });
});

describe('queue', () => {
  test('a repair replacement for an already-queued song is attached, not dropped', () => {
    addToQueue([{ url: 'https://youtu.be/bbbbbbbbbbb', title: 'Song' }]);
    const r = addToQueue([{ url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Song', replaceRelPath: 'Song.mp3', replaceDriveId: 'vol-1' }]);
    expect(r.added).toBe(1);
    const item = getQueue().find(i => i.title === 'Song')!;
    expect(item.replaceRelPath).toBe('Song.mp3');
    expect(item.replaceDriveId).toBe('vol-1');
    cancelQueueItem(item.id);
    clearFinished();
  });
});

import { cleanTitle } from '../src/bun/usbWriter';
describe('cleanTitle', () => {
  test('removes YouTube clutter, keeps meaningful tags', () => {
    expect(cleanTitle('Daft Punk - One More Time (Official Video)')).toBe('Daft Punk - One More Time');
    expect(cleanTitle('Adele - Hello [Official Music Video] [HD]')).toBe('Adele - Hello');
    expect(cleanTitle('Queen – Bohemian Rhapsody (Official Video Remastered)')).toBe('Queen – Bohemian Rhapsody (Official Video Remastered)');
    expect(cleanTitle('Coldplay - Yellow (Live in Buenos Aires)')).toBe('Coldplay - Yellow (Live in Buenos Aires)');
    expect(cleanTitle('Song Name (Lyrics)')).toBe('Song Name');
    expect(cleanTitle('Artist - Track | Official Audio')).toBe('Artist - Track');
    expect(cleanTitle('Remix Song (Remix)')).toBe('Remix Song (Remix)');
    expect(cleanTitle('(Official Video)')).toBe('(Official Video)'); // never empty
  });
});
