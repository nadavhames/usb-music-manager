/**
 * yt-dlp wrapper: search, preview URL, and download+convert to LOCAL staging.
 *
 * Nothing here touches the USB stick. yt-dlp's fragments, .part files, the
 * intermediate .webm/.m4a, the thumbnail and the ffmpeg re-mux for cover art
 * all live on the local disk; only the finished MP3 is later copied to the
 * stick in one sequential write (see usbWriter.ts).
 */

import { join } from 'path';
import { readdirSync, rmSync } from 'fs';
import type { YoutubeSearchResult } from '../shared/types';
import { CACHE_DIR, STAGING_DIR, WORK_DIR, ensureDir } from './paths';
import { acquireTools, type ToolPaths } from './tools';
import { runProcess, lastMeaningfulLine } from './proc';

export class YtdlpError extends Error {
  constructor(message: string, readonly detail: string) { super(message); }
}

export class ToolsNotReadyError extends Error {
  constructor() { super('The downloader is still being set up — this happens automatically, please wait a moment.'); }
}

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

async function withTools<T>(fn: (t: ToolPaths) => Promise<T>): Promise<T> {
  const t = acquireTools();
  if (!t) throw new ToolsNotReadyError();
  try { return await fn(t); } finally { t.release(); }
}

// --------------------------------------------------------------------------
// Friendly errors
// --------------------------------------------------------------------------

export function friendlyError(stderr: string): string {
  const s = stderr;
  if (/confirm your age|age-restricted|inappropriate for some users/i.test(s)) return 'Age-restricted video — YouTube requires sign-in for this one.';
  if (/not a bot|Sign in to confirm/i.test(s)) return 'YouTube is temporarily blocking downloads from this network. It will retry later.';
  if (/Private video/i.test(s)) return 'This video is private.';
  if (/Video unavailable|This video is not available|has been removed|account associated .* terminated/i.test(s)) return 'This video is no longer available on YouTube.';
  if (/members-only|Join this channel/i.test(s)) return 'Members-only video — cannot be downloaded.';
  if (/live event|is live|Premieres in/i.test(s)) return 'Live streams and premieres can’t be downloaded until they finish.';
  if (/copyright|blocked it in your country|not available in your country/i.test(s)) return 'This video is blocked in your country.';
  if (/getaddrinfo|Failed to resolve|Temporary failure in name resolution|Unable to connect|Network is unreachable|timed out|Connection reset|No route to host/i.test(s)) return 'Network problem — check your internet connection.';
  if (/ffmpeg not found|ffprobe and ffmpeg not found|ffmpeg-location/i.test(s)) return 'MP3 converter is still being set up — will retry automatically.';
  if (/No space left|ENOSPC|disk full/i.test(s)) return 'Your computer’s disk is full — free some space and retry.';
  const line = lastMeaningfulLine(s).replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '');
  return line || 'Download failed.';
}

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

  const q = query.trim();
  const target = isUrl(q) ? (q.startsWith('http') ? q : `https://${q}`) : `ytsearch12:${q}`;
  const isPlaylist = /[?&]list=/.test(target) && !/[?&]v=/.test(target);

  return withTools(async t => {
    const args = [...baseArgs(t), target, '--dump-json', '--flat-playlist', '--skip-download'];
    if (isUrl(q)) args.push(isPlaylist ? '--yes-playlist' : '--no-playlist', '--playlist-end', '200');
    const res = await runProcess([t.ytdlp, ...args], { signal: ctrl.signal, timeoutMs: 90_000 });
    if (ctrl.signal.aborted) return [];
    if (res.code !== 0 && !res.stdout.trim()) throw new YtdlpError(friendlyError(res.stderrTail), res.stderrTail);
    return res.stdout.split('\n').map(parseResult).filter((r): r is YoutubeSearchResult => r !== null);
  }).finally(() => { if (searchAbort === ctrl) searchAbort = null; });
}

