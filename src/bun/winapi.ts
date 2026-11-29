/**
 * Thin kernel32 bindings via bun:ffi (Windows only). No admin rights needed
 * for anything in here.
 *
 *  - Drive enumeration / free space / volume info (replaces spawning wmic).
 *  - USB bus detection (IOCTL_STORAGE_QUERY_PROPERTY) so USB sticks and SSDs
 *    that report themselves as "fixed disks" are still found.
 *  - Process priority (SetPriorityClass) and power-throttling opt-out
 *    (SetProcessInformation) for the app and its yt-dlp/ffmpeg children.
 */

import { IS_WIN } from './paths';

export interface Kernel32 {
  GetLogicalDrives(): number;
  GetDriveTypeW(root: Uint8Array): number;
  GetDiskFreeSpaceExW(root: Uint8Array, avail: Uint8Array, total: Uint8Array, free: Uint8Array): number;
  GetVolumeInformationW(root: Uint8Array, label: Uint8Array, labelLen: number, serial: Uint8Array,
    maxComp: Uint8Array, flags: Uint8Array, fs: Uint8Array, fsLen: number): number;
  GetLastError(): number;
  SetErrorMode(mode: number): number;
  CreateFileW(name: Uint8Array, access: number, share: number, sec: null, disp: number, flags: number, tmpl: null): number | null;
  DeviceIoControl(h: number, code: number, inBuf: Uint8Array, inLen: number, outBuf: Uint8Array, outLen: number, ret: Uint8Array, ov: null): number;
  CloseHandle(h: number): number;
  OpenProcess(access: number, inherit: number, pid: number): number | null;
  SetPriorityClass(h: number, cls: number): number;
  SetProcessInformation(h: number, infoClass: number, info: Uint8Array, len: number): number;
  CreateJobObjectW(attrs: null, name: null): number | null;
  SetInformationJobObject(job: number, infoClass: number, info: Uint8Array, len: number): number;
  AssignProcessToJobObject(job: number, proc: number): number;
  CreateToolhelp32Snapshot(flags: number, pid: number): number | null;
  Process32FirstW(h: number, entry: Uint8Array): number;
  Process32NextW(h: number, entry: Uint8Array): number;
}

let lib: Kernel32 | null | undefined;

