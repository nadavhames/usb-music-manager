/**
 * yt-dlp wrapper: search, preview URL, and download+convert to LOCAL staging.
 *
 * Nothing here touches the USB stick. yt-dlp's fragments, .part files, the
 * downloaded audio, the thumbnail and the MP3 encode (convert.ts) all live on
 * the local disk; only the finished MP3 is later copied to the stick in one
 * sequential write (see usbWriter.ts).
 *
 * Errors: every failure is an AppError whose message is user-facing and whose
 * `detail` holds yt-dlp's stderr (shown under "details", used for self-heal).
 */

import { join } from 'path';
import { existsSync, readdirSync, rmSync } from 'fs';
import { renameRetry } from './store';
import type { SoundOptions, YoutubeSearchResult } from '../shared/types';
import { CACHE_DIR, STAGING_DIR, WORK_DIR, ensureDir } from './paths';
import { acquireTools, looksLikeStaleYtdlp, type ToolPaths } from './tools';
import { runProcess, lastMeaningfulLine } from './proc';
import { AppError, cancelledError, isCode, type ErrorCode, type ErrorReason } from './errors';
import { assertSafeUrl, interpretLink, isUrl, youtubeId } from './links';
import { encodeMp3, parseMeta, META_FIELDS, type TrackMeta } from './convert';
import { soundOptions } from './data';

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

const notReady = () => new AppError('tools-not-ready', 'The downloader is still being set up. It’s ready in a moment.');

async function withTools<T>(fn: (t: ToolPaths) => Promise<T>): Promise<T> {
  const t = acquireTools();
  if (!t) throw notReady();
  try { return await fn(t); } finally { t.release(); }
}

// --------------------------------------------------------------------------
// Error classification
// --------------------------------------------------------------------------

const RULES: [RegExp, ErrorCode, string, ErrorReason?][] = [
  [/confirm your age|age-restricted|inappropriate for some users/i, 'video', 'This video is age-restricted. YouTube only shows it to signed-in users, so it can’t be downloaded.', 'age'],
  [/not a bot|Sign in to confirm/i, 'network', 'YouTube is blocking downloads from this network for now. The app retries later.', 'bot-check'],
  [/Private video/i, 'video', 'This video is private.', 'private'],
  [/Video unavailable|This video is not available|has been removed|account associated .* terminated/i, 'video', 'This video is no longer available on YouTube.', 'removed'],
  [/members-only|Join this channel/i, 'video', 'This video is for channel members only, so it can’t be downloaded.', 'members'],
  [/live event|is live|Premieres in/i, 'video', 'Live streams and premieres can’t be downloaded until they finish.', 'live'],
  [/copyright|blocked it in your country|not available in your country/i, 'video', 'This video is blocked in your country.', 'geo'],
  [/getaddrinfo|Failed to resolve|Temporary failure in name resolution|Unable to connect|Network is unreachable|timed out|Connection reset|No route to host|HTTP Error 5\d\d/i, 'network', 'Couldn’t connect to YouTube. Check your internet connection.'],
  [/Requested format is not available/i, 'video', 'YouTube offers no playable audio for this video right now.', 'no-audio'],
  [/Unsupported URL/i, 'video', 'That link isn’t a YouTube video or playlist.', 'unsupported-url'],
  // The bundled Python can't load part of itself: antivirus removed a file. Reinstall.
  [/ImportError|ModuleNotFoundError|Failed to execute script|Error loading Python DLL|\[PYI-\d+:ERROR\]/i, 'tools-not-ready', 'Part of the downloader is damaged. It’s being reinstalled automatically.', 'tool-vanished'],
  [/ffmpeg not found|ffprobe and ffmpeg not found/i, 'tools-not-ready', 'The MP3 converter is still being set up. The song starts by itself when it’s ready.'],
  [/No space left|ENOSPC|disk full/i, 'internal', 'Your computer’s disk is full. Free up some space, then retry.', 'pc-disk-full'],
];

