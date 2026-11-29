import { describe, expect, test } from 'bun:test';
import { youtubeId, videoKey } from '../src/bun/links';
import { AppError, errnoCode, errorCode, isCode } from '../src/bun/errors';
import { Backoff, waitUntil } from '../src/bun/retry';
import { parseJson } from '../src/bun/store';
import { shaFromSumsList } from '../src/bun/tools';

describe('links', () => {
  test('youtubeId finds the id in every URL form, and nothing in other links', () => {
    for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtu.be/dQw4w9WgXcQ?t=3', 'https://youtube.com/live/dQw4w9WgXcQ', 'https://www.youtube.com/embed/dQw4w9WgXcQ'])
      expect(youtubeId(u)).toBe('dQw4w9WgXcQ');
    expect(youtubeId('https://example.com/song')).toBeNull();
    expect(videoKey(' https://example.com/song ')).toBe('https://example.com/song');
  });
});

describe('error helpers', () => {
  test('isCode matches any of several codes; errorCode defaults to internal', () => {
    const e = new AppError('usb-busy', 'busy');
    expect(isCode(e, 'usb-absent', 'usb-busy')).toBe(true);
    expect(isCode(e, 'usb-full')).toBe(false);
    expect(isCode(new Error('x'), 'internal')).toBe(false);
    expect(errorCode(e)).toBe('usb-busy');
    expect(errorCode(new TypeError('x'))).toBe('internal');
  });
  test('errnoCode reads system errors only', () => {
    expect(errnoCode(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errnoCode(new AppError('usb-full', 'full'))).toBeUndefined();
    expect(errnoCode(null)).toBeUndefined();
  });
});

describe('retry', () => {
  test('Backoff doubles up to the cap and resets', () => {
    const b = new Backoff(30, 100);
    expect([b.next(), b.next(), b.next(), b.next()]).toEqual([30, 60, 100, 100]);
    b.reset();
    expect(b.next()).toBe(30);
  });
  test('waitUntil reports whether the condition held in time', async () => {
    let n = 0;
    expect(await waitUntil(() => ++n >= 3, 1_000, 1)).toBe(true);
    expect(await waitUntil(() => false, 20, 5)).toBe(false);
  });
});

describe('parsing', () => {
  test('parseJson tolerates a Notepad BOM', () => {
    expect(parseJson('﻿{"a":1}')).toEqual({ a: 1 });
  });
  test('shaFromSumsList finds the asset (binary-mode "*" marker too)', () => {
    const sha = 'a'.repeat(64);
    expect(shaFromSumsList(`${'b'.repeat(64)}  other.zip\n${sha.toUpperCase()} *yt-dlp_win.zip\n`, 'yt-dlp_win.zip')).toBe(sha);
    expect(() => shaFromSumsList('', 'x.zip')).toThrow();
  });
});
