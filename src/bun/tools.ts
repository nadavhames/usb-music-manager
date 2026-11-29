/**
 * Managed external tools: yt-dlp, ffmpeg, Node.js.
 *
 * The user never installs, updates or even thinks about these.
 *
 * ── Update policy ───────────────────────────────────────────────────────
 *  yt-dlp (YouTube changes constantly, so we are diligent):
 *    - checked on EVERY launch (in the background, after the window is up —
 *      startup is never blocked), then hourly while the app runs, and right
 *      before a batch of downloads starts if the last check is > 1 h old;
 *    - when a download fails with an error that means "YouTube changed",
 *      we update immediately and retry the download;
 *    - if the newest stable release is the one that's broken, we switch to
 *      yt-dlp's nightly channel (where fixes land first) ONLY until the next
 *      stable release is published, then switch back to stable.
 *  ffmpeg: every 30 days (it rarely matters).   Node.js: every 7 days (LTS).
 *
 * ── Install safety ──────────────────────────────────────────────────────
 *  - Every download is verified against the publisher's SHA-256 list and
 *    smoke-tested (`--version`) before use.
 *  - Each version lives in its own directory; the manifest is switched
 *    atomically. An interrupted update can never break a working install,
 *    and a running yt-dlp (locked by Windows) is never overwritten.
 *  - tools.json is a crash-safe JsonStore; if it is lost we just reinstall.
 *
 * ── Why these builds ────────────────────────────────────────────────────
 *  - yt-dlp_win.zip ("onedir"): the single-file yt-dlp.exe unpacks ~25 MB of
 *    Python into %TEMP% on every launch; the unpacked build starts several
 *    times faster and writes nothing — a big deal on slow PCs.
 *  - Node.js: yt-dlp needs a JavaScript runtime for YouTube. Deno is out by
 *    request; Bun support in yt-dlp is deprecated and capped at 1.3.14;
 *    Node has no upper version limit, sandboxes the scripts, and is fast.
 */

import { existsSync, readdirSync, rmSync, mkdirSync } from 'fs';
import { join } from 'path';
import type { ToolName, ToolState, ToolsStatus } from '../shared/types';
import { IS_WIN, TOOLS_DIR, DATA_DIR, ensureDir } from './paths';
import { JsonStore, isObj, num, str, safeUnlink, renameRetry } from './store';
import { extractZip } from './zip';
import { runProcess, findOnPath, chunks } from './proc';
import { recordIncident } from './incidents';
import { AppError } from './errors';
import { Backoff } from './retry';

type Channel = 'stable' | 'nightly';
const HOUR = 3_600_000;
const ARCH = process.arch;
const GH = 'https://github.com';

// --------------------------------------------------------------------------
// Manifest (tools.json)
// --------------------------------------------------------------------------

interface ToolRecord {
  exe: string;       // absolute path of the executable
  dir: string;       // directory holding this version (deleted when superseded)
  sha256: string;    // of the downloaded archive
  version: string;
  installedAt: number;
  checkedAt: number; // last successful update check
}

interface Manifest {
  tools: Partial<Record<ToolName, ToolRecord>>;
  ytdlp: {
    channel: Channel;
    /** Archive SHA of the stable release that was broken when we went nightly. */
    brokenStableSha?: string;
  };
}

const TOOL_NAMES: ToolName[] = ['ytdlp', 'ffmpeg', 'node'];

function normalizeManifest(raw: unknown): Manifest | null {
  if (!isObj(raw)) return null;
  const toolsRaw = isObj(raw['tools']) ? raw['tools'] : raw; // tolerate the pre-release flat layout
  const tools: Manifest['tools'] = {};
  for (const name of TOOL_NAMES) {
    const r = toolsRaw[name];
    if (!isObj(r)) continue;
    const exe = str(r['exe']), dir = str(r['dir']), sha256 = str(r['sha256']);
    if (!exe || !dir || !sha256) continue;
    tools[name] = {
      exe, dir, sha256,
      version: str(r['version']) ?? '',
      installedAt: num(r['installedAt']) ?? 0,
      checkedAt: num(r['checkedAt']) ?? 0,
    };
  }
  const y = isObj(raw['ytdlp']) ? raw['ytdlp'] : {};
  return {
    tools,
    ytdlp: { channel: y['channel'] === 'nightly' ? 'nightly' : 'stable', brokenStableSha: str(y['brokenStableSha']) },
  };
}