/** Turn yt-dlp's stderr into an AppError with a plain-language message. */
export function classifyFailure(rawStderr: string, fallback = 'Couldn’t download this song.'): AppError {
  // Our own progress/print markers are not errors.
  const stderr = rawStderr.split(/\r?\n/).filter(l => !/^UMM(PROG|FILE)/.test(l)).join('\n');
  for (const [re, code, msg, reason] of RULES) if (re.test(stderr)) return new AppError(code, msg, stderr, reason);
  // yt-dlp's "unable to extract…/please report this issue" family: YouTube
  // changed and the downloader needs an update (the queue tries that first).
  if (looksLikeStaleYtdlp(stderr)) {
    return new AppError('internal', 'YouTube changed something, and the downloader needs an update. The app updates it by itself, then Retry.', stderr, 'downloader-outdated');
  }
  const line = lastMeaningfulLine(stderr).replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '');
  return new AppError('video', line || fallback, stderr);
}

// --------------------------------------------------------------------------
// Search
// --------------------------------------------------------------------------

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
let searchAbort: AbortController | null = null;

export interface SearchOutcome {
  results: YoutubeSearchResult[];
  isLink: boolean;
  isPlaylist: boolean;
  /** For a single-video link that is also part of a playlist: the playlist. */
  playlistUrl?: string;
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
  const n = Number.isFinite(count) ? Math.max(1, Math.min(60, Math.round(count))) : 12;
  const target = link ? link.target : `ytsearch${n}:${q}`;

