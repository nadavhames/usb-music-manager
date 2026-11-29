// Run on its own (`bun test ./tests/isolated/pipeline.ts`): it replaces the
// download/convert stages and the tools module, which must not leak into
// the other test files (Bun shares one module cache per run).
import { describe, expect, mock, test } from 'bun:test';

const log: string[] = [];
let downloading = 0, maxDownloading = 0, encoding = 0, maxEncoding = 0, overlapped = false;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

mock.module('../../src/bun/tools', () => ({
  getToolsStatus: () => ({ ready: true, canSearch: true, tools: [] }),
  ensureFreshYtdlp: async () => {},
  healAfterFailure: async () => false,
  runToolMaintenance: async () => {},
  ensureTool: async () => 'up-to-date',
}));
mock.module('../../src/bun/ytdlp', () => ({
  fetchAudio: async (o: { id: string }) => {
    downloading++; maxDownloading = Math.max(maxDownloading, downloading);
    if (encoding > 0) overlapped = true;
    log.push(`dl+ ${o.id}`);
    await sleep(40);
    downloading--; log.push(`dl- ${o.id}`);
    return { id: o.id, src: 'x', thumb: null, meta: {}, sound: { evenVolume: true, skipNonMusic: true } };
  },
  encodeToStaging: async (f: { id: string }) => {
    encoding++; maxEncoding = Math.max(maxEncoding, encoding);
    if (downloading > 0) overlapped = true;
    log.push(`enc+ ${f.id}`);
    await sleep(60);
    encoding--; log.push(`enc- ${f.id}`);
    return 'staged.mp3';
  },
  findStagedFile: () => null,
  cleanupItemFiles: () => {},
  sweepOrphans: () => {},
}));

const { initQueue, addToQueue, getQueue, kick, OVERLAP } = await import('../../src/bun/queue');

describe('download/convert overlap', () => {
  test('one download and one conversion at a time; they overlap on a capable PC', async () => {
    initQueue({
      usb: { writableDrive: () => null } as never,
      onChange: () => {}, onProgress: () => {}, onHistoryChanged: () => {}, onBatchCopied: () => {},
    });
    addToQueue(['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc', 'ddddddddddd'].map(id => ({ url: `https://youtu.be/${id}`, title: id })));
    kick();
    for (let i = 0; i < 100 && getQueue().some(q => q.status !== 'waiting-usb'); i++) await sleep(20);
    expect(getQueue().map(q => q.status)).toEqual(['waiting-usb', 'waiting-usb', 'waiting-usb', 'waiting-usb']);
    expect(maxDownloading).toBe(1);   // YouTube still sees one download at a time
    expect(maxEncoding).toBe(1);      // one conversion at a time
    expect(overlapped).toBe(OVERLAP); // overlap only where the PC can afford it
  });
});
