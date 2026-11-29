/**
 * Local audio server (127.0.0.1 only, random token, Range support).
 *
 * Streams songs on the stick to the webview's <audio> element without
 * pushing bytes through RPC, and proxies YouTube previews. Only audio files
 * inside the current stick are served. See ARCHITECTURE.md → Playback for
 * why a local server rather than virtual-host mapping or file://.
 */

import { extname } from 'path';
import { getCachedPreviewByKey } from './ytdlp';
import { resolveOnDrive } from './usbWriter';

export interface FileServer { port: number; token: string }

const MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.opus': 'audio/ogg', '.wma': 'audio/x-ms-wma',
};

// Don't let WebView2 copy songs into its disk cache (pointless local disk
// writes and space on a slow PC; the file is right there on the stick).
const NO_CACHE = { 'Cache-Control': 'no-store' };

const PREVIEW = 'preview/';

/**
 * YouTube previews are streamed through here: the stream URLs yt-dlp gets
 * often only work with the headers it negotiated, which the webview can't
 * send. Passes the player's Range header through (fast start + seeking),
 * buffers nothing, stores nothing, and stops when the player stops.
 */
async function proxyPreview(req: Request, key: string): Promise<Response> {
  const info = getCachedPreviewByKey(key);
  if (!info) return new Response('Preview expired', { status: 404 });
  const headers: Record<string, string> = { ...info.headers };
  const range = req.headers.get('range');
  if (range) headers['Range'] = range;
  try {
    const upstream = await fetch(info.mediaUrl, { headers, signal: req.signal });
    const out = new Headers(NO_CACHE);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return new Response('Upstream failed', { status: 502 });
  }
}

async function serveFile(req: Request, full: string): Promise<Response> {
  const file = Bun.file(full);
  if (!(await file.exists())) return new Response('Not Found', { status: 404 });
  const size = file.size;
  const base = { ...NO_CACHE, 'Content-Type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes' };

  const range = req.headers.get('range')?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range) return new Response(file, { headers: { ...base, 'Content-Length': String(size) } });
  let start = range[1] ? Number(range[1]) : NaN;
  let end = range[2] ? Number(range[2]) : size - 1;
  if (Number.isNaN(start)) { start = Math.max(0, size - end); end = size - 1; } // suffix range: the last N bytes
  end = Math.min(end, size - 1);
  if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
  });
}

/** Start the server. `drivePath` is the stick songs may be served from right now (null: none). */
export function startFileServer(drivePath: () => string | null): FileServer {
  const token = crypto.randomUUID().replace(/-/g, '');
  const prefix = `/${token}/`;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(prefix)) return new Response('Forbidden', { status: 403 });
      const path = url.pathname.slice(prefix.length);
      if (path.startsWith(PREVIEW)) return proxyPreview(req, path.slice(PREVIEW.length));

      const root = drivePath();
      if (!root) return new Response('No USB', { status: 404 });
      let rel: string;
      try { rel = decodeURIComponent(path); } catch { return new Response('Bad Request', { status: 400 }); }
      const full = resolveOnDrive(root, rel);
      if (!full) return new Response('Forbidden', { status: 403 });
      return serveFile(req, full);
    },
  });
  return { port: server.port ?? 0, token };
}

/** The path (after the token) at which a preview is streamed. */
export const previewPath = (key: string) => `${PREVIEW}${key}`;
