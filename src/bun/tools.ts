/**
 * Managed external tools: yt-dlp, ffmpeg, Node.js.
 *
 * Goal: the user never has to install, update or even think about these.
 *
 *  - Installed automatically on first launch, in the background, in order of
 *    importance (yt-dlp first so search works within seconds).
 *  - yt-dlp is kept at the latest release: checked at startup, every few
 *    hours, and immediately when a download fails with an error that usually
 *    means "YouTube changed something" — in which case the item is retried
 *    automatically after updating.
 *  - Every download is verified against the publisher's SHA-256 checksums
 *    and smoke-tested (`--version`) before it is used.
 *  - Each version is unpacked into its own directory and the manifest is
 *    switched atomically, so an interrupted update can never leave a broken
 *    binary in place, and a running yt-dlp process is never overwritten
 *    (Windows locks running executables).
 *  - The manifest (tools.json) is a JsonStore — if it is corrupted we simply
 *    rediscover/reinstall; nothing user-visible breaks.
 *
 * Why the onedir yt-dlp build (yt-dlp_win.zip) instead of yt-dlp.exe: the
 * single-file exe re-extracts ~25 MB of Python runtime into %TEMP% on EVERY
 * launch (each search, preview and download). The unpacked build starts
 * several times faster and does no extra disk writes — a big deal on slow
 * HDD/eMMC laptops.
 *
 * Why Node.js: since late 2025 yt-dlp needs an external JavaScript runtime
 * to solve YouTube's challenges; without one many videos fail or only expose
 * low-quality formats. See NODE below for why Node over the alternatives.
 */

import { existsSync, readdirSync, rmSync, mkdirSync, renameSync } from 'fs';
import { join, basename } from 'path';
import type { ToolName, ToolState, ToolsStatus } from '../shared/types';
import { IS_WIN, TOOLS_DIR, DATA_DIR, ensureDir } from './paths';
import { JsonStore, isObj, num, str, safeUnlink } from './store';
import { extractZip } from './zip';
import { runProcess, findOnPath, chunks } from './proc';

// --------------------------------------------------------------------------
// Manifest
// --------------------------------------------------------------------------

interface ToolRecord {
  /** Absolute path of the executable. */
  exe: string;
  /** Directory that contains this version (deleted when superseded). */
  dir: string;
  sha256: string;
  version: string;
  installedAt: number;
  checkedAt: number;
}

type Manifest = Partial<Record<ToolName, ToolRecord>>;

function normalizeManifest(raw: unknown): Manifest | null {
  if (!isObj(raw)) return null;
  const out: Manifest = {};
  for (const name of ['ytdlp', 'ffmpeg', 'node'] as ToolName[]) {
    const r = raw[name];
    if (!isObj(r)) continue;
    const exe = str(r['exe']), dir = str(r['dir']), sha256 = str(r['sha256']);
    if (!exe || !dir || !sha256) continue;
    out[name] = {
      exe, dir, sha256,
      version: str(r['version']) ?? '',
      installedAt: num(r['installedAt']) ?? 0,
      checkedAt: num(r['checkedAt']) ?? 0,
    };
  }
  return out;
}

const manifest = new JsonStore<Manifest>(join(TOOLS_DIR, 'tools.json'), () => ({}), normalizeManifest);

// --------------------------------------------------------------------------
// Tool specifications
// --------------------------------------------------------------------------

interface Asset {
  url: string;
  name: string;
  /** Fetch the expected SHA-256 for this asset. */
  expectedSha: () => Promise<string>;
  kind: 'zip' | 'tar.xz';
  /** Members to pull out of a .tar.xz (flattened into the install dir). */
  tarMembers?: string[];
}

interface ToolSpec {
  name: ToolName;
  label: string;
  /** Required for downloads? */
  required: boolean;
  /** How often to look for a newer release. */
  updateEveryMs: number;
  asset(): Asset | null | Promise<Asset | null>;
  /** Map an archive entry to an output path relative to the install dir. */
  pick(entry: string): string | null;
  exeRel: string;
  versionArgs: string[];
  parseVersion(out: string): string;
  systemNames: string[];
}

const ARCH = process.arch;
const HOUR = 3_600_000;
const GH = 'https://github.com';

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return await res.text();
}

/** Parse `sha256  filename` style checksum lists. */
function shaFromSumsList(text: string, file: string): string {
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2]!.trim() === file) return m[1]!.toLowerCase();
  }
  throw new Error(`Checksum for ${file} not found`);
}

