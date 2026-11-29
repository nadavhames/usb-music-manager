/**
 * yt-dlp wrapper: search, preview URL, and download+convert to LOCAL staging.
 *
 * Nothing here touches the USB stick. yt-dlp's fragments, .part files, the
 * intermediate .webm, the thumbnail and the ffmpeg re-mux for cover art all
 * live on the local disk; only the finished MP3 is later copied to the stick
 * in one sequential write (see usbWriter.ts).
 *
 * Errors: every failure is an AppError whose message is user-facing and whose
 * `detail` holds yt-dlp's stderr (shown under "details", used for self-heal).
 */

import { join } from 'path';
import { readdirSync, rmSync } from 'fs';
import type { YoutubeSearchResult } from '../shared/types';
import { CACHE_DIR, STAGING_DIR, WORK_DIR, ensureDir } from './paths';
import { acquireTools, type ToolPaths } from './tools';
import { runProcess, lastMeaningfulLine } from './proc';
import { AppError, type ErrorCode } from './errors';

/** Flags shared by every invocation. */
function baseArgs(t: ToolPaths): string[] {
  const args = [
    '--ignore-config',          // a user's global yt-dlp config must not change our behaviour
    '--no-warnings',
    '--cache-dir', ensureDir(CACHE_DIR),
    '--socket-timeout', '30',
  ];
  if (t.ffmpegDir) args.push('--ffmpeg-location', t.ffmpegDir);
  // yt-dlp defaults to Deno; we ship Node.js LTS instead and point it there.
  if (t.node) args.push('--js-runtimes', `node:${t.node}`);
  return args;
}

const notReady = () => new AppError('tools-not-ready', 'The downloader is still being set up — this happens automatically, please wait a moment.');

async function withTools<T>(fn: (t: ToolPaths) => Promise<T>): Promise<T> {
  const t = acquireTools();
  if (!t) throw notReady();
  try { return await fn(t); } finally { t.release(); }
}

/**
 * Only plain http(s) links are ever handed to yt-dlp, and always after `--`
 * so nothing can be interpreted as a command-line option.
 */
