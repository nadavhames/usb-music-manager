import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { addToQueue, getQueue, cancelQueueItem, retryQueueItem, removeQueueItem, clearFinished, stopAll } from '../src/bun/queue';
import { DATA_DIR } from '../src/bun/paths';

// Workers never start here: initQueue() is not called, so this exercises the
// state machine and persistence only.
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

  test('persists to queue.json (survives restarts)', () => {
    stopAll(); // flushes
    const saved = JSON.parse(readFileSync(join(DATA_DIR, 'queue.json'), 'utf-8'));
    expect(saved.some((i: { title: string }) => i.title === 'B')).toBe(true);
    clearFinished();
  });
});
