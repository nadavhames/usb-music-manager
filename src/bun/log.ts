/**
 * File logging. Everything written with console.* also goes to
 * %LOCALAPPDATA%\usb-music-manager\logs\app.log, so a problem on someone's
 * PC can be diagnosed afterwards (Settings → "Open logs folder").
 *
 * Cheap: lines are buffered and appended once a second (one write, not one
 * per line); the file rotates at 1 MB, keeping one previous file.
 * Must be the first import of the app so nothing logs before it is set up.
 */

import { appendFileSync, renameSync, statSync, mkdirSync } from 'fs';
import { join } from 'path';
import { LOCAL_DIR } from './paths';

export const LOG_DIR = join(LOCAL_DIR, 'logs');
const LOG_FILE = join(LOG_DIR, 'app.log');
const MAX_BYTES = 1024 * 1024;

let buffer: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function fmt(arg: unknown): string {
  if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
  if (typeof arg === 'string') return arg;
  try { return JSON.stringify(arg); } catch { return String(arg); }
}

export function flushLog(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  if (!buffer.length) return;
  const text = buffer.join('');
  buffer = [];
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try { if (statSync(LOG_FILE).size > MAX_BYTES) renameSync(LOG_FILE, join(LOG_DIR, 'app.1.log')); } catch { /* new file */ }
    appendFileSync(LOG_FILE, text, 'utf-8');
  } catch { /* logging must never break the app */ }
}

function capture(level: string, original: (...a: unknown[]) => void) {
  return (...args: unknown[]) => {
    original(...args);
    buffer.push(`${new Date().toISOString()} ${level} ${args.map(fmt).join(' ')}\n`);
    if (buffer.length > 500) flushLog();
    else if (!timer) timer = setTimeout(flushLog, 1000);
  };
}

console.log = capture('INFO ', console.log.bind(console));
console.warn = capture('WARN ', console.warn.bind(console));
console.error = capture('ERROR', console.error.bind(console));

process.on('exit', flushLog);
console.log(`[main] starting (pid ${process.pid}, ${process.platform} ${process.arch})`);