export function assertSafeUrl(url: string): string {
  const u = url.trim();
  let parsed: URL;
  try { parsed = new URL(u); } catch { throw new AppError('video', 'That doesn’t look like a valid link.'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new AppError('video', 'Only web links (https://…) are supported.');
  return parsed.toString();
}

// --------------------------------------------------------------------------
// Error classification
// --------------------------------------------------------------------------

const RULES: [RegExp, ErrorCode, string][] = [
  [/confirm your age|age-restricted|inappropriate for some users/i, 'video', 'Age-restricted video — YouTube requires sign-in for this one.'],
  [/not a bot|Sign in to confirm/i, 'network', 'YouTube is temporarily blocking downloads from this network. It will retry later.'],
  [/Private video/i, 'video', 'This video is private.'],
  [/Video unavailable|This video is not available|has been removed|account associated .* terminated/i, 'video', 'This video is no longer available on YouTube.'],
  [/members-only|Join this channel/i, 'video', 'Members-only video — cannot be downloaded.'],
  [/live event|is live|Premieres in/i, 'video', 'Live streams and premieres can’t be downloaded until they finish.'],
  [/copyright|blocked it in your country|not available in your country/i, 'video', 'This video is blocked in your country.'],
  [/getaddrinfo|Failed to resolve|Temporary failure in name resolution|Unable to connect|Network is unreachable|timed out|Connection reset|No route to host|HTTP Error 5\d\d/i, 'network', 'Network problem — check your internet connection.'],
  [/ffmpeg not found|ffprobe and ffmpeg not found/i, 'tools-not-ready', 'The MP3 converter is still being set up — it will retry automatically.'],
  [/No space left|ENOSPC|disk full/i, 'internal', 'Your computer’s disk is full — free some space and retry.'],
];

/** Turn yt-dlp's stderr into an AppError with a plain-language message. */
export function classifyFailure(stderr: string, fallback = 'Download failed.'): AppError {
  for (const [re, code, msg] of RULES) if (re.test(stderr)) return new AppError(code, msg, stderr);
  const line = lastMeaningfulLine(stderr).replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '');
  return new AppError('video', line || fallback, stderr);
}

/** Back-compat helper for tests: just the message. */
export const friendlyError = (stderr: string) => classifyFailure(stderr).message;

// --------------------------------------------------------------------------
// Search
// --------------------------------------------------------------------------

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
let searchAbort: AbortController | null = null;

export function isUrl(q: string): boolean {
  return /^https?:\/\//i.test(q.trim()) || /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(q.trim());
}

/**
 * Search YouTube, or — if the query is a link — list that video/playlist.
 * Starting a new search kills the previous yt-dlp process (saves CPU on
 * slow machines when the user types a new query quickly).
 */
export async function searchYoutube(query: string): Promise<YoutubeSearchResult[]> {
  searchAbort?.abort();
  const ctrl = new AbortController();
  searchAbort = ctrl;

  const q = query.trim().slice(0, 500);
  const link = isUrl(q);
  const target = link ? assertSafeUrl(q.startsWith('http') ? q : `https://${q}`) : `ytsearch12:${q}`;
  const isPlaylist = link && /[?&]list=/.test(target) && !/[?&]v=/.test(target);

  try {
    return await withTools(async t => {
      const args = [...baseArgs(t), '--dump-json', '--flat-playlist', '--skip-download'];
      if (link) args.push(isPlaylist ? '--yes-playlist' : '--no-playlist', '--playlist-end', '200');
      const res = await runProcess([t.ytdlp, ...args, '--', target], { signal: ctrl.signal, timeoutMs: 90_000 });
      if (ctrl.signal.aborted) return [];
      if (res.code !== 0 && !res.stdout.trim()) throw classifyFailure(res.stderrTail, 'Search failed.');
      return res.stdout.split('\n').map(parseResult).filter((r): r is YoutubeSearchResult => r !== null);
    });
  } finally {
    if (searchAbort === ctrl) searchAbort = null;
  }
}

function parseResult(line: string): YoutubeSearchResult | null {
  if (!line.trim()) return null;
  try {
    const d = JSON.parse(line) as Record<string, unknown>;
    const id = String(d['id'] ?? '');
    if (!id) return null;
    const isYt = YT_ID.test(id);
    const rawUrl = isYt ? `https://www.youtube.com/watch?v=${id}` : String(d['webpage_url'] ?? d['url'] ?? '');
    let url: string;
    try { url = assertSafeUrl(rawUrl); } catch { return null; }
    const thumbs = d['thumbnails'] as { url?: string }[] | undefined;
    return {
      id,
      title: String(d['title'] ?? 'Unknown'),
      url,
      thumbnail: isYt ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : String(d['thumbnail'] ?? thumbs?.[thumbs.length - 1]?.url ?? ''),
      duration: formatDuration(typeof d['duration'] === 'number' ? d['duration'] : undefined),
      channelName: String(d['channel'] ?? d['uploader'] ?? ''),
    };
  } catch {
    return null;
  }
}

export function formatDuration(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds)) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

// --------------------------------------------------------------------------
// Preview
// --------------------------------------------------------------------------

const previewCache = new Map<string, { url: string; at: number }>();
let previewAbort: AbortController | null = null;

export async function getPreviewUrl(youtubeUrl: string): Promise<string> {
  const url = assertSafeUrl(youtubeUrl);
  const hit = previewCache.get(url);
  // googlevideo URLs are valid for ~6 h; reuse for 1 h.
  if (hit && Date.now() - hit.at < 3_600_000) return hit.url;

  previewAbort?.abort();
  const ctrl = new AbortController();
  previewAbort = ctrl;

  return withTools(async t => {
    const res = await runProcess(
      [t.ytdlp, ...baseArgs(t), '--no-playlist', '--get-url', '-f', 'bestaudio[ext=m4a]/bestaudio/best', '--', url],
      { signal: ctrl.signal, timeoutMs: 60_000 },
    );
    if (ctrl.signal.aborted) throw new AppError('cancelled', 'Preview cancelled.');
    const media = res.stdout.trim().split('\n')[0]?.trim() ?? '';
    if (res.code !== 0 || !media) throw classifyFailure(res.stderrTail, 'Preview unavailable.');
    previewCache.set(url, { url: media, at: Date.now() });
    if (previewCache.size > 50) previewCache.delete(previewCache.keys().next().value!);
    return media;
  });
}

