/**
 * The one MP3 encode: turns what yt-dlp downloaded (YouTube's opus/m4a,
 * already cut by SponsorBlock) into a file that plays well on small
 * USB MP3 players.
 *
 *  - Silence at the start/end trimmed (a song starts right away).
 *  - Even volume: EBU R128 loudness normalisation (ffmpeg `loudnorm`), so a
 *    quiet track doesn't follow a loud one mid-run.
 *  - 44.1 kHz, LAME VBR -V 0. `loudnorm` would otherwise output 48/192 kHz
 *    ("Use the -ar option… to explicitly set an output sample rate", ffmpeg
 *    docs); 44.1 kHz is what every player supports.
 *  - ID3v2.3 + ID3v1 tags with a few plain fields (players handle v2.3 far
 *    more reliably than ffmpeg's default v2.4; no chapters, no description).
 *  - Cover art at most 500 px wide as baseline JPEG (YouTube's is up to
 *    1280×720 and some players stutter on large embedded pictures).
 *
 * Silence trimming has to happen here, after the SponsorBlock cut: the cut
 * uses timestamps of the original video, and yt-dlp refuses to cut a file
 * whose length changed.
 *
 * Doing this ourselves instead of yt-dlp's -x/--embed-* keeps it to a single
 * lossy encode with every option under our control.
 */

import { join } from 'path';
import { existsSync, statSync } from 'fs';
import type { SoundOptions } from '../shared/types';
import { IS_WIN } from './paths';
import { runProcess, lastMeaningfulLine } from './proc';
import { AppError, cancelledError } from './errors';

export interface TrackMeta { title?: string; artist?: string; album?: string; year?: string }

/** Fields printed by yt-dlp (`--print after_move:UMMMETA %(.{…})j`). */
export const META_FIELDS = 'title,track,artist,artists,uploader,channel,album,release_year,upload_date';

