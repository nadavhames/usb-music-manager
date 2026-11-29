import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { UsbStatusPush } from '../src/bun/usbBridge';
import { startFileServer } from '../src/bun/fileServer';
import type { UsbController } from '../src/bun/usbController';
import type { UsbStatus } from '../src/shared/types';

/** Just enough of a UsbController for the status push. */
function fakeUsb() {
  const s = { phase: 'ready' as UsbStatus['phase'], songsVersion: 1 };
  const usb = {
    getSongsVersion: () => s.songsVersion,
    status: (withSongs: boolean): UsbStatus => ({
      phase: s.phase, activity: null, healthRunning: false, drives: [], songsVersion: s.songsVersion,
      songs: withSongs ? [] : undefined,
    }),
  } as unknown as UsbController;
  return { s, usb };
}

describe('USB status push (minimal redraws)', () => {
  test('an unchanged status is never sent; changes are, with songs only when they changed', async () => {
    const { s, usb } = fakeUsb();
    const sent: UsbStatus[] = [];
    const push = new UsbStatusPush(usb, st => sent.push(st));
    push.full();                       // the UI now has this
    push.schedule();
    await Bun.sleep(150);
    expect(sent).toEqual([]);
    s.phase = 'absent';
    push.schedule(); push.schedule();  // coalesced
    await Bun.sleep(150);
    expect(sent.length).toBe(1);
    expect(sent[0]!.songs).toBeUndefined();
    s.songsVersion++;
    push.schedule();
    await Bun.sleep(150);
    expect(sent.length).toBe(2);
    expect(sent[1]!.songs).toEqual([]);
    push.stop();
  });
});

describe('local file server', () => {
  const root = mkdtempSync(join(tmpdir(), 'umm-fs-'));
  writeFileSync(join(root, 'Song.mp3'), Buffer.from('0123456789'));
  writeFileSync(join(root, 'notes.txt'), 'private');
  const { port, token } = startFileServer(() => root);
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/${path}`, { headers });

  test('serves audio on the stick with Range support and no caching', async () => {
    const full = await get(`${token}/Song.mp3`);
    expect(full.status).toBe(200);
    expect(full.headers.get('cache-control')).toBe('no-store');
    expect(await full.text()).toBe('0123456789');
    const part = await get(`${token}/Song.mp3`, { Range: 'bytes=2-4' });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('234');
    const tail = await get(`${token}/Song.mp3`, { Range: 'bytes=-3' });
    expect(await tail.text()).toBe('789');
    expect((await get(`${token}/Song.mp3`, { Range: 'bytes=50-' })).status).toBe(416);
  });

  test('refuses requests without the token, non-audio files and paths outside the stick', async () => {
    expect((await get('Song.mp3')).status).toBe(403);
    expect((await get(`${token}/notes.txt`)).status).toBe(403);
    expect((await get(`${token}/..%2F..%2Fetc%2Fpasswd.mp3`)).status).toBe(403);
    expect((await get(`${token}/preview/unknown`)).status).toBe(404);
  });
});