function parseResult(line: string): YoutubeSearchResult | null {
  if (!line.trim()) return null;
  try {
    const d = JSON.parse(line) as Record<string, unknown>;
    const id = String(d['id'] ?? '');
    if (!id) return null;
    const isYt = YT_ID.test(id);
    const url = isYt ? `https://www.youtube.com/watch?v=${id}` : String(d['webpage_url'] ?? d['url'] ?? '');
    if (!url) return null;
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
  const hit = previewCache.get(youtubeUrl);
  // googlevideo URLs are valid for ~6 h; reuse for 1 h.
  if (hit && Date.now() - hit.at < 3_600_000) return hit.url;

  previewAbort?.abort();
  const ctrl = new AbortController();
  previewAbort = ctrl;

  return withTools(async t => {
    const res = await runProcess(
      [t.ytdlp, ...baseArgs(t), youtubeUrl, '--no-playlist', '--get-url', '-f', 'bestaudio[ext=m4a]/bestaudio/best'],
      { signal: ctrl.signal, timeoutMs: 60_000 },
    );
    if (ctrl.signal.aborted) throw new Error('Preview cancelled');
    const url = res.stdout.trim().split('\n')[0]?.trim() ?? '';
    if (res.code !== 0 || !url) throw new YtdlpError(friendlyError(res.stderrTail), res.stderrTail);
    previewCache.set(youtubeUrl, { url, at: Date.now() });
    if (previewCache.size > 50) previewCache.delete(previewCache.keys().next().value!);
    return url;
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

export function cleanupItemFiles(id: string): void {
  rmSync(workDirFor(id), { recursive: true, force: true });
  rmSync(stagingDirFor(id), { recursive: true, force: true });
}

/**
 * Download + convert to MP3 into STAGING_DIR/<id>/. Returns the MP3 path.
 * Throws YtdlpError (with friendly message + raw detail) on failure.
 */
export async function downloadToStaging(opts: DownloadOptions): Promise<string> {
  const { id, youtubeUrl, signal, onProgress } = opts;
  cleanupItemFiles(id);
  const out = ensureDir(stagingDirFor(id));
  const work = ensureDir(workDirFor(id));

  return withTools(async t => {
    if (!t.ffmpegDir || !t.node) throw new ToolsNotReadyError();
    let stage: 'downloading' | 'converting' = 'downloading';
    let finalPath = '';

    const res = await runProcess([
      t.ytdlp, ...baseArgs(t), youtubeUrl,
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
    ], {
      signal,
      // Converting long videos on a slow CPU prints nothing for a while.
      idleTimeoutMs: 15 * 60_000,
      // With --print, yt-dlp sends progress to stderr — parse both streams.
      onStderrLine: line => onLine(line),
      onStdoutLine: line => onLine(line),
    });
    function onLine(line: string): void {
      if (line.startsWith('UMMPROG')) {
        const pct = parseFloat(line.slice(7).replace('%', '').trim());
        if (Number.isFinite(pct)) {
          onProgress('downloading', Math.min(100, pct));
          if (pct >= 100 && stage === 'downloading') { stage = 'converting'; onProgress('converting', 0); }
        }
      } else if (line.startsWith('UMMFILE ')) {
        finalPath = line.slice(8).trim();
      }
    }

    rmSync(work, { recursive: true, force: true });
    if (signal.aborted) { cleanupItemFiles(id); throw new Error('Cancelled'); }
    if (res.code !== 0) {
      cleanupItemFiles(id);
      throw new YtdlpError(friendlyError(res.stderrTail), res.stderrTail);
    }
    const mp3 = (finalPath && finalPath.toLowerCase().endsWith('.mp3') ? finalPath : null) ?? findStagedFile(id);
    if (!mp3) { cleanupItemFiles(id); throw new YtdlpError('Conversion to MP3 failed.', res.stderrTail); }
    return mp3;
  });
}
