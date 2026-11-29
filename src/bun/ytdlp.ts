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
import { AppError, type ErrorCode, type ErrorReason } from './errors';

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

const RULES: [RegExp, ErrorCode, string, ErrorReason?][] = [
  [/confirm your age|age-restricted|inappropriate for some users/i, 'video', 'Age-restricted video — YouTube requires sign-in for this one.', 'age'],
  [/not a bot|Sign in to confirm/i, 'network', 'YouTube is temporarily blocking downloads from this network. It will retry later.', 'bot-check'],
  [/Private video/i, 'video', 'This video is private.', 'private'],
  [/Video unavailable|This video is not available|has been removed|account associated .* terminated/i, 'video', 'This video is no longer available on YouTube.', 'removed'],
  [/members-only|Join this channel/i, 'video', 'Members-only video — cannot be downloaded.', 'members'],
  [/live event|is live|Premieres in/i, 'video', 'Live streams and premieres can’t be downloaded until they finish.', 'live'],
  [/copyright|blocked it in your country|not available in your country/i, 'video', 'This video is blocked in your country.', 'geo'],
  [/getaddrinfo|Failed to resolve|Temporary failure in name resolution|Unable to connect|Network is unreachable|timed out|Connection reset|No route to host|HTTP Error 5\d\d/i, 'network', 'Network problem — check your internet connection.'],
  [/Requested format is not available/i, 'video', 'YouTube offers no playable audio for this video right now.', 'no-audio'],
  [/Unsupported URL/i, 'video', 'That link isn’t a YouTube video or playlist.', 'unsupported-url'],
  [/ffmpeg not found|ffprobe and ffmpeg not found/i, 'tools-not-ready', 'The MP3 converter is still being set up — it will retry automatically.'],
  [/No space left|ENOSPC|disk full/i, 'internal', 'Your computer’s disk is full — free some space and retry.', 'pc-disk-full'],
];