export async function kernel32(): Promise<Kernel32 | null> {
  if (lib !== undefined) return lib;
  if (!IS_WIN) return (lib = null);
  try {
    const { dlopen, FFIType: T } = await import('bun:ffi');
    const l = dlopen('kernel32.dll', {
      GetLogicalDrives:      { args: [], returns: T.u32 },
      GetDriveTypeW:         { args: [T.ptr], returns: T.u32 },
      GetDiskFreeSpaceExW:   { args: [T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
      GetVolumeInformationW: { args: [T.ptr, T.ptr, T.u32, T.ptr, T.ptr, T.ptr, T.ptr, T.u32], returns: T.i32 },
      GetLastError:          { args: [], returns: T.u32 },
      SetErrorMode:          { args: [T.u32], returns: T.u32 },
      CreateFileW:           { args: [T.ptr, T.u32, T.u32, T.ptr, T.u32, T.u32, T.ptr], returns: T.ptr },
      DeviceIoControl:       { args: [T.ptr, T.u32, T.ptr, T.u32, T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
      CloseHandle:           { args: [T.ptr], returns: T.i32 },
      OpenProcess:           { args: [T.u32, T.i32, T.u32], returns: T.ptr },
      SetPriorityClass:      { args: [T.ptr, T.u32], returns: T.i32 },
      SetProcessInformation: { args: [T.ptr, T.i32, T.ptr, T.u32], returns: T.i32 },
      CreateJobObjectW:      { args: [T.ptr, T.ptr], returns: T.ptr },
      SetInformationJobObject: { args: [T.ptr, T.i32, T.ptr, T.u32], returns: T.i32 },
      AssignProcessToJobObject: { args: [T.ptr, T.ptr], returns: T.i32 },
      CreateToolhelp32Snapshot: { args: [T.u32, T.u32], returns: T.ptr },
      Process32FirstW:       { args: [T.ptr, T.ptr], returns: T.i32 },
      Process32NextW:        { args: [T.ptr, T.ptr], returns: T.i32 },
    });
    // Never pop "There is no disk in the drive" dialogs while probing empty
    // card-reader slots. SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX
    l.symbols.SetErrorMode(0x0001 | 0x8000);
    lib = l.symbols as unknown as Kernel32;
  } catch (e) {
    console.error('[winapi] FFI unavailable:', e);
    lib = null;
  }
  return lib;
}

export const wstr = (s: string) => new Uint8Array(Buffer.from(s + '\0', 'utf16le'));
export const fromW = (b: Uint8Array) => Buffer.from(b).toString('utf16le').replace(/\0.*$/s, '');

const isBadHandle = (h: number | null) => !h || h === -1 || h >= 2 ** 64 - 4096;

// --------------------------------------------------------------------------
// Bus type
// --------------------------------------------------------------------------

export interface DeviceInfo { busUsb: boolean; removableMedia: boolean; model: string }

const busCache = new Map<string, { info: DeviceInfo | null; at: number }>();

/** Ask the storage driver what bus the volume sits on (no admin needed). */
export function queryDevice(k: Kernel32, letter: string): DeviceInfo | null {
  const hit = busCache.get(letter);
  if (hit && Date.now() - hit.at < 30_000) return hit.info;

  let info: DeviceInfo | null = null;
  // Desired access 0 = query only; works for standard users.
  const h = k.CreateFileW(wstr(`\\\\.\\${letter}:`), 0, 0x1 | 0x2, null, 3 /* OPEN_EXISTING */, 0, null);
  if (!isBadHandle(h)) {
    try {
      const query = new Uint8Array(12);              // StorageDeviceProperty, PropertyStandardQuery
      const out = new Uint8Array(1024);
      const ret = new Uint8Array(4);
      if (k.DeviceIoControl(h!, 0x002d1400 /* IOCTL_STORAGE_QUERY_PROPERTY */, query, 12, out, out.length, ret, null)) {
        const dv = new DataView(out.buffer);
        const str = (off: number) => {
          if (!off || off >= out.length) return '';
          let end = off;
          while (end < out.length && out[end] !== 0) end++;
          return Buffer.from(out.subarray(off, end)).toString('latin1').trim();
        };
        info = {
          removableMedia: out[10] !== 0,
          busUsb: dv.getUint32(28, true) === 7, // BusTypeUsb
          model: [str(dv.getUint32(12, true)), str(dv.getUint32(16, true))].filter(Boolean).join(' '),
        };
      }
    } finally {
      k.CloseHandle(h!);
    }
  }
  busCache.set(letter, { info, at: Date.now() });
  return info;
}

/**
 * Is there a medium in the drive? (IOCTL_STORAGE_CHECK_VERIFY2, no admin.)
 * Lets us tell an empty card-reader slot from a stick whose file system is
 * broken without trusting GetLastError across FFI calls.
 */
export function hasMedia(k: Kernel32, letter: string): boolean {
  const h = k.CreateFileW(wstr(`\\\\.\\${letter}:`), 0x80 /* FILE_READ_ATTRIBUTES */, 0x1 | 0x2, null, 3, 0, null);
  if (isBadHandle(h)) return false;
  try {
    const ret = new Uint8Array(4);
    return k.DeviceIoControl(h!, 0x002d0800 /* IOCTL_STORAGE_CHECK_VERIFY2 */, new Uint8Array(1), 0, new Uint8Array(1), 0, ret, null) !== 0;
  } finally {
    k.CloseHandle(h!);
  }
}

// --------------------------------------------------------------------------
// Priority
// --------------------------------------------------------------------------

/**
 * ABOVE_NORMAL — deliberately not HIGH or REALTIME. On a slow PC those
 * starve Windows' own input, audio and USB-storage threads, which makes
 * everything (including our USB writes) *less* smooth.
 */
const ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000;
const PROCESS_SET_INFORMATION = 0x0200;

export async function boostSelf(): Promise<void> {
  // A real handle via OpenProcess: GetCurrentProcess()'s pseudo-handle (-1)
  // does not survive the round trip through a JS number.
  if (await kernel32()) boostPid(process.pid);
}

// --------------------------------------------------------------------------
// Job Object: children die with us, and run at Above Normal
//
// Every child (yt-dlp, and the ffmpeg/node it starts — job membership is
// inherited) goes into one job with:
//   KILL_ON_JOB_CLOSE      — when this app exits or crashes, Windows kills
//                            them; no orphaned ffmpeg burning CPU.
//   PRIORITY_CLASS         — all of them, grandchildren included, run at
//                            Above Normal (plain priority isn't inherited).
//   DIE_ON_UNHANDLED_EXCEPTION — a crashing child just exits instead of
//                            popping a "stopped working" dialog.
// --------------------------------------------------------------------------

const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x00000020;
const JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x00000400;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;

let job: number | null | undefined;

function getJob(k: Kernel32): number | null {
  if (job !== undefined) return job;
  job = null;
  const h = k.CreateJobObjectW(null, null);
  if (isBadHandle(h)) return null;
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64: 144 bytes. BasicLimitInformation
  // .LimitFlags at offset 16, .PriorityClass at offset 56.
  const info = new Uint8Array(144);
  const dv = new DataView(info.buffer);
  dv.setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, true);
  dv.setUint32(56, ABOVE_NORMAL_PRIORITY_CLASS, true);
  if (!k.SetInformationJobObject(h!, JobObjectExtendedLimitInformation, info, info.length)) {
    console.warn('[winapi] could not configure job object; falling back to per-process priority');
    k.CloseHandle(h!);
    return null;
  }
  job = h; // intentionally never closed: closing it is what kills the children
  return job;
}

/**
 * Put a freshly spawned child into the app's job. Returns false if that
 * wasn't possible (caller then boosts priority per process instead).
 */
export function adoptChild(pid: number): boolean {
  if (!lib) return false;
  const j = getJob(lib);
  if (j === null) return false;
  const h = lib.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
  if (isBadHandle(h)) return false;
  try { return lib.AssignProcessToJobObject(j, h!) !== 0; } finally { lib.CloseHandle(h!); }
}

// Power throttling ("EcoQoS"): on a laptop on battery, Windows 10 1709+ runs
// the work of apps that aren't in the foreground on the most power-efficient
// (slowest) CPU settings — e.g. downloads/conversions while the window is
// minimised. Microsoft documents opting a process out for exactly this case
// ("SetProcessInformation", ProcessPowerThrottling): ControlMask =
// EXECUTION_SPEED, StateMask = 0 → always HighQoS. Only the EXECUTION_SPEED
// bit is set; the timer-resolution bit is Windows 11 only.
const ProcessPowerThrottling = 4;
const PROCESS_POWER_THROTTLING_CURRENT_VERSION = 1;
const PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 0x1;
const POWER_THROTTLING_OFF = (() => {
  const b = new Uint8Array(12); // { ULONG Version; ULONG ControlMask; ULONG StateMask; }
  const dv = new DataView(b.buffer);
  dv.setUint32(0, PROCESS_POWER_THROTTLING_CURRENT_VERSION, true);
  dv.setUint32(4, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, true);
  dv.setUint32(8, 0, true);
  return b;
})();

/**
 * Make one process run at full speed: power throttling off and — unless the
 * job already does it — Above Normal priority (children do NOT inherit a
 * priority set with SetPriorityClass).
 */
export function boostPid(pid: number, setPriority = true): void {
  if (!lib) return;
  const h = lib.OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
  if (isBadHandle(h)) return;
  try {
    if (setPriority) lib.SetPriorityClass(h!, ABOVE_NORMAL_PRIORITY_CLASS);
    lib.SetProcessInformation(h!, ProcessPowerThrottling, POWER_THROTTLING_OFF, POWER_THROTTLING_OFF.length);
  } finally { lib.CloseHandle(h!); }
}

/** All descendant PIDs of `root` (yt-dlp → ffmpeg / node). */
export function descendantPids(root: number): number[] {
  if (!lib) return [];
  const snap = lib.CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
  if (isBadHandle(snap)) return [];
  const parentOf = new Map<number, number>();
  try {
    const entry = new Uint8Array(568);           // sizeof(PROCESSENTRY32W) on x64
    const dv = new DataView(entry.buffer);
    dv.setUint32(0, 568, true);
    for (let ok = lib.Process32FirstW(snap!, entry); ok; ok = lib.Process32NextW(snap!, entry)) {
      parentOf.set(dv.getUint32(8, true), dv.getUint32(32, true));
    }
  } finally {
    lib.CloseHandle(snap!);
  }
  const out: number[] = [];
  const frontier = [root];
  while (frontier.length) {
    const p = frontier.pop()!;
    for (const [pid, ppid] of parentOf) {
      if (ppid === p && pid !== p && !out.includes(pid)) { out.push(pid); frontier.push(pid); }
    }
  }
  return out;
}
