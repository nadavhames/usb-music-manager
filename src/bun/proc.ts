/**
 * Child-process helper.
 *
 * Fixes three problems the old code had:
 *  1. stderr was only read after the process exited. yt-dlp writes a lot to
 *     stderr; once the OS pipe buffer (~64 KB) filled up, yt-dlp blocked
 *     forever and the download "hung" at some percentage.
 *  2. cancelling killed only yt-dlp, leaving its ffmpeg child running (and on
 *     the old design, still writing to the USB stick). We kill the whole tree.
 *  3. no timeouts — a stuck process stayed around until the app was closed.
 *
 * Also hides console windows on Windows (the app is a GUI process; every
 * yt-dlp spawn would otherwise flash a black console window).
 */

import { IS_WIN } from './paths';
import { boostPid, descendantPids } from './winapi';

export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Kill if no output at all arrives for this long (stall detection). */
  idleTimeoutMs?: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Keep at most this many chars of stdout (default 8 MB). */
  maxStdout?: number;
  /**
   * Raise this process (and, every few seconds, any processes it starts —
   * ffmpeg, node) to Above Normal priority on Windows.
   */
  boost?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderrTail: string;
  killed: boolean;
}

export class ProcessError extends Error {
  constructor(message: string, readonly code: number, readonly stderrTail: string) {
    super(message);
  }
}

export async function runProcess(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    windowsHide: true,
  });

  const boostTimers: ReturnType<typeof setInterval>[] = [];
  if (IS_WIN && opts.boost !== false) {
    boostPid(proc.pid);
    // Windows doesn't pass ABOVE_NORMAL down to grandchildren; catch them.
    boostTimers.push(setInterval(() => { for (const p of descendantPids(proc.pid)) boostPid(p); }, 3000));
  }

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    killTree(proc.pid, () => proc.kill());
  };

  const onAbort = () => kill();
  if (opts.signal?.aborted) kill();
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  const timers: ReturnType<typeof setTimeout>[] = [];
  if (opts.timeoutMs) timers.push(setTimeout(kill, opts.timeoutMs));

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const bump = () => {
    if (!opts.idleTimeoutMs) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(kill, opts.idleTimeoutMs);
  };
  bump();

  const maxStdout = opts.maxStdout ?? 8 * 1024 * 1024;
  let stdout = '';
  let stderrTail = '';

  const pump = async (
    stream: ReadableStream<Uint8Array>,
    onLine: ((l: string) => void) | undefined,
    sink: (chunk: string) => void,
  ) => {
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of chunks(stream)) {
      bump();
      const text = decoder.decode(chunk, { stream: true });
      sink(text);
      if (onLine) {
        buf += text;
        // yt-dlp uses \r for in-place progress when not given --newline
        const lines = buf.split(/\r\n|\n|\r/);
        buf = lines.pop() ?? '';
        for (const l of lines) if (l) onLine(l);
      }
    }
    if (onLine && buf) onLine(buf);
  };

  try {
    await Promise.all([
      pump(proc.stdout, opts.onStdoutLine, t => { if (stdout.length < maxStdout) stdout += t; }),
      pump(proc.stderr, opts.onStderrLine, t => { stderrTail = (stderrTail + t).slice(-8000); }),
    ]);
    const code = await proc.exited;
    return { code, stdout, stderrTail, killed };
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const t of boostTimers) clearInterval(t);
    if (idleTimer) clearTimeout(idleTimer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** Iterate a ReadableStream (typed explicitly; DOM lib typings lack asyncIterator). */
export async function* chunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Run and throw a ProcessError on non-zero exit. */
export async function runChecked(cmd: string[], opts: RunOptions = {}): Promise<RunResult> {
  const res = await runProcess(cmd, opts);
  if (res.code !== 0 || res.killed) {
    const msg = lastMeaningfulLine(res.stderrTail) || `${cmd[0]} exited with code ${res.code}`;
    throw new ProcessError(res.killed ? 'Cancelled' : msg, res.code, res.stderrTail);
  }
  return res;
}

export function lastMeaningfulLine(text: string): string {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const err = [...lines].reverse().find(l => /^ERROR[:\s]/i.test(l));
  return (err ?? lines[lines.length - 1] ?? '').slice(0, 500);
}

function killTree(pid: number, fallback: () => void): void {
  try {
    if (IS_WIN) {
      // /T kills the child ffmpeg too; /F because yt-dlp ignores WM_CLOSE.
      const tk = Bun.spawn(['taskkill', '/PID', String(pid), '/T', '/F'], {
        stdout: 'ignore', stderr: 'ignore', stdin: 'ignore', windowsHide: true,
      });
      // If taskkill failed for any reason, at least kill the direct child.
      void tk.exited.then(() => { try { fallback(); } catch { /* already gone */ } });
    } else {
      Bun.spawn(['pkill', '-TERM', '-P', String(pid)], { stdout: 'ignore', stderr: 'ignore' });
      fallback();
    }
  } catch {
    fallback();
  }
}

/** Locate an executable on PATH without spawning `where`/`which`. */
export function findOnPath(names: string[]): string | null {
  for (const n of names) {
    const p = Bun.which(n);
    if (p) return p;
  }
  return null;
}