/** Pick plain tag values from yt-dlp's metadata JSON (same preference as yt-dlp's own --embed-metadata). */
export function parseMeta(json: string): TrackMeta {
  let m: Record<string, unknown> = {};
  try { const v = JSON.parse(json); if (v && typeof v === 'object') m = v as Record<string, unknown>; } catch { /* no tags then */ }
  const s = (k: string) => (typeof m[k] === 'string' && (m[k] as string).trim() ? (m[k] as string).trim() : undefined);
  const artists = Array.isArray(m['artists']) ? (m['artists'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const uploader = (s('uploader') ?? s('channel'))?.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim() || undefined;
  const year = typeof m['release_year'] === 'number' ? String(m['release_year']) : s('upload_date')?.slice(0, 4);
  return {
    title: s('track') ?? s('title'),
    artist: s('artist') ?? (artists.length ? artists.join(', ') : undefined) ?? uploader,
    album: s('album'),
    year: year && /^\d{4}$/.test(year) ? year : undefined,
  };
}

/** The audio filter chain for the chosen options ('' = none). */
export function audioFilters(sound: SoundOptions): string {
  const f: string[] = [];
  if (sound.skipNonMusic) {
    // Leading silence: removed (keeps 0.1 s). Silence longer than 1.5 s is
    // shortened to ~1.5 s — at the end that trims the tail; a song is never
    // cut (stop_periods=-1 restarts output when sound returns).
    f.push('silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.1:stop_periods=-1:stop_duration=1.5:stop_threshold=-50dB');
  }
  // Single-pass loudnorm (dynamic mode). -14 LUFS is the level streaming
  // services play at; TP -1.5 dBTP leaves headroom so the MP3 encode doesn't clip.
  if (sound.evenVolume) f.push('loudnorm=I=-14:TP=-1.5:LRA=11');
  return f.join(',');
}

/** ffmpeg arguments for the encode (exported for tests). */
export function ffmpegArgs(src: string, thumb: string | null, out: string, meta: TrackMeta, sound: SoundOptions): string[] {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', src];
  if (thumb) args.push('-i', thumb);
  args.push('-map', '0:a:0');
  if (thumb) {
    // (No -frames:v 1: a frame limit on the picture ends the whole output
    // after the first audio packet. The image input has one frame anyway.)
    args.push('-map', '1:v:0', '-c:v', 'mjpeg', '-q:v', '3',
      '-vf', "scale='min(500,iw)':-2:flags=bicubic,format=yuvj420p",
      '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)');
  }
  const af = audioFilters(sound);
  if (af) args.push('-af', af);
  args.push('-c:a', 'libmp3lame', '-q:a', '0', '-ar', '44100');
  args.push('-map_metadata', '-1', '-map_chapters', '-1');
  for (const [k, v] of [['title', meta.title], ['artist', meta.artist], ['album', meta.album], ['date', meta.year]] as const) {
    if (v) args.push('-metadata', `${k}=${v}`);
  }
  args.push('-id3v2_version', '3', '-write_id3v1', '1', '-f', 'mp3', out);
  return args;
}

export function ffmpegExe(ffmpegDir: string, name: 'ffmpeg' | 'ffprobe' = 'ffmpeg'): string {
  return join(ffmpegDir, IS_WIN ? `${name}.exe` : name);
}

/** Playing time in seconds, or null if it can't be read. */
async function probeSeconds(ffmpegDir: string, file: string): Promise<number | null> {
  const exe = ffmpegExe(ffmpegDir, 'ffprobe');
  if (!existsSync(exe) || !existsSync(file)) return null;
  try {
    const r = await runProcess([exe, '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { timeoutMs: 30_000 });
    const n = parseFloat(r.stdout);
    return r.code === 0 && Number.isFinite(n) ? n : null;
  } catch { return null; }
}

// Windows: STATUS_DLL_NOT_FOUND / STATUS_ENTRYPOINT_NOT_FOUND — ffmpeg's
// shared DLLs were removed (antivirus) → reinstall, like a missing ffmpeg.
// (Reported unsigned or as a negative 32-bit value depending on the runtime.)
const BROKEN_EXE = new Set([0xC0000135, 0xC0000139, 0xC0000135 - 2 ** 32, 0xC0000139 - 2 ** 32, 127]);

/**
 * Encode `src` to `out` (an MP3). Retries once without the cover picture if
 * that was the problem — a song without art beats no song.
 */
export async function encodeMp3(opts: {
  ffmpegDir: string; src: string; thumb: string | null; out: string;
  meta: TrackMeta; sound: SoundOptions; signal: AbortSignal;
}): Promise<void> {
  const exe = ffmpegExe(opts.ffmpegDir);
  if (!existsSync(exe)) throw new AppError('tools-not-ready', 'The MP3 converter is still being set up. The song starts by itself when it’s ready.');
  const run = (thumb: string | null) => runProcess([exe, ...ffmpegArgs(opts.src, thumb, opts.out, opts.meta, opts.sound)], {
    signal: opts.signal,
    timeoutMs: 30 * 60_000, // a 3-hour mix on a slow CPU; normal songs take seconds
  });
  let res = await run(opts.thumb);
  if (opts.signal.aborted) throw cancelledError();
  if (res.code !== 0 && opts.thumb) {
    console.warn('[convert] encode with cover art failed, retrying without:', lastMeaningfulLine(res.stderrTail));
    res = await run(null);
    if (opts.signal.aborted) throw cancelledError();
  }
  if (res.code === 0) {
    // Guard against a silently truncated encode: trimming silence removes
    // seconds, never most of a song. (Skipped if ffprobe isn't there.)
    const [inSec, outSec] = await Promise.all([probeSeconds(opts.ffmpegDir, opts.src), probeSeconds(opts.ffmpegDir, opts.out)]);
    if (inSec !== null && outSec !== null && inSec > 20 && outSec < inSec * 0.5) {
      // A song that is mostly silence (e.g. a hidden track after minutes of
      // nothing) legitimately shrinks: encode it once more without trimming.
      if (opts.sound.skipNonMusic) {
        console.warn(`[convert] ${inSec}s → ${outSec}s after trimming silence; encoding again without trimming`);
        return encodeMp3({ ...opts, sound: { ...opts.sound, skipNonMusic: false } });
      }
      throw new AppError('internal', 'Couldn’t convert this song to MP3. The result was incomplete.', `in ${inSec}s, out ${outSec}s\n${res.stderrTail}`);
    }
    if (!existsSync(opts.out) || statSync(opts.out).size === 0) throw new AppError('internal', 'Couldn’t convert this song to MP3.', res.stderrTail);
    return;
  }
  if (BROKEN_EXE.has(res.code ?? -1)) {
    throw new AppError('tools-not-ready', 'The MP3 converter is damaged. It’s being reinstalled automatically.', res.stderrTail);
  }
  if (res.killed) throw new AppError('internal', 'Converting this song took too long, so it was stopped.', res.stderrTail);
  if (/No space left|ENOSPC/i.test(res.stderrTail)) {
    throw new AppError('internal', 'Your computer’s disk is full. Free up some space, then retry.', res.stderrTail, 'pc-disk-full');
  }
  throw new AppError('internal', 'Couldn’t convert this song to MP3.', res.stderrTail);
}