// --------------------------------------------------------------------------
// Download → local staging
// --------------------------------------------------------------------------

export interface DownloadOptions {
  id: string;
  youtubeUrl: string;
  signal: AbortSignal;
  onProgress: (stage: 'downloading' | 'converting', pct: number) => void;
}

export function stagingDirFor(id: string): string { return join(STAGING_DIR, id); }
export function workDirFor(id: string): string { return join(WORK_DIR, id); }

export function findStagedFile(id: string): string | null {
  try {
    const f = readdirSync(stagingDirFor(id)).find(n => n.toLowerCase().endsWith('.mp3'));
    return f ? join(stagingDirFor(id), f) : null;
  } catch {
    return null;
  }
}

/**
 * Best-effort removal of an item's local files. Never throws: on Windows a
 * file can stay locked for a moment after its process exits (or by an
 * antivirus scan); whatever is left is swept up at the next startup.
 */
export function cleanupItemFiles(id: string): void {
  for (const d of [workDirFor(id), stagingDirFor(id)]) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
    catch (e) { console.warn(`[ytdlp] could not remove ${d} yet:`, (e as Error).message); }
  }
}

/** Remove staging/work folders that no queue item owns (startup). */
export function sweepOrphans(liveIds: Set<string>): void {
  for (const root of [WORK_DIR, STAGING_DIR]) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const n of names) if (!liveIds.has(n)) cleanupItemFiles(n);
  }
}

/**
 * Download + convert to MP3 into STAGING_DIR/<id>/. Returns the MP3 path.
 * Throws an AppError on failure (partial files are removed).
 */
export async function downloadToStaging(opts: DownloadOptions): Promise<string> {
  const { id, signal, onProgress } = opts;
  const url = assertSafeUrl(opts.youtubeUrl);
  cleanupItemFiles(id);
  const out = ensureDir(stagingDirFor(id));
  const work = ensureDir(workDirFor(id));

  return withTools(async t => {
    if (!t.ffmpegDir || !t.node) throw notReady();
    let stage: 'downloading' | 'converting' = 'downloading';
    let finalPath = '';

    function onLine(line: string): void {
      if (line.startsWith('UMMPROG')) {
        const pct = parseFloat(line.slice(7).replace('%', '').trim());
        if (!Number.isFinite(pct)) return;
        onProgress('downloading', Math.min(100, pct));
        if (pct >= 100 && stage === 'downloading') { stage = 'converting'; onProgress('converting', 0); }
      } else if (line.startsWith('UMMFILE ')) {
        finalPath = line.slice(8).trim();
      }
    }

    const res = await runProcess([
      t.ytdlp, ...baseArgs(t),
      '--no-playlist',
      '-f', 'bestaudio/best',
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail', '--convert-thumbnails', 'jpg',
      '--embed-metadata',
      '--no-mtime',
      '--retries', '10', '--fragment-retries', '10',
      '-P', `home:${out}`, '-P', `temp:${work}`,
      '-o', 'audio.%(ext)s',
      '--newline', '--progress',
      '--progress-template', 'download:UMMPROG %(progress._percent_str)s',
      '--print', 'after_move:UMMFILE %(filepath)s',
      '--', url,
    ], {
      signal,
      // Converting long videos on a slow CPU prints nothing for a while.
      idleTimeoutMs: 15 * 60_000,
      // With --print, yt-dlp sends progress to stderr — parse both streams.
      onStderrLine: onLine,
      onStdoutLine: onLine,
    });

    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* swept later */ }
    if (signal.aborted) { cleanupItemFiles(id); throw new AppError('cancelled', 'Cancelled.'); }
    if (res.code !== 0) { cleanupItemFiles(id); throw classifyFailure(res.stderrTail); }
    const mp3 = (finalPath.toLowerCase().endsWith('.mp3') ? finalPath : null) ?? findStagedFile(id);
    if (!mp3) { cleanupItemFiles(id); throw new AppError('internal', 'Conversion to MP3 failed.', res.stderrTail); }
    return mp3;
  });
}