const YTDLP: ToolSpec = {
  name: 'ytdlp',
  label: 'yt-dlp (YouTube downloader)',
  required: true,
  updateEveryMs: 6 * HOUR,
  asset() {
    const base = `${GH}/yt-dlp/yt-dlp/releases/latest/download`;
    let name: string | null = null;
    if (IS_WIN) name = ARCH === 'arm64' ? 'yt-dlp_win_arm64.zip' : ARCH === 'ia32' ? 'yt-dlp_win_x86.zip' : 'yt-dlp_win.zip';
    else if (process.platform === 'linux') name = ARCH === 'arm64' ? 'yt-dlp_linux_aarch64.zip' : 'yt-dlp_linux.zip';
    else if (process.platform === 'darwin') name = 'yt-dlp_macos.zip';
    if (!name) return null;
    const n = name;
    return {
      url: `${base}/${n}`, name: n, kind: 'zip',
      expectedSha: async () => shaFromSumsList(await fetchText(`${base}/SHA2-256SUMS`), n),
    };
  },
  pick: e => e,
  get exeRel() {
    if (IS_WIN) return 'yt-dlp.exe';
    if (process.platform === 'darwin') return 'yt-dlp_macos';
    return ARCH === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
  },
  versionArgs: ['--version'],
  parseVersion: out => out.trim().split(/\s+/)[0] ?? '',
  systemNames: IS_WIN ? ['yt-dlp.exe'] : ['yt-dlp'],
};

