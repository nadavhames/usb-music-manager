import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { JsonStore, isObj, num } from '../src/bun/store';

type Doc = { count: number };
const norm = (raw: unknown): Doc | null => (isObj(raw) && num(raw['count']) !== undefined ? { count: num(raw['count'])! } : null);
const dir = () => mkdtempSync(join(tmpdir(), 'umm-store-'));

describe('JsonStore', () => {
  test('round-trips and keeps a .bak of the previous version', () => {
    const f = join(dir(), 'doc.json');
    const s = new JsonStore<Doc>(f, () => ({ count: 0 }), norm);
    s.set({ count: 1 }, { immediate: true });
    s.set({ count: 2 }, { immediate: true });
    expect(JSON.parse(readFileSync(f, 'utf-8'))).toEqual({ count: 2 });
    expect(JSON.parse(readFileSync(f + '.bak', 'utf-8'))).toEqual({ count: 1 });
    expect(existsSync(f + '.tmp')).toBe(false);
  });

  test('truncated main file → restores from .bak and quarantines the broken file', () => {
    const d = dir();
    const f = join(d, 'doc.json');
    writeFileSync(f + '.bak', JSON.stringify({ count: 41 }));
    writeFileSync(f, '{"count": 4'); // power cut mid-write
    const s = new JsonStore<Doc>(f, () => ({ count: 0 }), norm);
    expect(s.get()).toEqual({ count: 41 });
    expect(s.recoveredFrom).toBe('backup');
    expect(readdirSync(d).some(n => n.startsWith('doc.json.corrupt-'))).toBe(true);
    expect(JSON.parse(readFileSync(f, 'utf-8'))).toEqual({ count: 41 }); // healed
  });

  test('wrong shape (e.g. "null") is treated as corrupt, never crashes', () => {
    const f = join(dir(), 'doc.json');
    writeFileSync(f, 'null');
    const s = new JsonStore<Doc>(f, () => ({ count: 7 }), norm);
    expect(s.get()).toEqual({ count: 7 });
    expect(s.recoveredFrom).toBe('defaults');
  });

  test('empty file and BOM-prefixed file', () => {
    const d = dir();
    writeFileSync(join(d, 'a.json'), '');
    expect(new JsonStore<Doc>(join(d, 'a.json'), () => ({ count: 3 }), norm).get()).toEqual({ count: 3 });
    writeFileSync(join(d, 'b.json'), '﻿{"count": 9}');
    expect(new JsonStore<Doc>(join(d, 'b.json'), () => ({ count: 3 }), norm).get()).toEqual({ count: 9 });
  });

  test('corrupt file is never silently overwritten with defaults', () => {
    const d = dir();
    const f = join(d, 'doc.json');
    writeFileSync(f, 'garbage');
    const s = new JsonStore<Doc>(f, () => ({ count: 0 }), norm);
    s.set({ count: 1 }, { immediate: true });
    const corrupt = readdirSync(d).find(n => n.startsWith('doc.json.corrupt-'))!;
    expect(readFileSync(join(d, corrupt), 'utf-8')).toBe('garbage');
  });
});
