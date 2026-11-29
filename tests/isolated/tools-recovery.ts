// Run on its own (`bun test ./tests/isolated/tools-recovery.ts`): the files
// must be damaged BEFORE the tools module first loads, and the network is
// replaced. Covers what a previous version (or a crash, or antivirus) can
// leave behind.
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DATA_DIR, TOOLS_DIR } from '../../src/bun/paths';

// No network in this test: every download attempt fails like being offline.
globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;

mkdirSync(TOOLS_DIR, { recursive: true });
// 1. The tools record is garbage (power cut mid-write in an old build) …
writeFileSync(join(TOOLS_DIR, 'tools.json'), '{"tools": {"ytdlp": {"exe": "C:\\\\x');
// … and its backup names a yt-dlp that starts but is broken (exits 1),
// plus a Node.js whose files are gone.
const broken = join(TOOLS_DIR, 'ytdlp', 'abc123', 'yt-dlp');
mkdirSync(join(broken, '..'), { recursive: true });
writeFileSync(broken, '#!/bin/sh\nexit 1\n');
chmodSync(broken, 0o755);
writeFileSync(join(TOOLS_DIR, 'tools.json.bak'), JSON.stringify({
  tools: {
    ytdlp: { exe: broken, dir: join(broken, '..'), sha256: 'abc123', version: '2024.01.01', installedAt: 1, checkedAt: 1 },
    node: { exe: join(TOOLS_DIR, 'node', 'gone', 'node'), dir: join(TOOLS_DIR, 'node', 'gone'), sha256: 'def', version: 'v20', installedAt: 1, checkedAt: 1 },
  },
  ytdlp: { channel: 'stable' },
}));
// 2. The previous app version's own files: a damaged yt-dlp copy and settings.
mkdirSync(join(DATA_DIR, 'bin'), { recursive: true });
writeFileSync(join(DATA_DIR, 'bin', 'yt-dlp.exe'), 'not a program');
writeFileSync(join(DATA_DIR, 'settings.json'), '{"theme": "da');

const tools = await import('../../src/bun/tools');
const { settings } = await import('../../src/bun/data');

describe('recovering from damaged tool records and files', () => {
  test('a garbage tools record falls back to its backup and is kept aside', () => {
    expect(readdirSync(TOOLS_DIR).some(f => f.startsWith('tools.json.corrupt-'))).toBe(true);
    const s = tools.getToolsStatus();
    // Node.js's files are gone: not ready. yt-dlp's file exists: shown as ready until checked.
    expect(s.tools.find(t => t.name === 'node')!.status).not.toBe('ready');
    expect(s.ready).toBe(false);
  });

  test('startup check: a yt-dlp that no longer starts is dropped and reinstalled (here: offline, so it says so)', async () => {
    await tools.ensureTool('ytdlp', { force: true, verify: true, timeoutMs: 500 });
    const y = tools.getToolsStatus().tools.find(t => t.name === 'ytdlp')!;
    expect(y.status).toBe('error');           // not "ready" with a broken copy
    expect(y.offline).toBe(true);             // "No internet connection. The app tries again by itself."
    expect(tools.acquireTools()).toBeNull();  // nothing will run the broken copy
    const saved = JSON.parse(readFileSync(join(TOOLS_DIR, 'tools.json'), 'utf-8'));
    expect(saved.tools.ytdlp).toBeUndefined(); // the broken record is forgotten
  });

  test('the previous version’s files never get in the way', () => {
    // Its yt-dlp copy is never used (only the app’s own, checksum-verified one) …
    expect(tools.acquireTools()).toBeNull();
    // … and a damaged settings file is set aside; defaults are used.
    expect(settings.get().theme).toBe('system');
    expect(readdirSync(DATA_DIR).some(f => f.startsWith('settings.json.corrupt-'))).toBe(true);
    expect(existsSync(join(DATA_DIR, 'bin', 'yt-dlp.exe'))).toBe(true); // removed after the first successful install
  });
});
