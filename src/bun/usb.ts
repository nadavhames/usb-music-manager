/**
 * USB drive detection and audio-file scanning.
 *
 * Windows: direct kernel32 calls through bun:ffi (GetLogicalDrives,
 *   GetDriveTypeW, GetDiskFreeSpaceExW, GetVolumeInformationW). Each poll
 *   costs microseconds. The old code spawned `wmic` every 4 s — that is a
 *   process launch + WMI provider host spin-up (hundreds of ms of CPU on a
 *   slow PC), and wmic is removed from current Windows 11 builds anyway.
 *   PowerShell/CIM is kept only as a fallback if FFI is unavailable.
 * Linux: `lsblk` (cheap) — the app is primarily built for Windows.
 *
 * Scanning the stick is the expensive part, so it only happens when
 * something actually changed (different drive, free space changed, our own
 * write/delete, or the user pressed refresh) — never on a timer — and it is
 * fully async so it never blocks the main process.
 */

import { readdir, stat } from 'fs/promises';
import { join, extname, basename, relative, sep } from 'path';
import type { DriveInfo, Song } from '../shared/types';
import { IS_WIN } from './paths';
import { runPowerShell, runProcess } from './proc';
import { errnoCode } from './errors';
import { kernel32, queryDevice, hasMedia, wstr, fromW, type Kernel32 } from './winapi';

export const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.wav', '.ogg', '.m4a', '.aac', '.wma', '.opus']);
const SKIP_DIRS = new Set(['system volume information', '$recycle.bin', 'recycler', 'lost+found', '.trashes', '.spotlight-v100', '.fseventsd']);
const MAX_DEPTH = 6;
const MAX_SONGS = 20_000;

/** Internal drive info with fields the UI does not need. */
export interface DriveInternal extends DriveInfo {
  device?: string;     // Linux block device, for eject
  fixedDisk?: boolean; // reports as a fixed disk (USB HDD/SSD) rather than a removable stick
}

// --------------------------------------------------------------------------
// Windows via FFI
// --------------------------------------------------------------------------

const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const ERROR_NOT_READY = 21;              // empty card-reader slot / no media
const ERROR_UNRECOGNIZED_VOLUME = 1005;  // no file system Windows knows (Mac, Linux, BitLocker…)
const FILE_READ_ONLY_VOLUME = 0x00080000;

