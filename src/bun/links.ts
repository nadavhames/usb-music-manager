/**
 * YouTube links: validation, what a pasted link points at, and a video's
 * identity. Pure functions, no I/O, so data.ts, queue.ts and ytdlp.ts can
 * share one definition.
 */

import { AppError } from './errors';

const VIDEO_ID_IN_URL = /(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/;

/** The 11-character video id in any of YouTube's URL forms, or null. */
export function youtubeId(url: string): string | null {
  return url.match(VIDEO_ID_IN_URL)?.[1] ?? null;
}

/** Identity for de-duplication: the video id, so URL variants of one video match. */
export function videoKey(url: string): string {
  return youtubeId(url) ?? url.trim();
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

/** Is a search-box query a link rather than search words? ("youtube rewind" is a search.) */
export function isUrl(q: string): boolean {
  return /^https?:\/\//i.test(q.trim()) || /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(q.trim());
}

/** Work out what a pasted link points at. */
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