const manifest = new JsonStore<Manifest>(join(TOOLS_DIR, 'tools.json'),
  () => ({ tools: {}, ytdlp: { channel: 'stable' } }), normalizeManifest);

// --------------------------------------------------------------------------
// Specs
// --------------------------------------------------------------------------

interface Asset {
  url: string;
  name: string;
  sha256: string;
  kind: 'zip' | 'tar.xz';
  /** Members to extract from a .tar.xz (flattened). */
  tarMembers?: string[];
}

interface ToolSpec {
  name: ToolName;
  label: string;
  /** Needed before any download can start. */
  required: boolean;
  updateEveryMs: number;
  /** Resolve the newest release for this platform (null = unsupported platform). */
  latest(timeoutMs: number): Promise<Asset | null>;
  /** Map an archive entry to an output path relative to the install dir (null = skip). */
  pick(entry: string): string | null;
  exeRel: string;
  versionArgs: string[];
  parseVersion(out: string): string;
  /** Executable names accepted from PATH (empty = always use ours). */
  systemNames: string[];
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return await res.text();
}

/** Parse `sha256  filename` checksum lists. */
export function shaFromSumsList(text: string, file: string): string {
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2]!.trim() === file) return m[1]!.toLowerCase();
  }
  throw new Error(`Checksum for ${file} not found`);
}

function ytdlpAssetName(): string | null {
  if (IS_WIN) return ARCH === 'arm64' ? 'yt-dlp_win_arm64.zip' : ARCH === 'ia32' ? 'yt-dlp_win_x86.zip' : 'yt-dlp_win.zip';
  if (process.platform === 'linux') return ARCH === 'arm64' ? 'yt-dlp_linux_aarch64.zip' : 'yt-dlp_linux.zip';
  if (process.platform === 'darwin') return 'yt-dlp_macos.zip';
  return null;
}

async function ytdlpAsset(channel: Channel, timeoutMs: number): Promise<Asset | null> {
  const name = ytdlpAssetName();
  if (!name) return null;
  const repo = channel === 'nightly' ? 'yt-dlp/yt-dlp-nightly-builds' : 'yt-dlp/yt-dlp';
  const base = `${GH}/${repo}/releases/latest/download`;
  const sha256 = shaFromSumsList(await fetchText(`${base}/SHA2-256SUMS`, timeoutMs), name);
  return { url: `${base}/${name}`, name, sha256, kind: 'zip' };
}

const YTDLP: ToolSpec = {
  name: 'ytdlp',
  label: 'yt-dlp (YouTube downloader)',
  required: true,
  updateEveryMs: HOUR,
  latest: t => ytdlpAsset(manifest.get().ytdlp.channel, t),
  pick: e => e,
  exeRel: IS_WIN ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos' : ARCH === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux',
  versionArgs: ['--version'],
  parseVersion: out => out.trim().split(/\s+/)[0] ?? '',
  systemNames: IS_WIN ? ['yt-dlp.exe'] : ['yt-dlp'],
};