function detectWindowsFfi(k: Kernel32): DriveInternal[] {
  const mask = k.GetLogicalDrives();
  const sysLetter = (process.env['SystemDrive'] ?? 'C:')[0]!.toUpperCase();
  const drives: DriveInternal[] = [];
  for (let i = 2; i < 26; i++) { // skip A: and B: (floppy — probing them is slow)
    if (!(mask & (1 << i))) continue;
    const letter = String.fromCharCode(65 + i);
    const root = `${letter}:\\`;
    const rootW = wstr(root);
    const type = k.GetDriveTypeW(rootW);

    let model = '';
    if (type === DRIVE_FIXED) {
      // Many USB sticks/SSDs report as fixed disks — the old version missed
      // them entirely. Accept fixed volumes only if they sit on the USB bus.
      if (letter === sysLetter) continue;
      const dev = queryDevice(k, letter);
      if (!dev?.busUsb) continue;
      model = dev.model;
    } else if (type !== DRIVE_REMOVABLE) {
      continue;
    }

    const avail = new Uint8Array(8), total = new Uint8Array(8), free = new Uint8Array(8);
    const label = new Uint8Array(522), fs = new Uint8Array(522), serial = new Uint8Array(4);
    const maxComp = new Uint8Array(4), flags = new Uint8Array(4);
    const okVol = k.GetVolumeInformationW(rootW, label, 261, serial, maxComp, flags, fs, 261);
    const volErr = okVol ? 0 : k.GetLastError();
    const okSpace = okVol ? k.GetDiskFreeSpaceExW(rootW, avail, total, free) : 0;
    const totalBytes = okSpace ? Number(new DataView(total.buffer).getBigUint64(0, true)) : 0;

    if (!okVol || !okSpace || !totalBytes) {
      // Empty card-reader slot vs. a stick Windows can't read: ask the device.
      if (volErr === ERROR_NOT_READY || !hasMedia(k, letter)) continue;
      if (!model) model = queryDevice(k, letter)?.model ?? '';
      console.warn(`[usb] ${root} present but unreadable (Windows error ${volErr})`);
      // A stick is there but Windows can't read its file system (RAW / corrupt).
      // Show it instead of hiding it, so it can be repaired.
      drives.push({
        id: `letter-${letter}`, path: root, label: model || 'USB drive', fsType: 'RAW',
        totalBytes: 0, freeBytes: 0, readable: false,
        problem: volErr === ERROR_UNRECOGNIZED_VOLUME
          ? 'Windows doesn’t recognise the format of this drive. If it came from a Mac or Linux computer, or is encrypted (BitLocker), it isn’t damaged — don’t repair or format it here.'
          : 'Windows can’t read this USB stick — its file system looks damaged.',
        fixedDisk: type === DRIVE_FIXED,
      });
      continue;
    }

    const serialHex = new DataView(serial.buffer).getUint32(0, true).toString(16).padStart(8, '0');
    drives.push({
      id: `vol-${serialHex}`,
      path: root,
      label: fromW(label) || model,
      fsType: fromW(fs),
      totalBytes,
      freeBytes: Number(new DataView(avail.buffer).getBigUint64(0, true)),
      readable: true,
      // Lock switch on the stick, or a read-only file system.
      readOnly: (new DataView(flags.buffer).getUint32(0, true) & FILE_READ_ONLY_VOLUME) !== 0,
      fixedDisk: type === DRIVE_FIXED,
    });
  }
  return drives;
}

async function detectWindowsPowershell(): Promise<DriveInternal[]> {
  const script = 'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=2" | ' +
    'Select-Object DeviceID,FreeSpace,Size,VolumeSerialNumber,VolumeName,FileSystem | ConvertTo-Json -Compress';
  const res = await runPowerShell(script, 20_000);
  if (res.code !== 0) throw new Error(`PowerShell drive query failed: ${res.stderrTail.slice(-200)}`);
  if (!res.stdout.trim()) return [];
  const raw = JSON.parse(res.stdout) as unknown;
  const rows = (Array.isArray(raw) ? raw : [raw]) as Record<string, unknown>[];
  return rows
    .filter(r => Number(r['Size']) > 0)
    .map(r => ({
      id: r['VolumeSerialNumber'] ? `vol-${String(r['VolumeSerialNumber']).toLowerCase()}` : `letter-${String(r['DeviceID'])[0]}`,
      path: `${r['DeviceID']}\\`,
      label: String(r['VolumeName'] ?? ''),
      fsType: String(r['FileSystem'] ?? ''),
      totalBytes: Number(r['Size']),
      freeBytes: Number(r['FreeSpace']),
      readable: true,
    }));
}

// --------------------------------------------------------------------------
// Linux via lsblk
// --------------------------------------------------------------------------

interface LsblkDev {
  name?: string; path?: string; pkname?: string | null;
  hotplug?: boolean | string; rm?: boolean | string;
  mountpoint?: string | null; mountpoints?: (string | null)[];
  fsavail?: number | string | null; fssize?: number | string | null;
  uuid?: string | null; label?: string | null; fstype?: string | null;
  children?: LsblkDev[];
}