  try {
    return await withTools(async t => {
      const args = [...baseArgs(t), '--dump-json', '--flat-playlist', '--skip-download'];
      if (link) args.push(link.isPlaylist ? '--yes-playlist' : '--no-playlist', '--playlist-end', '200');
      const res = await runProcess([t.ytdlp, ...args, '--', target], { signal: ctrl.signal, timeoutMs: 90_000 });
      if (ctrl.signal.aborted) throw cancelledError('Search cancelled.');
      if (res.code !== 0 && !res.stdout.trim()) throw classifyFailure(res.stderrTail, 'Couldn’t search YouTube.');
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
//    always plays previews THROUGH our local server (fileServer.ts proxyPreview):
//    YouTube stream URLs from the clients yt-dlp uses often only work with
//    those exact headers, which a webview can't send. The proxy passes Range
//    through (seeking works), stores nothing, and costs ~16 KB/s of copying.
// --------------------------------------------------------------------------

export interface PreviewInfo {
  /** Cache key; the file server serves the stream at `preview/<key>`. */
  key: string;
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
const previewCache = new Map<string, PreviewInfo>(); // key: previewKey
let previewAbort: AbortController | null = null;

/** Safe as a file name and a URL path segment: the video id, else a hash of the URL. */
function previewKey(url: string): string {
  return youtubeId(url) ?? Bun.hash(url).toString(36);
}

function getCachedPreview(youtubeUrl: string): PreviewInfo | null {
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
  try {
    return await extractPreview(url, ctrl.signal);
  } finally {
    if (previewAbort === ctrl) previewAbort = null;
  }
}

async function extractPreview(url: string, signal: AbortSignal): Promise<PreviewInfo> {
  return await withTools(async t => {
    // Without the JS runtime YouTube's audio formats are often missing.
    if (!t.node) throw new AppError('tools-not-ready', 'Previews work once first-time setup finishes (a minute or two).');
    const res = await runProcess(
      [t.ytdlp, ...baseArgs(t), '--no-playlist', '-j', '-f', '140[protocol=https]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/best[protocol=https]', '--', url],
      { signal, timeoutMs: 60_000 },
    );
    if (signal.aborted) throw cancelledError('Preview cancelled.');
    if (res.code !== 0 || !res.stdout.trim()) throw classifyFailure(res.stderrTail, 'This preview can’t be played.');

    let info: Record<string, unknown>;
    try { info = JSON.parse(res.stdout.trim().split('\n')[0]!) as Record<string, unknown>; }
    catch { throw new AppError('internal', 'This preview can’t be played.', 'yt-dlp returned unreadable JSON'); }

    // Selected single format → top-level url/http_headers; be defensive anyway.
    const fmt = (info['requested_formats'] as Record<string, unknown>[] | undefined)?.[0]
      ?? (info['formats'] as Record<string, unknown>[] | undefined)?.find(f => f['format_id'] === info['format_id'])
      ?? info;
    const mediaUrl = String(info['url'] ?? fmt['url'] ?? '');
    const protocol = String(info['protocol'] ?? fmt['protocol'] ?? 'https');
    if (!/^https:\/\//.test(mediaUrl) || !/^https?$/.test(protocol)) throw new AppError('video', 'This video can’t be previewed.');
    const headers = Object.fromEntries(Object.entries((info['http_headers'] ?? fmt['http_headers'] ?? {}) as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string')) as Record<string, string>;

    const key = previewKey(url);
    const infoPath = join(ensureDir(join(CACHE_DIR, 'info')), `${key}.json`);
    await Bun.write(infoPath, res.stdout.trim().split('\n')[0]!);
    const entry: PreviewInfo = { key, mediaUrl, headers, infoPath, at: Date.now() };
    previewCache.set(key, entry);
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

const stagingDirFor = (id: string) => join(STAGING_DIR, id);
const workDirFor = (id: string) => join(WORK_DIR, id);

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
  // Preview info files are only valid for one run (stream URLs expire); after
  // a restart nothing references them, so they'd pile up (100s of KB each).
  try { rmSync(join(CACHE_DIR, 'info'), { recursive: true, force: true }); } catch { /* next start */ }
  for (const root of [WORK_DIR, STAGING_DIR]) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const n of names) if (!liveIds.has(n)) cleanupItemFiles(n);
  }
}

/** What the download stage hands to the encode stage (all in WORK_DIR/<id>/). */
export interface FetchedAudio {
  id: string;
  /** YouTube's audio as downloaded (and SponsorBlock-cut). */
  src: string;
  thumb: string | null;
  meta: TrackMeta;
  /** The options in effect when the download started (the encode uses the same). */
  sound: SoundOptions;
}

/**
 * Download + convert to MP3 into STAGING_DIR/<id>/. Returns the MP3 path.
 * Throws an AppError on failure (partial files are removed).
 */
export async function downloadToStaging(opts: DownloadOptions): Promise<string> {
  const fetched = await fetchAudio(opts);
  opts.onProgress('converting', 0);
  return encodeToStaging(fetched, opts.signal);
}

/**
 * Stage 1: download the song's audio with yt-dlp (network-bound). Leaves it
 * in WORK_DIR/<id>/ for `encodeToStaging`. Throws an AppError on failure
 * (partial files are removed).
 */
export async function fetchAudio(opts: DownloadOptions): Promise<FetchedAudio> {
  const url = assertSafeUrl(opts.youtubeUrl);
  const cached = getCachedPreview(url);
  if (cached) {
    // Re-use the extraction done for the preview (undocumented-but-standard
    // yt-dlp usage: -j output fed to --load-info-json). Any failure → do a
    // normal extraction; never let the optimisation cost the user a song.
    try {
      return await runDownload(opts, ['--load-info-json', cached.infoPath]);
    } catch (e) {
      if (opts.signal.aborted || isCode(e, 'tools-not-ready')) throw e;
      console.warn('[ytdlp] cached info failed, re-extracting:', e instanceof Error ? e.message : e);
      previewCache.delete(cached.key);
    }
  }
  return runDownload(opts, ['--', url]);
}

/**
 * SponsorBlock trouble that must not cost the user the song: its API was
 * unreachable (yt-dlp then still produces the uncut file but exits 1), or
 * the cut itself failed. Either way: keep / retry the song uncut.
 */
const SPONSORBLOCK_TROUBLE = /SponsorBlock|ModifyChapters|Cannot cut video since/i;

/**
 * What to do with a finished yt-dlp run (exported for tests).
 *  ok            — use the file
 *  uncut         — SponsorBlock was unreachable but the song is there: use it uncut
 *  retry-uncut   — the SponsorBlock cut failed and left no file: download again without it
 *  fail          — a real error: classify it
 */
export function downloadOutcome(code: number, stderr: string, hasFile: boolean, usedSponsorBlock: boolean): 'ok' | 'uncut' | 'retry-uncut' | 'fail' {
  if (code === 0) return 'ok';
  const errors = stderr.split(/\r?\n/).filter(l => /^ERROR[:\s]/i.test(l.trim()));
  const onlySponsorBlock = usedSponsorBlock && errors.length > 0 && errors.every(l => SPONSORBLOCK_TROUBLE.test(l));
  if (!onlySponsorBlock) return 'fail';
  return hasFile ? 'uncut' : 'retry-uncut';
}

/**
 * yt-dlp downloads YouTube's audio as-is (and, if enabled, cuts the
 * non-music parts using SponsorBlock — stream copy, no re-encode); then
 * convert.ts does the single MP3 encode. Work happens in WORK_DIR; only the
 * finished MP3 is moved (rename) into STAGING_DIR, so staging never holds a
 * half-written song.
 */
async function runDownload(opts: DownloadOptions, source: string[], useSponsorBlock = soundOptions().skipNonMusic): Promise<FetchedAudio> {
  const { id, signal, onProgress } = opts;
  const sound = soundOptions();
  return await withTools(async t => {
    if (!t.ffmpegDir || !t.node) throw notReady();
    cleanupItemFiles(id);
    const work = ensureDir(workDirFor(id));
    const dl = ensureDir(join(work, 'dl'));
    let stage: 'downloading' | 'converting' = 'downloading';
    let finalPath = '';
    let metaJson = '';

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
      } else if (line.startsWith('UMMMETA ')) {
        metaJson = line.slice(8).trim();
      }
    }

    try {
      const res = await runProcess([
        t.ytdlp, ...baseArgs(t),
        '--no-playlist', '--playlist-items', '1', // one song, even if handed a playlist URL
        '-f', 'bestaudio/best',
        '--write-thumbnail', '--convert-thumbnails', 'jpg',
        ...(useSponsorBlock ? ['--sponsorblock-remove', 'music_offtopic'] : []),
        '--no-mtime',
        '--retries', '10', '--fragment-retries', '10',
        '-P', `home:${dl}`, '-P', `temp:${join(work, 'tmp')}`,
        '-o', 'audio.%(ext)s',
        '--newline', '--progress',
        '--progress-template', 'download:UMMPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s',
        '--print', 'after_move:UMMFILE %(filepath)s',
        '--print', `after_move:UMMMETA %(.{${META_FIELDS}})j`,
        ...source,
      ], {
        signal,
        // Converting long videos on a slow CPU prints nothing for a while.
        idleTimeoutMs: 15 * 60_000,
        // With --print, yt-dlp sends progress to stderr — parse both streams.
        onStderrLine: onLine,
        onStdoutLine: onLine,
      });

      if (signal.aborted) throw cancelledError();
      // Our idle timeout fired: nothing arrived for a long time (connection dropped, PC slept).
      if (res.killed) throw new AppError('network', 'The download stalled. It continues when the connection is back.', res.stderrTail, 'stalled');
      const downloaded = finalPath && existsSync(finalPath) ? finalPath : null;
      switch (downloadOutcome(res.code, res.stderrTail, !!downloaded, useSponsorBlock)) {
        case 'ok': break;
        case 'uncut':
          console.warn('[ytdlp] SponsorBlock unavailable — keeping the song uncut:', lastMeaningfulLine(res.stderrTail));
          break;
        case 'retry-uncut':
          console.warn('[ytdlp] SponsorBlock cut failed — downloading again without it:', lastMeaningfulLine(res.stderrTail));
          return await runDownload(opts, source, false);
        case 'fail':
          throw classifyFailure(res.stderrTail);
      }
      if (!downloaded) throw new AppError('internal', 'Couldn’t get the audio for this song.', res.stderrTail);
      const thumb = readdirSync(dl).map(n => join(dl, n)).find(p => /\.(jpe?g|png|webp)$/i.test(p) && p !== downloaded) ?? null;
      return { id, src: downloaded, thumb, meta: parseMeta(metaJson), sound };
    } catch (e) {
      cleanupItemFiles(id); // nothing half-done stays in staging
      throw e;
    }
  });
}

/**
 * Stage 2: the one MP3 encode (convert.ts, CPU-bound), then move the result
 * into STAGING_DIR/<id>/ in one rename, so staging never holds a
 * half-written song. Returns the MP3 path.
 */
export async function encodeToStaging(f: FetchedAudio, signal: AbortSignal): Promise<string> {
  return await withTools(async t => {
    if (!t.ffmpegDir) throw notReady();
    try {
      if (!existsSync(f.src)) throw new AppError('internal', 'Couldn’t get the audio for this song.', `missing ${f.src}`);
      const work = workDirFor(f.id);
      const encoded = join(work, 'audio.mp3');
      await encodeMp3({ ffmpegDir: t.ffmpegDir, src: f.src, thumb: f.thumb, out: encoded, meta: f.meta, sound: f.sound, signal });
      const mp3 = join(ensureDir(stagingDirFor(f.id)), 'audio.mp3');
      renameRetry(encoded, mp3); // antivirus scans fresh files
      try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* swept later */ }
      return mp3;
    } catch (e) {
      cleanupItemFiles(f.id);
      throw e;
    }
  });
}
