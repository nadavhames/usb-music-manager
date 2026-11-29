/**
 * Crash-safe JSON persistence.
 *
 * The old code did `writeFileSync(file, json)` which truncates the file first;
 * a crash, power cut or full disk mid-write left an empty/partial file, the
 * next read failed to parse, fell back to defaults, and the next write then
 * PERMANENTLY overwrote the user's whole download history with `[]`.
 *
 * This store:
 *  - writes to `<file>.tmp`, fsyncs it, keeps the previous good copy as
 *    `<file>.bak`, then renames the tmp file over the original (atomic on
 *    NTFS and ext4);
 *  - on load, validates the shape with a normaliser; if the main file is
 *    unreadable it falls back to `.bak`, and moves the broken file aside to
 *    `<file>.corrupt-<timestamp>` instead of silently overwriting it;
 *  - keeps the value in memory so reads never touch the disk;
 *  - coalesces bursts of writes (e.g. progress updates) with a short debounce
 *    and flushes synchronously on exit.
 */

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeSync,
} from 'fs';
import { dirname } from 'path';
import { errnoCode } from './errors';

export type Normalizer<T> = (raw: unknown) => T | null;

const allStores = new Set<JsonStore<unknown>>();

export class JsonStore<T> {
  private value: T;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Where the value came from at startup; 'backup' means the main file was damaged. */
  readonly recoveredFrom: 'main' | 'backup' | 'defaults';

  constructor(
    readonly file: string,
    private readonly defaults: () => T,
    private readonly normalize: Normalizer<T>,
    private readonly debounceMs = 300,
  ) {
    const loaded = this.load();
    this.value = loaded.value;
    this.recoveredFrom = loaded.from;
    allStores.add(this as JsonStore<unknown>);
  }

  get(): T { return this.value; }

  set(value: T, opts: { immediate?: boolean } = {}): void {
    this.value = value;
    this.dirty = true;
    if (opts.immediate) { this.flush(); return; }
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.debounceMs);
    }
  }

  update(fn: (v: T) => T | void, opts?: { immediate?: boolean }): T {
    const res = fn(this.value);
    this.set(res === undefined ? this.value : res, opts);
    return this.value;
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.dirty) return;
    try {
      writeJsonAtomic(this.file, this.value);
      this.dirty = false;
    } catch (e) {
      // Keep dirty so the next set()/flush() retries; never throw into callers.
      console.error(`[store] failed to write ${this.file}:`, e);
    }
  }

  private load(): { value: T; from: 'main' | 'backup' | 'defaults' } {
    const main = tryRead(this.file, this.normalize);
    if (main.ok) return { value: main.value, from: 'main' };

    const bak = tryRead(this.file + '.bak', this.normalize);
    if (main.exists) quarantine(this.file);
    if (bak.ok) {
      console.warn(`[store] ${this.file} unreadable — restored from .bak`);
      // Re-persist the recovered value so the main file is healthy again.
      try { writeJsonAtomic(this.file, bak.value); } catch { /* retry on next write */ }
      return { value: bak.value, from: 'backup' };
    }
    return { value: this.defaults(), from: 'defaults' };
  }
}

/** Flush every store synchronously (call on shutdown). */
export function flushAllStores(): void {
  for (const s of allStores) s.flush();
}

// --------------------------------------------------------------------------
// Low-level helpers
// --------------------------------------------------------------------------

/** JSON.parse that tolerates the BOM Notepad adds when someone hand-edits a file. */
export function parseJson(text: string): unknown {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

function tryRead<T>(file: string, normalize: Normalizer<T>):
  { ok: true; value: T; exists: true } | { ok: false; exists: boolean } {
  if (!existsSync(file)) return { ok: false, exists: false };
  try {
    const value = normalize(parseJson(readFileSync(file, 'utf-8')));
    if (value === null) return { ok: false, exists: true };
    return { ok: true, value, exists: true };
  } catch {
    return { ok: false, exists: true };
  }
}

function quarantine(file: string): void {
  try {
    renameRetry(file, `${file}.corrupt-${Date.now()}`);
    console.warn(`[store] moved unreadable ${file} aside`);
  } catch { /* best effort */ }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  // Compact: large queues/History are rewritten often; indentation doubles the bytes.
  const data = Buffer.from(JSON.stringify(value), 'utf-8');

  const fd = openSync(tmp, 'w');
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  // Keep the last known-good version as .bak, then move the new one in.
  if (existsSync(file)) {
    try { renameRetry(file, `${file}.bak`); } catch { /* fall through: rename tmp over file */ }
  }
  renameRetry(tmp, file);
}

/**
 * Windows antivirus / indexer can briefly hold a handle on a freshly written
 * file and make rename fail with EPERM/EBUSY. Retry a few times.
 */
export function renameRetry(from: string, to: string): void {
  let lastErr: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      lastErr = e;
      const code = errnoCode(e);
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      Bun.sleepSync(20 * (i + 1));
    }
  }
  throw lastErr;
}

export function safeUnlink(file: string): void {
  try { unlinkSync(file); } catch { /* ignore */ }
}

// --------------------------------------------------------------------------
// Small validation helpers for normalisers
// --------------------------------------------------------------------------

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
export const num = (v: unknown): number | undefined =>
  (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
