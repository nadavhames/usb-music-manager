// Plain-language formatting and the file-name rules shared with the main process.

export function plural(n: number, word: string): string { return `${n} ${word}${n === 1 ? '' : 's'}`; }

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function ago(ts?: number): string {
  if (!ts) return 'never';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${plural(Math.round(s / 3600), 'hour')} ago`;
  return `${plural(Math.round(s / 86400), 'day')} ago`;
}

export function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/** The 11-character YouTube id of a link (or the trimmed text if it has none). */
export function videoKey(url: string): string {
  const m = url.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1]! : url.trim();
}

/** Same rules as the main process (usbWriter.sanitizeFilename). */
export function safeName(t: string): string {
  return t.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ')
    .trim().slice(0, 120).replace(/[. ]+$/g, '').replace(/^[. ]+/g, '') || 'Untitled';
}

/** How the previous version (v0.0.x) named files (health.legacySanitize). */
export function legacyName(t: string): string { return t.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200); }
