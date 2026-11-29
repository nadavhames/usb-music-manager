/**
 * Filesystem locations used by the app.
 *
 *  DATA_DIR    – small user data (settings, backup list, queue). Kept at the
 *                original location so existing installs keep their history.
 *  LOCAL_DIR   – machine-local, non-roaming storage for big/disposable things:
 *    TOOLS_DIR   managed yt-dlp / ffmpeg / Node.js installs
 *    WORK_DIR    yt-dlp's scratch space (fragments, intermediate .webm, etc.)
 *    STAGING_DIR finished MP3s waiting to be copied to the USB stick
 *    CACHE_DIR   yt-dlp's cache (signature/nsig solutions — speeds up runs)
 *    LOG_DIR     app.log (see log.ts) and the output of elevated repair/format runs
 *
 * Everything heavy happens on the local disk. The USB stick only ever sees a
 * single sequential write per song (see usbWriter.ts).
 */

import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';

export const IS_WIN = process.platform === 'win32';
const APP = 'usb-music-manager';

/** The user's home folder. On Windows a HOME set by e.g. Git for Windows is not it. */
export const HOME_DIR = (IS_WIN ? process.env['USERPROFILE'] : undefined) ?? process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.';

export const DATA_DIR = IS_WIN
  ? join(process.env['APPDATA'] ?? join(HOME_DIR, 'AppData', 'Roaming'), APP)
  : join(process.env['XDG_DATA_HOME'] ?? join(HOME_DIR, '.local', 'share'), APP);

export const LOCAL_DIR = IS_WIN
  ? join(process.env['LOCALAPPDATA'] ?? join(HOME_DIR, 'AppData', 'Local'), APP)
  : join(process.env['XDG_CACHE_HOME'] ?? join(HOME_DIR, '.cache'), APP);

export const TOOLS_DIR   = join(LOCAL_DIR, 'tools');
export const WORK_DIR    = join(LOCAL_DIR, 'work');
export const STAGING_DIR = join(LOCAL_DIR, 'staging');
export const CACHE_DIR   = join(LOCAL_DIR, 'ytdlp-cache');
export const LOG_DIR     = join(LOCAL_DIR, 'logs');

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A standard folder in the user's home (Documents, Desktop), or home itself if it doesn't exist. */
export function userFolder(name: 'Documents' | 'Desktop'): string {
  const dir = join(HOME_DIR, name);
  return existsSync(dir) ? dir : HOME_DIR;
}