const FFMPEG: ToolSpec = {
  name: 'ffmpeg',
  label: 'ffmpeg (MP3 converter)',
  required: true,
  // Nightly builds change daily; there is no need to chase them.
  updateEveryMs: 30 * 24 * HOUR,
  asset() {
    const base = `${GH}/yt-dlp/FFmpeg-Builds/releases/latest/download`;
    let name: string | null = null;
    let kind: Asset['kind'] = 'zip';
    if (IS_WIN) name = ARCH === 'arm64' ? 'ffmpeg-master-latest-winarm64-gpl-shared.zip' : ARCH === 'ia32' ? 'ffmpeg-master-latest-win32-gpl-shared.zip' : 'ffmpeg-master-latest-win64-gpl-shared.zip';
    else if (process.platform === 'linux') { name = ARCH === 'arm64' ? 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz' : 'ffmpeg-master-latest-linux64-gpl.tar.xz'; kind = 'tar.xz'; }
    if (!name) return null;
    const n = name;
    return {
      url: `${base}/${n}`, name: n, kind,
      tarMembers: ['*/bin/ffmpeg', '*/bin/ffprobe'],
      expectedSha: async () => shaFromSumsList(await fetchText(`${base}/checksums.sha256`), n),
    };
  },
  // Keep only ffmpeg + ffprobe (+ their DLLs); skip ffplay, docs, headers.
  pick(e) {
    const m = e.match(/\/bin\/([^/]+)$/);
    if (!m) return null;
    const f = m[1]!;
    if (/^ff(mpeg|probe)(\.exe)?$/i.test(f) || /\.dll$/i.test(f)) return f;
    return null;
  },
  exeRel: IS_WIN ? 'ffmpeg.exe' : 'ffmpeg',
  versionArgs: ['-hide_banner', '-version'],
  parseVersion: out => (out.match(/ffmpeg version (\S+)/)?.[1] ?? '').replace(/^N-/, '').slice(0, 24),
  systemNames: IS_WIN ? ['ffmpeg.exe'] : ['ffmpeg'],
};

/**
 * Node.js LTS — the JavaScript runtime yt-dlp uses to solve YouTube's
 * challenges. Chosen over the alternatives yt-dlp supports because it has no
 * upper version limit, is not deprecated, sandboxes the scripts yt-dlp runs,
 * and is fast (V8) even on slow CPUs. We always follow the newest LTS line.
 */
const NODE: ToolSpec = {
  name: 'node',
  label: 'Node.js (needed by yt-dlp for YouTube)',
  required: true,
  updateEveryMs: 7 * 24 * HOUR,
  async asset() {
    let plat: string | null = null;
    let kind: Asset['kind'] = 'zip';
    if (IS_WIN) plat = ARCH === 'arm64' ? 'win-arm64' : ARCH === 'ia32' ? 'win-x86' : 'win-x64';
    else if (process.platform === 'linux') { plat = ARCH === 'arm64' ? 'linux-arm64' : 'linux-x64'; kind = 'tar.xz'; }
    else if (process.platform === 'darwin') { plat = ARCH === 'arm64' ? 'darwin-arm64' : 'darwin-x64'; kind = 'tar.xz'; }
    if (!plat) return null;
    const index = JSON.parse(await fetchText('https://nodejs.org/dist/index.json')) as { version: string; lts: string | false; files: string[] }[];
    const fileKey = kind === 'zip' ? `${plat}-zip` : plat;
    const rel = index.find(r => r.lts && r.files.includes(fileKey));
    if (!rel) throw new Error('No Node.js LTS release found');
    const n = `node-${rel.version}-${plat}.${kind}`;
    const base = `https://nodejs.org/dist/${rel.version}`;
    return {
      url: `${base}/${n}`, name: n, kind,
      tarMembers: ['*/bin/node'],
      expectedSha: async () => shaFromSumsList(await fetchText(`${base}/SHASUMS256.txt`), n),
    };
  },
  // Only node.exe itself — skip npm, corepack, headers, docs.
  pick: e => (/^[^/]+\/node\.exe$/i.test(e) ? 'node.exe' : null),
  exeRel: IS_WIN ? 'node.exe' : 'node',
  versionArgs: ['--version'],
  parseVersion: out => out.trim().replace(/^v/, ''),
  // A system Node may be older than yt-dlp's minimum (22); always use ours.
  systemNames: [],
};

const SPECS: Record<ToolName, ToolSpec> = { ytdlp: YTDLP, ffmpeg: FFMPEG, node: NODE };
const ORDER: ToolName[] = ['ytdlp', 'ffmpeg', 'node'];

// --------------------------------------------------------------------------
// Runtime state
// --------------------------------------------------------------------------

const state: Record<ToolName, ToolState> = {
  ytdlp:  { name: 'ytdlp',  label: YTDLP.label,  status: 'missing' },
  ffmpeg: { name: 'ffmpeg', label: FFMPEG.label, status: 'missing' },
  node:   { name: 'node',   label: NODE.label,   status: 'missing' },
};
const systemPaths: Partial<Record<ToolName, string>> = {};
/** Install dirs currently used by a running process — never delete these. */
const dirsInUse = new Map<string, number>();

let listener: (s: ToolsStatus) => void = () => {};
export function onToolsStatus(fn: (s: ToolsStatus) => void): void { listener = fn; }

export function getToolsStatus(): ToolsStatus {
  const tools = ORDER.map(n => ({ ...state[n] }));
  const ok = (n: ToolName) => state[n].status === 'ready';
  return { tools, ready: ORDER.every(n => !SPECS[n].required || ok(n)), canSearch: ok('ytdlp') };
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
function notify(): void {
  // Coalesce progress spam to ≤ 5 updates/s.
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => { notifyTimer = null; listener(getToolsStatus()); }, 200);
}

function setState(name: ToolName, patch: Partial<ToolState>): void {
  Object.assign(state[name], patch);
  notify();
}

/** Initialise state from the manifest / PATH without spawning anything. */
function hydrate(): void {
  const m = manifest.get();
  for (const name of ORDER) {
    const rec = m[name];
    if (rec && existsSync(rec.exe)) {
      setState(name, { status: 'ready', version: rec.version, checkedAt: rec.checkedAt, source: 'managed' });
      continue;
    }
    const sys = findOnPath(SPECS[name].systemNames);
    if (sys) {
      systemPaths[name] = sys;
      setState(name, { status: 'ready', version: undefined, source: 'system' });
    }
  }
}
hydrate();

// --------------------------------------------------------------------------
// Public: paths for running tools
// --------------------------------------------------------------------------

export interface ToolPaths { ytdlp: string; ffmpegDir?: string; node?: string; release: () => void }

/**
 * Resolve executables and pin their install dirs while in use.
 * Call `release()` when the process exits.
 */
export function acquireTools(): ToolPaths | null {
  const m = manifest.get();
  const path = (n: ToolName) => (m[n] && existsSync(m[n]!.exe) ? m[n]!.exe : systemPaths[n]);
  const ytdlp = path('ytdlp');
  if (!ytdlp) return null;
  const ffmpeg = path('ffmpeg');
  const node = path('node');

  const pinned = [m.ytdlp?.dir, m.ffmpeg?.dir, m.node?.dir].filter((d): d is string => !!d);
  for (const d of pinned) dirsInUse.set(d, (dirsInUse.get(d) ?? 0) + 1);
  let released = false;
  return {
    ytdlp,
    ffmpegDir: ffmpeg ? join(ffmpeg, '..') : undefined,
    node,
    release() {
      if (released) return;
      released = true;
      for (const d of pinned) {
        const c = (dirsInUse.get(d) ?? 1) - 1;
        if (c <= 0) dirsInUse.delete(d); else dirsInUse.set(d, c);
      }
    },
  };
}

// --------------------------------------------------------------------------
// Install / update
// --------------------------------------------------------------------------

async function download(url: string, dest: string, onProgress: (pct: number) => void): Promise<string> {
  const ctrl = new AbortController();
  let idle: ReturnType<typeof setTimeout> = setTimeout(() => ctrl.abort(), 60_000);
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 60_000); };

  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    const hasher = new Bun.CryptoHasher('sha256');
    const sink = Bun.file(dest).writer();
    let got = 0;
    let lastPct = -1;
    try {
      for await (const chunk of chunks(res.body)) {
        bump();
        hasher.update(chunk);
        sink.write(chunk);
        got += chunk.byteLength;
        if (total) {
          const pct = Math.floor((got / total) * 100);
          if (pct !== lastPct) { lastPct = pct; onProgress(pct); }
        }
        // Bound the writer's memory buffer on slow disks.
        if (got % (8 * 1024 * 1024) < chunk.byteLength) await sink.flush();
      }
    } finally {
      await sink.end();
    }
    if (total && got !== total) throw new Error('Download was interrupted');
    return hasher.digest('hex');
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error('Download stalled — check your internet connection');
    throw e;
  } finally {
    clearTimeout(idle);
  }
}

