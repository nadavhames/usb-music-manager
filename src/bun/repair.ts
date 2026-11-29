/**
 * USB repair — best effort, keeps the user's songs whenever possible.
 *
 * Order of operations (each step only if needed):
 *  1. File-system repair with the OS tool — Windows `chkdsk X: /f /x`
 *     (Linux: `fsck -a` via pkexec). Needs admin, so Windows shows ONE
 *     permission prompt. Lost data chains become FOUND.000\*.CHK files.
 *  2. Remove leftovers (partial downloads, intermediates, stray thumbnails).
 *  3. Recover song fragments from FOUND.000\*.CHK back into real .mp3 files.
 *  4. Queue fresh downloads of damaged songs that are in History; each one
 *     replaces its damaged file only once it is safely on the stick.
 *  Nothing here ever deletes audio.
 *  Last resort (separate, explicit user action): format + restore everything
 *  from History.
 */

import { rename, unlink, readdir, rmdir } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { join, basename } from 'path';
import type { RepairResult, UsbHealth } from '../shared/types';
import { IS_WIN, LOCAL_DIR, LOG_DIR, ensureDir } from './paths';
import { runPowerShell, runProcess } from './proc';
import { AppError } from './errors';
import type { DriveInternal } from './usb';
import { uniqueTarget } from './usbWriter';

// --------------------------------------------------------------------------
// Elevated commands (Windows)
// --------------------------------------------------------------------------

interface ElevatedResult { code: number; cancelled: boolean; log: string }

/** Win32 ERROR_CANCELLED: what the launcher exits with when the UAC prompt is declined. */
const ERROR_CANCELLED = 1223;

const encode = (script: string) => Buffer.from(script, 'utf16le').toString('base64');
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Run a PowerShell script as administrator (one UAC prompt), wait for it,
 * and return its exit code and captured output. -EncodedCommand avoids every
 * quoting problem with paths containing spaces or non-ASCII user names.
 */
/**
 * The elevated repair/format writes its process id here and removes it when
 * it ends. It runs outside the app's control (Windows starts it via the
 * permission prompt) and outlives the app if the app is closed: it is never
 * stopped halfway, because an interrupted chkdsk or format is what leaves a
 * USB unusable. This lets the next run see that it's still going.
 */
const ELEVATED_MARKER = join(LOCAL_DIR, 'elevated-running.pid');