async function detectLinux(): Promise<DriveInternal[]> {
  const res = await runProcess(
    ['lsblk', '-J', '-b', '-o', 'NAME,PATH,PKNAME,HOTPLUG,RM,MOUNTPOINT,FSAVAIL,FSSIZE,UUID,LABEL,FSTYPE'],
    { timeoutMs: 10_000, boost: false },
  );
  if (res.code !== 0) throw new Error(`lsblk failed: ${res.stderrTail.slice(-200)}`);
  const data = JSON.parse(res.stdout) as { blockdevices?: LsblkDev[] };
  const yes = (v: unknown) => v === true || v === '1' || v === 1;
  const out: DriveInternal[] = [];

  const walk = (devs: LsblkDev[], parentRemovable: boolean) => {
    for (const d of devs) {
      const removable = parentRemovable || yes(d.hotplug) || yes(d.rm);
      const mount = d.mountpoint ?? d.mountpoints?.find(Boolean) ?? null;
      const total = Number(d.fssize ?? 0);
      if (removable && mount && total > 0 && mount !== '/' && !mount.startsWith('/boot')) {
        out.push({
          id: d.uuid ? `uuid-${d.uuid}` : `dev-${d.name}`,
          path: mount,
          label: d.label ?? '',
          fsType: d.fstype ?? '',
          totalBytes: total,
          freeBytes: Number(d.fsavail ?? 0),
          device: d.path ?? (d.name ? `/dev/${d.name}` : undefined),
          readable: true,
        });
      }
      if (d.children) walk(d.children, removable);
    }
  };
  walk(data.blockdevices ?? [], false);
  return out;
}

// --------------------------------------------------------------------------
// Public: detection
// --------------------------------------------------------------------------

/**
 * All attached USB drives, or `null` if detection itself failed (callers
 * must not mistake a failed probe for "the stick was removed").
 */
export async function detectDrives(): Promise<DriveInternal[] | null> {
  try {
    if (IS_WIN) {
      const k = await kernel32();
      return k ? detectWindowsFfi(k) : await detectWindowsPowershell();
    }
    return await detectLinux();
  } catch (e) {
    console.error('[usb] detection error:', e);
    return null;
  }
}

/** True if detection is cheap enough to poll often. */
export async function fastDetection(): Promise<boolean> {
  return !IS_WIN || (await kernel32()) !== null;
}

// --------------------------------------------------------------------------
// Public: scanning
// --------------------------------------------------------------------------

/** Read errors that indicate file-system damage. Permission-restricted folders (EACCES/EPERM on an NTFS drive) don't. */
function countError(stats: { errors: number }, e: unknown): void {
  const code = errnoCode(e);
  if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOENT') stats.errors++;
}

export async function scanAudioFiles(root: string, stats: { errors: number } = { errors: 0 }): Promise<Song[]> {
  const songs: Song[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (songs.length >= MAX_SONGS) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) { countError(stats, e); return; }

    const files: string[] = [];
    const dirs: string[] = [];
    for (const e of entries) {
      const name = e.name;
      if (name.startsWith('.') || name.startsWith('._')) continue; // macOS junk, our partials
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.has(name.toLowerCase())) dirs.push(join(dir, name));
      } else if (e.isFile() && AUDIO_EXTENSIONS.has(extname(name).toLowerCase())) {
        files.push(join(dir, name));
      }
    }

    // stat() with bounded concurrency: fast on SSD, gentle on slow USB 2.0 sticks.
    const CONC = 8;
    for (let i = 0; i < files.length && songs.length < MAX_SONGS; i += CONC) {
      const batch = await Promise.all(files.slice(i, i + CONC).map(async f => {
        try { const st = await stat(f); return { f, size: st.size, mtimeMs: st.mtimeMs }; } catch (e) { countError(stats, e); return null; }
      }));
      for (const b of batch) {
        if (!b) continue;
        const filename = basename(b.f);
        const relPath = relative(root, b.f).split(sep).join('/');
        songs.push({ id: relPath, filename, relPath, size: b.size, mtimeMs: b.mtimeMs, title: basename(filename, extname(filename)) });
      }
    }
    for (const d of dirs) await walk(d, depth + 1);
  };

  await walk(root, 0);
  return songs;
}