const FFMPEG: ToolSpec = {
  name: 'ffmpeg',
  label: 'ffmpeg (MP3 converter)',
  required: true,
  updateEveryMs: 30 * 24 * HOUR,
  async latest(t) {
    let name: string | null = null;
    let kind: Asset['kind'] = 'zip';
    if (IS_WIN) name = ARCH === 'arm64' ? 'ffmpeg-master-latest-winarm64-gpl-shared.zip' : ARCH === 'ia32' ? 'ffmpeg-master-latest-win32-gpl-shared.zip' : 'ffmpeg-master-latest-win64-gpl-shared.zip';
    else if (process.platform === 'linux') { name = ARCH === 'arm64' ? 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz' : 'ffmpeg-master-latest-linux64-gpl.tar.xz'; kind = 'tar.xz'; }
    if (!name) return null;
    const base = `${GH}/yt-dlp/FFmpeg-Builds/releases/latest/download`;
    const sha256 = shaFromSumsList(await fetchText(`${base}/checksums.sha256`, t), name);
    return { url: `${base}/${name}`, name, sha256, kind, tarMembers: ['*/bin/ffmpeg', '*/bin/ffprobe'] };
  },
  // Only ffmpeg + ffprobe and their DLLs; skip ffplay, docs, headers.
  pick(e) {
    const f = e.match(/\/bin\/([^/]+)$/)?.[1];
    return f && (/^ff(mpeg|probe)(\.exe)?$/i.test(f) || /\.dll$/i.test(f)) ? f : null;
  },
  exeRel: IS_WIN ? 'ffmpeg.exe' : 'ffmpeg',
  versionArgs: ['-hide_banner', '-version'],
  parseVersion: out => (out.match(/ffmpeg version (\S+)/)?.[1] ?? '').replace(/^N-/, '').slice(0, 24),
  systemNames: IS_WIN ? ['ffmpeg.exe'] : ['ffmpeg'],
};

const NODE: ToolSpec = {
  name: 'node',
  label: 'Node.js (needed by yt-dlp for YouTube)',
  required: true,
  updateEveryMs: 7 * 24 * HOUR,
  async latest(t) {
    let plat: string | null = null;
    let kind: Asset['kind'] = 'zip';
    if (IS_WIN) plat = ARCH === 'arm64' ? 'win-arm64' : ARCH === 'ia32' ? 'win-x86' : 'win-x64';
    else if (process.platform === 'linux') { plat = ARCH === 'arm64' ? 'linux-arm64' : 'linux-x64'; kind = 'tar.xz'; }
    else if (process.platform === 'darwin') { plat = ARCH === 'arm64' ? 'darwin-arm64' : 'darwin-x64'; kind = 'tar.xz'; }
    if (!plat) return null;
    const p = plat;
    const index = JSON.parse(await fetchText('https://nodejs.org/dist/index.json', t)) as { version: string; lts: string | false; files: string[] }[];
    const rel = index.find(r => r.lts && r.files.includes(kind === 'zip' ? `${p}-zip` : p));
    if (!rel) throw new Error('No Node.js LTS release found');
    const name = `node-${rel.version}-${p}.${kind}`;
    const base = `https://nodejs.org/dist/${rel.version}`;
    const sha256 = shaFromSumsList(await fetchText(`${base}/SHASUMS256.txt`, t), name);
    return { url: `${base}/${name}`, name, sha256, kind, tarMembers: ['*/bin/node'] };
  },
  pick: e => (/^[^/]+\/node\.exe$/i.test(e) ? 'node.exe' : null), // just node.exe — no npm/corepack
  exeRel: IS_WIN ? 'node.exe' : 'node',
  versionArgs: ['--version'],
  parseVersion: out => out.trim().replace(/^v/, ''),
  systemNames: [], // a system Node may be older than yt-dlp's minimum (22)
};

const SPECS: Record<ToolName, ToolSpec> = { ytdlp: YTDLP, ffmpeg: FFMPEG, node: NODE };

// --------------------------------------------------------------------------
// Runtime state — one explicit status per tool
// --------------------------------------------------------------------------

const ALLOWED: Record<ToolState['status'], ToolState['status'][]> = {
  missing:    ['installing', 'ready'],
  installing: ['ready', 'error'],
  error:      ['installing', 'ready'],
  // installing/error: the executable vanished (e.g. removed by antivirus)
  ready:      ['updating', 'installing', 'error'],
  updating:   ['ready'],
};

const state: Record<ToolName, ToolState> = {
  ytdlp:  { name: 'ytdlp',  label: YTDLP.label,  status: 'missing' },
  ffmpeg: { name: 'ffmpeg', label: FFMPEG.label, status: 'missing' },
  node:   { name: 'node',   label: NODE.label,   status: 'missing' },
};
const systemPaths: Partial<Record<ToolName, string>> = {};
/** Install dirs used by a running process — never deleted while in use. */
const dirsInUse = new Map<string, number>();

let listener: (s: ToolsStatus) => void = () => {};
export function onToolsStatus(fn: (s: ToolsStatus) => void): void { listener = fn; }

const usable = (n: ToolName) => state[n].status === 'ready' || state[n].status === 'updating';

export function getToolsStatus(): ToolsStatus {
  return {
    tools: TOOL_NAMES.map(n => ({ ...state[n], channel: n === 'ytdlp' ? manifest.get().ytdlp.channel : undefined })),
    ready: TOOL_NAMES.every(n => !SPECS[n].required || usable(n)),
    canSearch: usable('ytdlp'),
  };
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null;
function notify(): void {
  if (notifyTimer) return; // ≤ 5 updates/s during downloads
  notifyTimer = setTimeout(() => { notifyTimer = null; listener(getToolsStatus()); }, 200);
}

function setStatus(name: ToolName, status: ToolState['status'], patch: Partial<ToolState> = {}): void {
  const cur = state[name].status;
  if (cur !== status && !ALLOWED[cur].includes(status)) console.error(`[tools] ${name}: illegal ${cur} → ${status}`);
  Object.assign(state[name], { progress: undefined, error: undefined, offline: undefined }, patch, { status });
  notify();
}
function setProgress(name: ToolName, progress: number): void {
  if (state[name].progress === progress) return;
  state[name].progress = progress;
  notify();
}

/** Initialise from the manifest / PATH without spawning anything (fast startup). */
(function hydrate(): void {
  const m = manifest.get();
  for (const name of TOOL_NAMES) {
    const rec = m.tools[name];
    if (rec && existsSync(rec.exe)) {
      setStatus(name, 'ready', { version: rec.version, checkedAt: rec.checkedAt, source: 'managed' });
      continue;
    }
    const sys = SPECS[name].systemNames.length ? findOnPath(SPECS[name].systemNames) : null;
    if (sys) { systemPaths[name] = sys; setStatus(name, 'ready', { source: 'system' }); }
  }
})();

// --------------------------------------------------------------------------
// Using tools
// --------------------------------------------------------------------------

export interface ToolPaths { ytdlp: string; ffmpegDir?: string; node?: string; release: () => void }

/** Resolve executables and pin their install dirs while a process runs. */
export function acquireTools(): ToolPaths | null {
  const m = manifest.get();
  const path = (n: ToolName) => (m.tools[n] && existsSync(m.tools[n]!.exe) ? m.tools[n]!.exe : systemPaths[n]);
  const ytdlp = path('ytdlp');
  if (!ytdlp) return null;
  const ffmpeg = path('ffmpeg');
  const pinned = TOOL_NAMES.map(n => m.tools[n]?.dir).filter((d): d is string => !!d);
  for (const d of pinned) dirsInUse.set(d, (dirsInUse.get(d) ?? 0) + 1);
  let released = false;
  return {
    ytdlp,
    ffmpegDir: ffmpeg ? join(ffmpeg, '..') : undefined,
    node: path('node'),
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

export type EnsureResult = 'installed' | 'up-to-date' | 'skipped' | 'failed';

async function download(url: string, dest: string, onProgress: (pct: number) => void): Promise<string> {
  const ctrl = new AbortController();
  let idle = setTimeout(() => ctrl.abort(), 60_000);
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 60_000); };
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    const hasher = new Bun.CryptoHasher('sha256');
    const sink = Bun.file(dest).writer();
    let got = 0;
    try {
      for await (const chunk of chunks(res.body)) {
        bump();
        hasher.update(chunk);
        sink.write(chunk);
        got += chunk.byteLength;
        if (total) onProgress(Math.floor((got / total) * 100));
        if (got % (8 * 1024 * 1024) < chunk.byteLength) await sink.flush(); // bound buffer on slow disks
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

/** Does the installed tool still start? (Antivirus can remove a DLL and leave the .exe.) */
async function selfTest(spec: ToolSpec, exe: string): Promise<boolean> {
  if (!existsSync(exe)) return false;
  try {
    const res = await runProcess([exe, ...spec.versionArgs], { timeoutMs: 60_000 });
    return res.code === 0 && !!spec.parseVersion(res.stdout || res.stderrTail);
  } catch { return false; }
}

/** `repair`: reinstall the same version into a fresh folder (the current one may be in use). */
async function install(spec: ToolSpec, asset: Asset, onProgress: (pct: number) => void, repair = false): Promise<ToolRecord> {
  const archive = join(ensureDir(join(TOOLS_DIR, '.download')), `${asset.name}.part`);
  safeUnlink(archive);
  try {
    const actual = await download(asset.url, archive, pct => onProgress(Math.round(pct * 0.9)));
    if (actual !== asset.sha256) throw new Error('Downloaded file failed checksum verification');

    const dir = join(TOOLS_DIR, spec.name, asset.sha256.slice(0, 12) + (repair ? `-${Date.now().toString(36)}` : ''));
    const staging = `${dir}.unpacking`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      if (asset.kind === 'zip') {
        await extractZip(archive, staging, spec.pick);
      } else {
        const res = await runProcess(['tar', '-xJf', archive, '-C', staging, '--strip-components=2', '--wildcards', ...(asset.tarMembers ?? [])]);
        if (res.code !== 0) throw new Error(`Could not unpack ${spec.name}: ${res.stderrTail.slice(-200)}`);
      }
      if (!existsSync(join(staging, spec.exeRel))) throw new Error(`${spec.exeRel} missing from the downloaded archive`);

      // Smoke-test BEFORE switching over.
      const res = await runProcess([join(staging, spec.exeRel), ...spec.versionArgs], { timeoutMs: 120_000 });
      const version = res.code === 0 ? spec.parseVersion(res.stdout || res.stderrTail) : '';
      if (!version) throw new Error(`${spec.name} failed its self-test`);

      rmSync(dir, { recursive: true, force: true });
      renameRetry(staging, dir); // the exe just ran for the self-test; antivirus may still hold it
      onProgress(100);
      const now = Date.now();
      return { exe: join(dir, spec.exeRel), dir, sha256: asset.sha256, version, installedAt: now, checkedAt: now };
    } catch (e) {
      // A half-unpacked or failing build must not linger (it can be ~100 MB).
      try { rmSync(staging, { recursive: true, force: true }); } catch { /* removed with old versions later */ }
      throw e;
    }
  } finally {
    safeUnlink(archive);
  }
}

function cleanupOldVersions(name: ToolName): void {
  const current = manifest.get().tools[name]?.dir;
  const parent = join(TOOLS_DIR, name);
  let entries: string[] = [];
  try { entries = readdirSync(parent); } catch { return; }
  for (const e of entries) {
    const d = join(parent, e);
    if (d === current || dirsInUse.has(d)) continue;
    // Fails harmlessly on Windows if something still runs from it; retried next time.
    try { rmSync(d, { recursive: true, force: true }); } catch { /* later */ }
  }
  if (name === 'ytdlp') { try { rmSync(join(DATA_DIR, 'bin'), { recursive: true, force: true }); } catch { /* v0.0.x leftover */ } }
}

const inflight = new Map<ToolName, Promise<EnsureResult>>();
const vanished: Partial<Record<ToolName, number>> = {};

/**
 * Make sure `name` is installed and — when its check interval has passed or
 * `force` is set — up to date. Never throws. Concurrent calls share one run.
 */
export function ensureTool(name: ToolName, opts: EnsureOptions = {}): Promise<EnsureResult> {
  const running = inflight.get(name);
  if (running) return running;
  const p = doEnsure(name, opts).finally(() => inflight.delete(name));
  inflight.set(name, p);
  return p;
}

export interface EnsureOptions {
  /** Check for a newer version now, even if it was checked recently. */
  force?: boolean;
  onlyIfMissing?: boolean;
  /**
   * Make sure the installed copy still starts (a quick local `--version`).
   * One that doesn't (damaged or half-deleted files, an old or broken
   * install record) is reinstalled like a missing one. Used at every launch.
   */
  verify?: boolean;
  timeoutMs?: number;
}

async function doEnsure(name: ToolName, opts: EnsureOptions): Promise<EnsureResult> {
  const spec = SPECS[name];
  const rec = manifest.get().tools[name];
  const recorded = !!rec && existsSync(rec.exe);
  // Recorded but no longer starting: treat as missing (and reinstall into a fresh folder).
  const verifiedBroken = recorded && opts.verify === true && !(await selfTest(SPECS[name], rec!.exe));
  if (verifiedBroken) {
    console.warn(`[tools] ${name} is installed but doesn't start — reinstalling`);
    // Forget the broken copy so nothing runs it meanwhile (a system copy, if any, is used instead).
    manifest.update(m => { delete m.tools[name]; }, { immediate: true });
  }
  const haveManaged = recorded && !verifiedBroken;
  const haveSystem = !!systemPaths[name];
  const working = haveManaged || haveSystem;
  const timeoutMs = opts.timeoutMs ?? 20_000;

  if (opts.onlyIfMissing && working) return 'skipped';

  // Antivirus products sometimes quarantine yt-dlp (a packed Python app).
  // Reinstalling it over and over helps nobody — after a few disappearances
  // say what's happening and wait for the user ("Check for updates now").
  if (rec && !haveManaged) {
    vanished[name] = (vanished[name] ?? 0) + 1;
    if (vanished[name]! > 3 && !opts.force) {
      const error = 'Something on this PC, usually antivirus, keeps deleting part of the downloader. ' +
        `Allow the folder ${TOOLS_DIR} in your antivirus. The app then tries again.`;
      setStatus(name, 'error', { error, incident: recordIncident('T', new AppError('tools-not-ready', error, undefined, 'tool-vanished'), { tool: name }) });
      return 'failed';
    }
  }
  // A system ffmpeg is fine as-is; yt-dlp must always be ours (it must track YouTube).
  if (!haveManaged && haveSystem && name !== 'ytdlp') return 'skipped';
  if (haveManaged && !opts.force && Date.now() - rec!.checkedAt < spec.updateEveryMs) return 'skipped';

  const before = { version: state[name].version, checkedAt: state[name].checkedAt, source: state[name].source };
  if (working) setStatus(name, 'updating', before);
  else setStatus(name, 'installing', { progress: 0 });
  try {
    if (name === 'ytdlp') await maybeLeaveNightly(timeoutMs);
    const asset = await spec.latest(timeoutMs);
    if (!asset) throw new Error('Not available for this computer. Install it yourself and restart the app.');

    // Same version as installed. A forced check (repair, "Check now") also
    // makes sure it still starts, and reinstalls it if not.
    const broken = verifiedBroken
      || (haveManaged && rec!.sha256 === asset.sha256 && opts.force === true && !opts.verify && !(await selfTest(spec, rec!.exe)));
    if (broken && !verifiedBroken) console.warn(`[tools] ${name} no longer starts — reinstalling the same version`);
    if (haveManaged && rec!.sha256 === asset.sha256 && !broken) {
      const now = Date.now();
      manifest.update(m => { m.tools[name]!.checkedAt = now; });
      setStatus(name, 'ready', { version: rec!.version, checkedAt: now, source: 'managed' });
      return 'up-to-date';
    }

    const fresh = await install(spec, asset, pct => { if (!working) setProgress(name, pct); }, broken);
    manifest.update(m => { m.tools[name] = fresh; }, { immediate: true });
    setStatus(name, 'ready', { version: fresh.version, checkedAt: fresh.checkedAt, source: 'managed' });
    console.log(`[tools] ${name} ${fresh.version} installed → ${fresh.dir}`);
    cleanupOldVersions(name);
    return 'installed';
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[tools] ${name}: ${msg}`);
    // A failed UPDATE of a working tool is not user-facing breakage.
    if (working) setStatus(name, 'ready', before);
    else {
      const { shown, offline } = friendlyToolError(msg);
      const incident = recordIncident('T', new AppError(offline ? 'network' : 'internal', shown, msg), { tool: name });
      setStatus(name, 'error', { error: shown, incident, offline: offline || undefined });
    }
    return 'failed';
  }
}

/**
 * While on nightly, return to stable as soon as a stable release newer than
 * the one that was broken is published.
 */
async function maybeLeaveNightly(timeoutMs: number): Promise<void> {
  const y = manifest.get().ytdlp;
  if (y.channel !== 'nightly') return;
  const stable = await ytdlpAsset('stable', timeoutMs);
  if (stable && stable.sha256 !== y.brokenStableSha) {
    console.log('[tools] new stable yt-dlp released — switching back from nightly');
    manifest.update(m => { m.ytdlp = { channel: 'stable' }; }, { immediate: true });
  }
}

/**
 * What Settings and the setup banner say about a failed install. The raw
 * error (HTTP status, unpack output…) stays in the problem report.
 */
function friendlyToolError(msg: string): { shown: string; offline: boolean } {
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|stalled|Unable to connect|network|timed? ?out|aborted/i.test(msg)) {
    return { shown: 'No internet connection. The app tries again by itself.', offline: true };
  }
  if (/Not available for this computer/.test(msg)) return { shown: msg, offline: false };
  if (/checksum/i.test(msg)) return { shown: 'A download arrived damaged. The app tries again by itself.', offline: false };
  if (/No space left|ENOSPC/i.test(msg)) return { shown: 'Your computer’s disk is full. Free up some space; the app then tries again.', offline: false };
  return { shown: 'Couldn’t set up the downloader. The app tries again by itself.', offline: false };
}

// --------------------------------------------------------------------------
// Scheduling
// --------------------------------------------------------------------------

let timer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;
/** After a failed install: retry in 1 min, 2 min, 4 min… up to hourly. */
const retry = new Backoff(60_000, HOUR);

/**
 * One maintenance pass: install anything missing, update what's due.
 * `startup` (every launch) forces the yt-dlp check and makes sure every
 * installed tool still starts.
 * Never throws; reschedules itself. Passes may overlap (a timer plus a
 * "Check now"); ensureTool shares the work and only one timer survives.
 */
export async function runToolMaintenance(opts: { force?: boolean; startup?: boolean } = {}): Promise<void> {
  if (stopped) return;
  if (timer) { clearTimeout(timer); timer = null; }
  // Sequential, most important first — keeps a slow connection focused.
  // At startup every installed tool is also checked to still start.
  await ensureTool('ytdlp', { force: opts.force || opts.startup, verify: opts.startup });
  await ensureTool('ffmpeg', { force: opts.force, verify: opts.startup });
  await ensureTool('node', { force: opts.force, verify: opts.startup });

  if (stopped) return;
  const anyError = TOOL_NAMES.some(n => state[n].status === 'error');
  if (!anyError) retry.reset();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void runToolMaintenance(), anyError ? retry.next() : HOUR);
}

/**
 * Called before a batch of downloads: if yt-dlp hasn't been checked for an
 * hour, check now (short timeout — offline must not stall downloads).
 */
let lastFreshAttempt = 0;
export async function ensureFreshYtdlp(): Promise<void> {
  const rec = manifest.get().tools.ytdlp;
  if (rec && Date.now() - rec.checkedAt < HOUR) return;
  // Offline: a failed check doesn't update checkedAt — don't make every batch wait for it again.
  if (Date.now() - lastFreshAttempt < 15 * 60_000) return;
  lastFreshAttempt = Date.now();
  await ensureTool('ytdlp', { force: true, timeoutMs: 8_000 });
}

let lastHeal = 0;

/**
 * A yt-dlp run failed. If the error looks like "YouTube changed", update
 * right away (stable first; nightly if stable itself is the broken one).
 * Returns true if a different yt-dlp is now installed — retry the download.
 */
export async function healAfterFailure(stderr: string): Promise<boolean> {
  if (!looksLikeStaleYtdlp(stderr)) return false;
  if (Date.now() - lastHeal < 10 * 60_000) return false;
  lastHeal = Date.now();

  if ((await ensureTool('ytdlp', { force: true })) === 'installed') return true;
  const m = manifest.get();
  if (m.ytdlp.channel === 'stable' && m.tools.ytdlp) {
    console.log('[tools] latest stable yt-dlp is failing — switching to nightly until the next stable release');
    const brokenStableSha = m.tools.ytdlp.sha256;
    manifest.update(x => { x.ytdlp = { channel: 'nightly', brokenStableSha }; }, { immediate: true });
    if ((await ensureTool('ytdlp', { force: true })) === 'installed') return true;
    manifest.update(x => { x.ytdlp = { channel: 'stable' }; }, { immediate: true }); // couldn't get nightly
  }
  return false;
}

export function looksLikeStaleYtdlp(stderr: string): boolean {
  // Deliberately NOT "Sign in to confirm your age / you're not a bot": those
  // are about the video or the network, and a new yt-dlp doesn't fix them.
  return /unable to extract|nsig|signature|player response|HTTP Error 403|Requested format is not available|Precondition check failed|n challenge|PO Token|please report this issue|update to the latest version|yt-dlp -U|Only images are available/i
    .test(stderr);
}

/** App shutdown: no further checks or installs are started. */
export function stopToolMaintenance(): void {
  stopped = true;
  if (timer) { clearTimeout(timer); timer = null; }
  if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null; }
}
