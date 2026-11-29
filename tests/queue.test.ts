import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { addToQueue, getQueue, cancelQueueItem, retryQueueItem, removeQueueItem, clearFinished, stopAll, initQueue, cancelAllWaiting } from '../src/bun/queue';
import { DATA_DIR } from '../src/bun/paths';
import type { UsbController } from '../src/bun/usbController';
import type { QueueItem } from '../src/shared/types';

// Workers can't start here (no tools are installed and there is no stick),
// so this exercises the state machine and persistence only.
describe('download queue', () => {
  test('de-duplicates the same video across URL variants', () => {
    const r = addToQueue([
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'A' },
      { url: 'https://youtu.be/dQw4w9WgXcQ', title: 'A again' },
    ]);
    expect(r).toEqual({ added: 1, skipped: 1 });
  });

  test('pending → cancelled → pending (retry) → removed', () => {
    const item = getQueue().find(i => i.title === 'A')!;
    expect(item.status).toBe('pending');
    cancelQueueItem(item.id);
    expect(getQueue().find(i => i.id === item.id)!.status).toBe('cancelled');
    retryQueueItem(item.id);
    expect(getQueue().find(i => i.id === item.id)!.status).toBe('pending');
    removeQueueItem(item.id);
    expect(getQueue().some(i => i.id === item.id)).toBe(false);
  });

  test('retry is a no-op for an item that is not failed/cancelled', () => {
    addToQueue([{ url: 'https://youtu.be/aaaaaaaaaaa', title: 'B' }]);
    const b = getQueue().find(i => i.title === 'B')!;
    retryQueueItem(b.id);
    expect(getQueue().find(i => i.id === b.id)!.status).toBe('pending');
  });

  test('batch actions push the list to the UI once, without raw error text', () => {
    const pushes: QueueItem[][] = [];
    initQueue({
      usb: { writableDrive: () => null } as unknown as UsbController,
      onChange: items => pushes.push(items), onProgress: () => {}, onHistoryChanged: () => {}, onBatchCopied: () => {},
    });
    addToQueue(['ccccccccccc', 'ddddddddddd', 'eeeeeeeeeee'].map(id => ({ url: `https://youtu.be/${id}`, title: id })));
    expect(pushes.length).toBe(1);
    const waiting = getQueue().filter(i => i.status === 'pending').length;
    expect(cancelAllWaiting()).toBe(waiting);
    expect(pushes.length).toBe(2);
    expect(pushes[1]!.every(i => i.status !== 'pending' && !('errorDetail' in i))).toBe(true);
    for (const i of getQueue()) if (i.title !== 'B') removeQueueItem(i.id);
    retryQueueItem(getQueue().find(i => i.title === 'B')!.id);
  });

  test('persists to queue.json (survives restarts)', () => {
    stopAll(); // flushes
    const saved = JSON.parse(readFileSync(join(DATA_DIR, 'queue.json'), 'utf-8'));
    expect(saved.some((i: { title: string }) => i.title === 'B')).toBe(true);
    clearFinished();
  });
});