/** Is a repair or format started earlier (possibly by an earlier run of the app) still running? */
export async function elevatedOperationRunning(): Promise<boolean> {
  if (!IS_WIN || !existsSync(ELEVATED_MARKER)) return false;
  const pid = parseInt(readFileSync(ELEVATED_MARKER, 'utf-8').replace(/^\uFEFF/, '').trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // tasklist sees the user's elevated processes too; a stale marker (crash, reboot) names a dead or other process.
    const r = await runProcess(['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeoutMs: 10_000, boost: false });
    return /"powershell\.exe"/i.test(r.stdout);
  } catch { return false; }
}

async function runElevatedPs(inner: string, timeoutMs: number): Promise<ElevatedResult> {
  const log = join(ensureDir(LOG_DIR), `elevated-${Date.now()}.log`);
  ensureDir(LOCAL_DIR);
  // umm_exit defaults to FAILURE: a script that dies early must never read as success.
  const innerScript = `$global:umm_exit = 1; $ErrorActionPreference='Stop'; ` +
    `Set-Content -LiteralPath ${psQuote(ELEVATED_MARKER)} -Value $PID -ErrorAction SilentlyContinue; ` +
    `& { try { ${inner} } catch { Write-Output ('ERROR: ' + $_.Exception.Message); $global:umm_exit = 1 } } *>&1 | ` +
    `Out-File -Encoding utf8 -FilePath ${psQuote(log)}; ` +
    `Remove-Item -LiteralPath ${psQuote(ELEVATED_MARKER)} -ErrorAction SilentlyContinue; exit $global:umm_exit`;
  const outer =
    `try { $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -PassThru -Wait ` +
    `-ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encode(innerScript)}'; exit $p.ExitCode } ` +
    `catch { Write-Output $_.Exception.Message; exit ${ERROR_CANCELLED} }`;
  const res = await runPowerShell(outer, timeoutMs);
  let text = '';
  try { text = readFileSync(log, 'utf-8'); } catch { /* not written */ }
  const cancelled = res.code === ERROR_CANCELLED || /canceled by the user|cancelled by the user/i.test(res.stdout + res.stderrTail);
  return { code: res.code, cancelled, log: text || res.stdout || res.stderrTail };
}

/** Linux: run a root tool (via pkexec) on the unmounted device, then mount it again whatever happened. */
async function whileUnmounted(device: string, cmd: string[], timeoutMs: number) {
  await runProcess(['udisksctl', 'unmount', '-b', device], { timeoutMs: 30_000 });
  try {
    return await runProcess(['pkexec', ...cmd], { timeoutMs });
  } finally {
    await runProcess(['udisksctl', 'mount', '-b', device], { timeoutMs: 30_000 }).catch(() => {});
  }
}
/** pkexec: 126 = the password prompt was dismissed, 127 = not authorised (or pkexec itself failed). */
const pkexecDeclined = (code: number) => code === 126 || code === 127;

async function fileSystemRepair(drive: DriveInternal): Promise<{ ok: boolean; cancelled: boolean; detail: string }> {
  if (IS_WIN) {
    const letter = drive.path.slice(0, 2); // "E:"
    // /f fix errors, /x dismount first. Answer "Y" to "convert lost chains
    // to files?" so lost song data is saved as FOUND.000\*.CHK.
    const r = await runElevatedPs(
      `$ErrorActionPreference='Continue'; $a = 'Y','Y','Y' | & chkdsk.exe ${letter} /f /x; $a; $global:umm_exit = $LASTEXITCODE`,
      45 * 60_000,
    );
    if (r.cancelled) return { ok: false, cancelled: true, detail: r.log };
    // chkdsk: 0 = no errors, 1 = errors fixed, 2 = cleanup done, 3 = could not check/fix
    const unsupported = /not available for RAW|cannot open volume|unable to determine the volume|RAW file system/i.test(r.log);
    return { ok: r.code >= 0 && r.code <= 2 && !unsupported, cancelled: false, detail: r.log };
  }
  if (!drive.device) return { ok: false, cancelled: false, detail: 'Unknown device' };
  const r = await whileUnmounted(drive.device, ['fsck', '-a', drive.device], 45 * 60_000);
  if (pkexecDeclined(r.code)) return { ok: false, cancelled: true, detail: r.stderrTail };
  // fsck: 0 ok, 1 errors corrected
  return { ok: r.code <= 1, cancelled: false, detail: r.stdout + r.stderrTail };
}

// --------------------------------------------------------------------------
// Repair
// --------------------------------------------------------------------------

export interface RepairDeps {
  setStep: (step: string) => void;
  /** Re-detect the drive after the OS repair (letter/serial may change). */
  redetect: () => Promise<{ state: 'readable'; drive: DriveInternal } | { state: 'unreadable'; drive: DriveInternal } | { state: 'absent' }>;
  /** Re-run the health check on the (possibly repaired) drive. */
  recheck: (drive: DriveInternal) => Promise<UsbHealth>;
  /** Queue fresh downloads that replace damaged files once safely copied. */
  requeueReplacements: (items: { historyId: string; replaceRelPath: string }[], driveId: string) => number;
}

export async function repairUsb(drive: DriveInternal, health: UsbHealth, deps: RepairDeps): Promise<RepairResult> {
  const done: string[] = [];
  let partial: string | undefined;
  let d: DriveInternal = drive;
  let h = health;

  // 1. File system
  if (h.state === 'unreadable' || h.fsErrors) {
    deps.setStep('Fixing the USB’s file system (Windows asks for permission)…');
    const fs = await fileSystemRepair(d);
    if (fs.cancelled) {
      return { success: false, cancelled: true, summary: 'Repair needs your permission. Choose Repair USB again, then “Yes” when Windows asks.' };
    }
    const after = await deps.redetect();
    if (after.state === 'absent') {
      throw new AppError('usb-absent', 'The USB was unplugged during the repair. Plug it back in and the app checks it again.');
    }
    if (after.state === 'unreadable') {
      return {
        success: false, needsFormat: true,
        summary: 'Windows couldn’t repair this USB’s file system, so its songs can’t be read. ' +
          'Formatting makes it usable again, but erases everything on it.',
      };
    }
    d = after.drive;
    if (fs.ok) done.push('fixed file-system errors');
    else partial = 'Windows couldn’t fix every error. If problems remain, copy anything important off the USB.';
    deps.setStep('Checking songs…');
    h = await deps.recheck(d);
  }

  const root = d.path;

  // 2. Leftovers
  if (h.junk.length) {
    deps.setStep('Removing leftover temporary files…');
    let n = 0;
    for (const name of h.junk) {
      if (/[\\/]/.test(name)) continue; // junk is always a root-level file name
      try { await unlink(join(root, name)); n++; } catch { /* ignore */ }
    }
    if (n) done.push(`removed ${n} leftover file${n === 1 ? '' : 's'}`);
  }

  // 3. Recover fragments chkdsk saved
  if (h.recoverable.length) {
    deps.setStep('Recovering song fragments…');
    let n = 0;
    for (const rel of h.recoverable) {
      try {
        const target = await uniqueTarget(root, `Recovered song ${String(n + 1).padStart(2, '0')}`);
        await rename(join(root, rel), join(root, target));
        n++;
      } catch { /* ignore */ }
    }
    // Remove now-empty FOUND.xxx folders.
    for (const dir of new Set(h.recoverable.filter(r => r.includes('/')).map(r => r.split('/')[0]!))) {
      try { if (!(await readdir(join(root, dir))).length) await rmdir(join(root, dir)); } catch { /* ignore */ }
    }
    if (n) done.push(`recovered ${n} song fragment${n === 1 ? '' : 's'} (named “Recovered song …”)`);
  }

  // 4. Replace damaged songs we can re-download. Nothing is deleted here:
  //    each fresh copy replaces its damaged file only after it is fully
  //    written and verified on the stick (see copyToUsb replaceRelPath), so
  //    a song whose video has disappeared from YouTube is never lost.
  const replaceable = h.damaged.filter(x => x.historyId);
  if (replaceable.length) {
    deps.setStep('Adding fresh copies of damaged songs…');
    const n = deps.requeueReplacements(replaceable.map(x => ({ historyId: x.historyId!, replaceRelPath: x.relPath })), d.id);
    if (n) done.push(`downloading fresh copies of ${n} damaged song${n === 1 ? '' : 's'}, which replace the damaged files automatically`);
  }

  const notFixable = h.damaged.filter(x => !x.historyId);
  let summary = done.length ? `Repaired: ${done.join(', ')}.` : partial ? '' : 'Nothing needed fixing.';
  if (partial) summary = `${summary} ${partial}`.trim();
  if (notFixable.length) {
    summary += ` ${notFixable.length} damaged song${notFixable.length === 1 ? ' isn’t' : 's aren’t'} in your History, so ` +
      `${notFixable.length === 1 ? 'it was' : 'they were'} left as is: ${notFixable.slice(0, 3).map(x => basename(x.relPath)).join(', ')}${notFixable.length > 3 ? '…' : ''}.`;
  }
  return { success: !partial, summary, requeued: replaceable.length };
}

// --------------------------------------------------------------------------
// Format (last resort, explicit confirmation in the UI)
// --------------------------------------------------------------------------

export async function formatUsb(drive: DriveInternal, label: string): Promise<{ ok: boolean; cancelled: boolean; detail: string }> {
  const safeLabel = (label.replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, 11) || 'MUSIC').toUpperCase();
  if (IS_WIN) {
    const letter = drive.path[0]!;
    // FAT32 for car-stereo compatibility; Windows can only make FAT32 up to 32 GB, use exFAT above that.
    const r = await runElevatedPs(
      `$size = (Get-Partition -DriveLetter ${letter}).Size; ` +
      `$fs = if ($size -le 32GB) { 'FAT32' } else { 'exFAT' }; ` +
      `Format-Volume -DriveLetter ${letter} -FileSystem $fs -NewFileSystemLabel ${psQuote(safeLabel)} -Force -Confirm:$false | Out-Null; ` +
      `$global:umm_exit = 0`,
      30 * 60_000,
    );
    return { ok: r.code === 0 && !r.cancelled, cancelled: r.cancelled, detail: r.log };
  }
  if (!drive.device) return { ok: false, cancelled: false, detail: 'Unknown device' };
  const r = await whileUnmounted(drive.device, ['mkfs.vfat', '-F', '32', '-n', safeLabel, drive.device], 30 * 60_000);
  return { ok: r.code === 0, cancelled: pkexecDeclined(r.code), detail: r.stderrTail };
}