async function smokeTest(spec: ToolSpec, exe: string): Promise<string> {
  const res = await runProcess([exe, ...spec.versionArgs], { timeoutMs: 120_000 });
  if (res.code !== 0) throw new Error(`${spec.name} failed its self-test (exit ${res.code})`);
  const v = spec.parseVersion(res.stdout || res.stderrTail);
  if (!v) throw new Error(`${spec.name} self-test returned no version`);
  return v;
}

const inflight = new Map<ToolName, Promise<boolean>>();

/**
 * Make sure `name` is installed and (unless `onlyIfMissing`) up to date.
 * Returns true if a new version was installed.
 */
export function ensureTool(name: ToolName, opts: { force?: boolean; onlyIfMissing?: boolean } = {}): Promise<boolean> {
  const running = inflight.get(name);
  if (running) return running;
  const p = doEnsure(name, opts).finally(() => inflight.delete(name));
  inflight.set(name, p);
  return p;
}

async function doEnsure(name: ToolName, opts: { force?: boolean; onlyIfMissing?: boolean }): Promise<boolean> {
  const spec = SPECS[name];
  const rec = manifest.get()[name];
  const haveManaged = !!rec && existsSync(rec.exe);
  const haveAny = haveManaged || !!systemPaths[name];

  if (opts.onlyIfMissing && haveAny) return false;
  // A system ffmpeg/node is fine as-is; only yt-dlp must always be ours,
  // because it has to track YouTube changes closely.
  if (!haveManaged && systemPaths[name] && name !== 'ytdlp') return false;
  if (haveManaged && !opts.force && Date.now() - rec!.checkedAt < spec.updateEveryMs) return false;

  const working = haveAny;
  setState(name, working ? { updating: true, error: undefined } : { status: 'installing', progress: 0, error: undefined });

  try {
    const asset = await spec.asset();
    if (!asset) {
      setState(name, working ? { updating: false } : { status: 'error', progress: undefined, error: 'Not available for this platform — please install it manually.' });
      return false;
    }
    const expected = await asset.expectedSha();

    if (haveManaged && rec!.sha256 === expected) {
      manifest.update(m => { m[name]!.checkedAt = Date.now(); }, { immediate: true });
      // Upgrade old records that never captured a version.
      setState(name, { status: 'ready', updating: false, checkedAt: Date.now(), source: 'managed', version: rec!.version || state[name].version });
      return false;
    }

    const dlDir = ensureDir(join(TOOLS_DIR, '.download'));
    const archive = join(dlDir, asset.name + '.part');
    safeUnlink(archive);
    const actual = await download(asset.url, archive, pct => {
      if (!working) setState(name, { progress: Math.min(90, Math.round(pct * 0.9)) });
    });
    if (actual !== expected) {
      safeUnlink(archive);
      throw new Error('Downloaded file failed checksum verification');
    }

    const dir = join(TOOLS_DIR, name, expected.slice(0, 12));
    const staging = dir + '.unpacking';
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });

    if (asset.kind === 'zip') {
      await extractZip(archive, staging, spec.pick);
    } else {
      // Linux/macOS builds ship as .tar.xz; tar + xz are standard there.
      const res = await runProcess(['tar', '-xJf', archive, '-C', staging, '--strip-components=2', '--wildcards', ...(asset.tarMembers ?? [])]);
      if (res.code !== 0) throw new Error(`Could not unpack ${name}: ` + res.stderrTail.slice(-200));
    }
    safeUnlink(archive);

    const stagedExe = join(staging, spec.exeRel);
    if (!existsSync(stagedExe)) throw new Error(`${spec.exeRel} missing from the downloaded archive`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);

    const exe = join(dir, spec.exeRel);
    const version = await smokeTest(spec, exe).catch(e => { rmSync(dir, { recursive: true, force: true }); throw e; });

    const now = Date.now();
    manifest.update(m => { m[name] = { exe, dir, sha256: expected, version, installedAt: now, checkedAt: now }; }, { immediate: true });
    setState(name, { status: 'ready', version, progress: undefined, updating: false, checkedAt: now, source: 'managed', error: undefined });
    console.log(`[tools] ${name} ${version} installed → ${dir}`);
    cleanupOldVersions(name);
    // v0.0.x kept a single-file yt-dlp in <data>/bin — no longer used.
    if (name === 'ytdlp') { try { rmSync(join(DATA_DIR, 'bin'), { recursive: true, force: true }); } catch { /* ignore */ } }
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[tools] ${name}: ${msg}`);
    // A failed *update* of a working tool is not user-facing breakage.
    setState(name, working
      ? { updating: false, error: undefined }
      : { status: 'error', progress: undefined, error: friendlyNetError(msg) });
    return false;
  }
}

function friendlyNetError(msg: string): string {
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|stalled|Unable to connect|network/i.test(msg)) {
    return 'No internet connection — will retry automatically.';
  }
  return msg;
}

function cleanupOldVersions(name: ToolName): void {
  const current = manifest.get()[name]?.dir;
  const parent = join(TOOLS_DIR, name);
  let entries: string[] = [];
  try { entries = readdirSync(parent); } catch { return; }
  for (const e of entries) {
    const d = join(parent, e);
    if (d === current || dirsInUse.has(d)) continue;
    // Fails harmlessly on Windows if something still runs from it; retried next launch.
    try { rmSync(d, { recursive: true, force: true }); } catch { /* later */ }
  }
}

// --------------------------------------------------------------------------
// Scheduling
// --------------------------------------------------------------------------

let retryDelay = 60_000;
let maintenanceTimer: ReturnType<typeof setTimeout> | null = null;

/** Install anything missing, then check for updates. Never throws. */
export async function runToolMaintenance(opts: { force?: boolean } = {}): Promise<void> {
  if (maintenanceTimer) { clearTimeout(maintenanceTimer); maintenanceTimer = null; }
  // Install sequentially, most important first — keeps bandwidth/CPU focused.
  for (const name of ORDER) await ensureTool(name, { force: opts.force });

  const anyError = ORDER.some(n => state[n].status === 'error');
  const delay = anyError ? retryDelay : 3 * HOUR;
  retryDelay = anyError ? Math.min(retryDelay * 2, HOUR) : 60_000;
  maintenanceTimer = setTimeout(() => void runToolMaintenance(), delay);
}

let lastForcedYtdlpCheck = 0;

/**
 * Called when a yt-dlp run failed. If the error looks like "YouTube changed
 * and yt-dlp needs an update", update right away. Returns true if a newer
 * yt-dlp was installed (caller should retry once).
 */
export async function healAfterFailure(stderr: string): Promise<boolean> {
  if (!looksLikeStaleYtdlp(stderr)) return false;
  if (Date.now() - lastForcedYtdlpCheck < 10 * 60_000) return false;
  lastForcedYtdlpCheck = Date.now();
  return await ensureTool('ytdlp', { force: true });
}

export function looksLikeStaleYtdlp(stderr: string): boolean {
  return /unable to extract|nsig|signature|player response|Sign in to confirm|HTTP Error 403|Requested format is not available|Precondition check failed|n challenge|PO Token|please report this issue|update to the latest version|yt-dlp -U/i
    .test(stderr);
}

/** Directory name helper for diagnostics. */
export function toolsSummary(): string {
  return ORDER.map(n => `${n}=${state[n].version ?? state[n].status}${state[n].source === 'system' ? '(system)' : ''}`).join(' ') +
    (manifest.get().ytdlp ? ` [${basename(manifest.get().ytdlp!.dir)}]` : '');
}