/** Turn yt-dlp's stderr into an AppError with a plain-language message. */
export function classifyFailure(rawStderr: string, fallback = 'Download failed.'): AppError {
  // Our own progress/print markers are not errors.
  const stderr = rawStderr.split(/\r?\n/).filter(l => !/^UMM(PROG|FILE)/.test(l)).join('\n');
  for (const [re, code, msg, reason] of RULES) if (re.test(stderr)) return new AppError(code, msg, stderr, reason);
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
export interface SearchOutcome {
  results: YoutubeSearchResult[];
  isLink: boolean;
  isPlaylist: boolean;
  /** For a single-video link that is also part of a playlist: the playlist. */
  playlistUrl?: string;
}

/** Work out what a pasted link points at. Exported for tests. */
export function interpretLink(raw: string): { target: string; isPlaylist: boolean; playlistUrl?: string } {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const u = new URL(assertSafeUrl(withScheme));
  const list = u.searchParams.get('list');
  const hasVideo = u.searchParams.has('v') || /^\/(shorts|embed|live)\//.test(u.pathname) || /(^|\.)youtu\.be$/i.test(u.hostname);
  // A channel link lists its tabs ("Videos", "Shorts"…), not videos: ask for the videos.
  if (/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)\/?$/.test(u.pathname)) {
    u.pathname = u.pathname.replace(/\/?$/, '/videos');
    return { target: u.toString(), isPlaylist: true };
  }
  if (list && hasVideo) {
    // Same behaviour for watch?v=X&list=Y and youtu.be/X?list=Y: the one video,
    // with the whole playlist offered separately.
    return { target: u.toString(), isPlaylist: false, playlistUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}` };
  }
  return { target: u.toString(), isPlaylist: !!list || !hasVideo };
}

/**
 * Search YouTube, or — if the query is a link — list that video/playlist.
 * Starting a new search kills the previous yt-dlp process (saves CPU on
 * slow machines when the user types a new query quickly).
 */
export async function searchYoutube(query: string, count = 12): Promise<SearchOutcome> {
  searchAbort?.abort();
  const ctrl = new AbortController();
  searchAbort = ctrl;

  const q = query.trim().slice(0, 300);
  const isLink = isUrl(q);
  const link = isLink ? interpretLink(q) : null;
  const n = Math.max(1, Math.min(60, Math.round(count)));
  const target = link ? link.target : `ytsearch${n}:${q}`;

  try {
    return await withTools(async t => {
      const args = [...baseArgs(t), '--dump-json', '--flat-playlist', '--skip-download'];
      if (link) args.push(link.isPlaylist ? '--yes-playlist' : '--no-playlist', '--playlist-end', '200');
      const res = await runProcess([t.ytdlp, ...args, '--', target], { signal: ctrl.signal, timeoutMs: 90_000 });
      if (ctrl.signal.aborted) throw new AppError('cancelled', 'Search cancelled.');
      if (res.code !== 0 && !res.stdout.trim()) throw classifyFailure(res.stderrTail, 'Search failed.');
      const results = res.stdout.split('\n').map(parseResult).filter((r): r is YoutubeSearchResult => r !== null);
      return { results, isLink, isPlaylist: !!link?.isPlaylist, playlistUrl: link?.playlistUrl };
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
    // Only single videos: a nested playlist/tab entry would download a whole channel.
    if (!id || d['_type'] === 'playlist' || Array.isArray(d['entries'])) return null;
    if (String(d['ie_key'] ?? 'Youtube').startsWith('YoutubeTab')) return null;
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
//
// One yt-dlp run per preview (`-j` = metadata only, nothing downloaded):
//  - picks YouTube's standard 128 kbit/s AAC stream (format 140), plain HTTPS
//    only (HLS playlists can't play in <audio>) — quick to start on slow
//    connections and cheap to decode in WebView2;
//  - keeps the extracted info JSON, so if the user then adds the song the
//    download skips a second full YouTube extraction (`--load-info-json`) —
//    that's several seconds of CPU per song on a slow PC;
//  - keeps the stream URL + the HTTP headers yt-dlp negotiated. The webview
//    always plays previews THROUGH our local server (index.ts proxyPreview):
//    YouTube stream URLs from the clients yt-dlp uses often only work with
//    those exact headers, which a webview can't send. The proxy passes Range
//    through (seeking works), stores nothing, and costs ~16 KB/s of copying.
// --------------------------------------------------------------------------

export interface PreviewInfo {
  mediaUrl: string;
  headers: Record<string, string>;
  infoPath: string;
  at: number;
}

// googlevideo URLs live ~6 h. Re-extract for a NEW preview/download after
// 30 min (fresh URLs, current headers), but keep serving a stream that is
// already playing for up to 5 h so a long preview never dies mid-song.
const REUSE_TTL = 30 * 60_000;
const STREAM_TTL = 5 * 60 * 60_000;
const previewCache = new Map<string, PreviewInfo>(); // key: videoKey
let previewAbort: AbortController | null = null;

export function previewKey(url: string): string {
  return url.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/)?.[1] ?? Bun.hash(url).toString(36);
}

export function getCachedPreview(youtubeUrl: string): PreviewInfo | null {
  const hit = previewCache.get(previewKey(youtubeUrl));
  return hit && Date.now() - hit.at < REUSE_TTL ? hit : null;
}

/** For the stream proxy: an already-started preview stays playable for hours. */
export function getCachedPreviewByKey(key: string): PreviewInfo | null {
  const hit = previewCache.get(key);
  return hit && Date.now() - hit.at < STREAM_TTL ? hit : null;
}

export async function getPreview(youtubeUrl: string): Promise<PreviewInfo> {
  const url = assertSafeUrl(youtubeUrl);
  const cached = getCachedPreview(url);
  if (cached) return cached;

  previewAbort?.abort();
  const ctrl = new AbortController();
  previewAbort = ctrl;

  return withTools(async t => {
    // Without the JS runtime YouTube's audio formats are often missing.
    if (!t.node) throw new AppError('tools-not-ready', 'Previews work once first-time setup finishes (a minute or two).');
    const res = await runProcess(
      [t.ytdlp, ...baseArgs(t), '--no-playlist', '-j', '-f', '140[protocol=https]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/best[protocol=https]', '--', url],
      { signal: ctrl.signal, timeoutMs: 60_000 },
    );
    if (ctrl.signal.aborted) throw new AppError('cancelled', 'Preview cancelled.');
    if (res.code !== 0 || !res.stdout.trim()) throw classifyFailure(res.stderrTail, 'Preview unavailable.');

    let info: Record<string, unknown>;
    try { info = JSON.parse(res.stdout.trim().split('\n')[0]!) as Record<string, unknown>; }
    catch { throw new AppError('internal', 'Preview unavailable.', 'yt-dlp returned unreadable JSON'); }

    // Selected single format → top-level url/http_headers; be defensive anyway.
    const fmt = (info['requested_formats'] as Record<string, unknown>[] | undefined)?.[0]
      ?? (info['formats'] as Record<string, unknown>[] | undefined)?.find(f => f['format_id'] === info['format_id'])
      ?? info;
    const mediaUrl = String(info['url'] ?? fmt['url'] ?? '');
    const protocol = String(info['protocol'] ?? fmt['protocol'] ?? 'https');
    if (!/^https:\/\//.test(mediaUrl) || !/^https?$/.test(protocol)) throw new AppError('video', 'Preview unavailable for this video.');
    const headers = Object.fromEntries(Object.entries((info['http_headers'] ?? fmt['http_headers'] ?? {}) as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string')) as Record<string, string>;

    const infoPath = join(ensureDir(join(CACHE_DIR, 'info')), `${previewKey(url)}.json`);
    await Bun.write(infoPath, res.stdout.trim().split('\n')[0]!);
    const entry: PreviewInfo = { mediaUrl, headers, infoPath, at: Date.now() };
    previewCache.set(previewKey(url), entry);
    pruneInfoCache();
    return entry;
  });
}

/** Keep the in-memory and on-disk info caches small. */
function pruneInfoCache(): void {
  for (const [k, v] of previewCache) {
    if (Date.now() - v.at > STREAM_TTL || previewCache.size > 50) {
      previewCache.delete(k);
      try { rmSync(v.infoPath, { force: true }); } catch { /* ignore */ }
    }
  }
}


// --------------------------------------------------------------------------
// Download → local staging
// --------------------------------------------------------------------------

export interface DownloadOptions {
  id: string;
  youtubeUrl: string;
  signal: AbortSignal;
  onProgress: (stage: 'downloading' | 'converting', pct: number, note?: string) => void;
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
  const url = assertSafeUrl(opts.youtubeUrl);
  const cached = getCachedPreview(url);
  if (cached) {
    // Re-use the extraction done for the preview (undocumented-but-standard
    // yt-dlp usage: -j output fed to --load-info-json). Any failure → do a
    // normal extraction; never let the optimisation cost the user a song.
    try {
      return await runDownload(opts, ['--load-info-json', cached.infoPath]);
    } catch (e) {
      if (opts.signal.aborted || (e instanceof AppError && e.code === 'tools-not-ready')) throw e;
      console.warn('[ytdlp] cached info failed, re-extracting:', e instanceof Error ? e.message : e);
      previewCache.delete(previewKey(url));
    }
  }
  return runDownload(opts, ['--', url]);
}

async function runDownload(opts: DownloadOptions, source: string[]): Promise<string> {
  const { id, signal, onProgress } = opts;
  cleanupItemFiles(id);
  const out = ensureDir(stagingDirFor(id));
  const work = ensureDir(workDirFor(id));

  return withTools(async t => {
    if (!t.ffmpegDir || !t.node) throw notReady();
    let stage: 'downloading' | 'converting' = 'downloading';
    let finalPath = '';

    function onLine(line: string): void {
      if (line.startsWith('UMMPROG')) {
        const [pctStr = '', speed = '', eta = ''] = line.slice(7).split('|').map(x => x.trim());
        const pct = parseFloat(pctStr.replace('%', ''));
        if (!Number.isFinite(pct)) return;
        const parts = [/\d/.test(speed) ? speed.replace(/iB/, 'B') : '', /\d/.test(eta) && eta !== '00:00' ? `${eta.replace(/^00:/, '')} left` : ''];
        onProgress('downloading', Math.min(100, pct), parts.filter(Boolean).join(' · ') || undefined);
        if (pct >= 100 && stage === 'downloading') { stage = 'converting'; onProgress('converting', 0); }
      } else if (line.startsWith('UMMFILE ')) {
        finalPath = line.slice(8).trim();
      }
    }

    const res = await runProcess([
      t.ytdlp, ...baseArgs(t),
      '--no-playlist', '--playlist-items', '1', // one song, even if handed a playlist URL
      '-f', 'bestaudio/best',
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail', '--convert-thumbnails', 'jpg',
      '--embed-metadata',
      '--no-mtime',
      '--retries', '10', '--fragment-retries', '10',
      '-P', `home:${out}`, '-P', `temp:${work}`,
      '-o', 'audio.%(ext)s',
      '--newline', '--progress',
      '--progress-template', 'download:UMMPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
      '--print', 'after_move:UMMFILE %(filepath)s',
      ...source,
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
    if (res.killed) {
      // Our idle timeout fired: nothing arrived for a long time (connection dropped, PC slept).
      cleanupItemFiles(id);
      throw new AppError('network', 'The download stalled — waiting for the internet connection.', res.stderrTail, 'stalled');
    }
    if (res.code !== 0) { cleanupItemFiles(id); throw classifyFailure(res.stderrTail); }
    const mp3 = (finalPath.toLowerCase().endsWith('.mp3') ? finalPath : null) ?? findStagedFile(id);
    if (!mp3) { cleanupItemFiles(id); throw new AppError('internal', 'Conversion to MP3 failed.', res.stderrTail); }
    return mp3;
  });
}
