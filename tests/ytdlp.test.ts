import { describe, expect, test } from 'bun:test';
import { formatDuration, classifyFailure } from '../src/bun/ytdlp';
import { looksLikeStaleYtdlp } from '../src/bun/tools';
import { assertSafeUrl, isUrl, videoKey } from '../src/bun/links';

const friendlyError = (stderr: string) => classifyFailure(stderr).message;

describe('friendlyError', () => {
  test('maps common yt-dlp failures to plain language', () => {
    expect(friendlyError('ERROR: [youtube] abc: Video unavailable')).toMatch(/no longer available/);
    expect(friendlyError('ERROR: [youtube] abc: Sign in to confirm your age')).toMatch(/age-restricted/);
    expect(friendlyError("ERROR: [youtube] abc: Sign in to confirm you’re not a bot")).toMatch(/blocking downloads/);
    expect(friendlyError('urlopen error [Errno 11001] getaddrinfo failed')).toMatch(/internet connection/);
  });
  test('falls back to the last ERROR line without the noisy prefix', () => {
    expect(friendlyError('[info] x\nERROR: [youtube] dQw4w9WgXcQ: Something odd')).toBe('Something odd');
  });
});

describe('self-heal detection', () => {
  test('recognises errors fixed by updating yt-dlp', () => {
    expect(looksLikeStaleYtdlp('ERROR: Unable to extract player response')).toBe(true);
    expect(looksLikeStaleYtdlp('WARNING: nsig extraction failed')).toBe(true);
    expect(looksLikeStaleYtdlp('ERROR: Private video')).toBe(false);
  });
});

describe('helpers', () => {
  test('videoKey normalises URL variants', () => {
    for (const u of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1', 'https://youtu.be/dQw4w9WgXcQ', 'https://m.youtube.com/shorts/dQw4w9WgXcQ'])
      expect(videoKey(u)).toBe('dQw4w9WgXcQ');
  });
  test('formatDuration', () => {
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3725)).toBe('1:02:05');
    expect(formatDuration(undefined)).toBe('');
  });
  test('isUrl', () => {
    expect(isUrl('https://youtube.com/playlist?list=x')).toBe(true);
    expect(isUrl('youtu.be/abc')).toBe(true);
    expect(isUrl('daft punk')).toBe(false);
  });
});

describe('classifyFailure / assertSafeUrl', () => {
  test('error codes drive retry behaviour', () => {
    expect(classifyFailure('urlopen error timed out').code).toBe('network');
    expect(classifyFailure('ERROR: Private video').code).toBe('video');
    expect(classifyFailure('ERROR: x').detail).toBe('ERROR: x');
  });
  test('only http(s) links reach yt-dlp', () => {
    expect(assertSafeUrl('https://youtu.be/abc')).toBe('https://youtu.be/abc');
    expect(() => assertSafeUrl('--exec=calc')).toThrow();
    expect(() => assertSafeUrl('file:///C:/Windows')).toThrow();
  });
});
