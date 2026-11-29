/**
 * Single-instance guard.
 *
 * Two copies of the app would both poll the stick, both copy songs, and both
 * write settings/History/queue — duplicates on the stick or a damaged History.
 * So the first process holds `instance.lock` (created atomically with 'wx' and
 * kept fresh by a heartbeat); a second launch asks the first to come to the
 * front and exits. A lock whose heartbeat is older than STALE_MS belongs to a
 * crashed process and is taken over.
 *
 * This module must not import anything that touches app data at load time —
 * it runs before the rest of the app is loaded.
 */

import { closeSync, existsSync, mkdirSync, openSync, statSync, unlinkSync, utimesSync, writeSync } from 'fs';
import { join } from 'path';
import { DATA_DIR } from './paths';
import { errnoCode } from './errors';

const LOCK = join(DATA_DIR, 'instance.lock');
const FOCUS = join(DATA_DIR, 'focus.request');
const HEARTBEAT_MS = 5_000;
const STALE_MS = 20_000;

let heartbeat: ReturnType<typeof setInterval> | null = null;
let focusWatch: ReturnType<typeof setInterval> | null = null;

function tryCreate(): boolean {
  try {
    const fd = openSync(LOCK, 'wx');
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return true;
  } catch (e) {
    if (errnoCode(e) === 'EEXIST') return false;
    throw e;
  }
}

/** True if this process is now the only instance. */
export function acquireInstanceLock(): boolean {
  mkdirSync(DATA_DIR, { recursive: true });
  let ok = tryCreate();
  if (!ok) {
    let age = Infinity;
    try { age = Date.now() - statSync(LOCK).mtimeMs; } catch { /* vanished */ }
    if (age > STALE_MS) {
      try { unlinkSync(LOCK); } catch { /* raced with another starter */ }
      ok = tryCreate();
    }
  }
  if (!ok) {
    // Ask the running instance to show its window.
    try { const fd = openSync(FOCUS, 'w'); closeSync(fd); } catch { /* best effort */ }
    return false;
  }
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    const now = new Date();
    try { utimesSync(LOCK, now, now); } catch { /* recreated on next start */ }
  }, HEARTBEAT_MS);
  return true;
}

/** Call `onFocus` whenever a second launch asked us to come to the front. */
export function watchFocusRequests(onFocus: () => void): void {
  if (focusWatch) clearInterval(focusWatch);
  focusWatch = setInterval(() => {
    if (!existsSync(FOCUS)) return;
    try { unlinkSync(FOCUS); } catch { /* ignore */ }
    onFocus();
  }, 1_000);
}

export function releaseInstanceLock(): void {
  if (heartbeat) clearInterval(heartbeat);
  if (focusWatch) clearInterval(focusWatch);
  heartbeat = focusWatch = null;
  try { unlinkSync(LOCK); } catch { /* ignore */ }
}
