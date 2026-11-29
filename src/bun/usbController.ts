/**
 * UsbController — the single owner of everything USB.
 *
 * Explicit state machine (no scattered booleans):
 *
 *   phase        meaning                               allowed next phases
 *   ───────────  ────────────────────────────────────  ──────────────────────────────────────
 *   absent       no stick attached                     ready, unreadable
 *   ready        stick readable; operations allowed    absent, ejecting, repairing, formatting
 *   unreadable   stick attached, file system broken    absent, ejecting, repairing, formatting
 *   ejecting  ┐  exclusive maintenance; detection is   absent
 *   repairing ├─ paused; afterwards the stick is       absent
 *   formatting┘  forgotten and re-detected from scratch absent
 *
 * Switching to a different stick is detach (→ absent) then attach.
 *
 * Every read/write of the stick runs through ONE lock (`withUsb`), so a scan,
 * the health check, a song copy and a delete never hit the stick at the same
 * time — flash sticks handle one sequential stream far better than
 * interleaved ones, and it rules out races like scanning a half-copied file.
 * The background health check yields the lock whenever someone else waits.
 *
 * Each attached stick gets a session AbortSignal that fires on removal, so
 * in-flight operations stop promptly instead of writing to a vanished drive.
 * A stick must be missing from TWO consecutive polls before it counts as
 * removed, and a failed detection is never mistaken for a removal.
 */

import type { DriveInfo, RepairResult, Song, UsbActivity, UsbHealth, UsbPhase, UsbStatus } from '../shared/types';
import { AppError, usbRemovedError } from './errors';
import { detectDrives, scanAudioFiles, type DriveInternal } from './usb';
import { cleanupPartials, deleteFromUsb, ejectDrive } from './usbWriter';
import { checkUsbHealth, freshVerdict, inspectAudioFile, withTags, VERDICT_VERSION, type HealthResult, type FileVerdicts } from './health';
import { JsonStore, isObj, num, str } from './store';
import { LOCAL_DIR } from './paths';
import { basename, extname, join } from 'path';
import { stat } from 'fs/promises';
import { repairUsb, formatUsb, elevatedOperationRunning } from './repair';
import { settings, backup, applyHistoryFixes, rememberDrive } from './data';

const TRANSITIONS: Record<UsbPhase, UsbPhase[]> = {
  absent:     ['ready', 'unreadable'],
  ready:      ['absent', 'ejecting', 'repairing', 'formatting'],
  unreadable: ['absent', 'ejecting', 'repairing', 'formatting'],
  ejecting:   ['absent'],
  repairing:  ['absent'],
  formatting: ['absent'],
};
const MAINTENANCE: readonly UsbPhase[] = ['ejecting', 'repairing', 'formatting'];

/** Keeps only well-formed entries: a bad one would otherwise read as a trusted verdict. */
function normalizeVerdicts(raw: unknown): Record<string, FileVerdicts> | null {
  if (!isObj(raw)) return null;
  const out: Record<string, FileVerdicts> = {};
  for (const [driveId, files] of Object.entries(raw)) {
    if (!isObj(files)) continue;
    const v: FileVerdicts = {};
    for (const [rel, f] of Object.entries(files)) {
      if (!isObj(f)) continue;
      const size = num(f['size']), mtimeMs = num(f['mtimeMs']);
      if (size === undefined || mtimeMs === undefined) continue;
      const t = isObj(f['tags']) ? f['tags'] : undefined;
      const tags = t ? { title: str(t['title']), artist: str(t['artist']), album: str(t['album']) } : undefined;
      v[rel] = { size, mtimeMs, reason: str(f['reason']) ?? null, tags: tags && (tags.title || tags.artist || tags.album) ? tags : undefined, v: num(f['v']) };
    }
    out[driveId] = v;
  }
  return out;
}

/** Health verdicts per stick (most recent 5 sticks). Disposable: losing it only costs a re-check. */
// Written at most every 15 s: while songs are copied it changes after every song, and it can be MBs.
const verdictStore = new JsonStore<Record<string, FileVerdicts>>(join(LOCAL_DIR, 'health-cache.json'), () => ({}), normalizeVerdicts, 15_000);
function saveVerdicts(driveId: string, v: FileVerdicts): void {
  verdictStore.update(all => {
    delete all[driveId];
    all[driveId] = v;
    const ids = Object.keys(all);
    for (const id of ids.slice(0, Math.max(0, ids.length - 5))) delete all[id];
  });
}

/**
 * A repair or format from earlier (e.g. the app was closed during it) is
 * still running: starting another on the same USB would fail or get in its way.
 */
async function assertNoElevatedOperation(): Promise<void> {
  if (await elevatedOperationRunning()) {
    throw new AppError('usb-busy', 'Windows is still repairing or formatting a USB from earlier. Leave it plugged in and try again in a few minutes.');
  }
}

// --------------------------------------------------------------------------
// FIFO lock
// --------------------------------------------------------------------------

class OpLock {
  private waiters: (() => void)[] = [];
  private held = false;
  acquire(): Promise<void> {
    if (!this.held) { this.held = true; return Promise.resolve(); }
    return new Promise(resolve => this.waiters.push(resolve));
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) next(); else this.held = false;
  }
  get contended(): boolean { return this.waiters.length > 0; }
}

// --------------------------------------------------------------------------

export interface UsbCallbacks {
  /** Something user-visible changed. */
  onChange: () => void;
  /** A readable stick became available (start copying). */
  onReady: () => void;
  /** Free space increased (retry "USB full" items). */
  onSpaceFreed: () => void;
  /** History entries were updated (file names reconciled). */
  onHistoryChanged: () => void;
  /** Repair: queue fresh downloads that replace damaged files on `driveId` once copied. */
  requeueReplacements: (items: { historyId: string; replaceRelPath: string }[], driveId: string) => number;
  /** Format: queue everything in History. */
  requeueAll: () => number;
}

export class UsbController {
  private phase: UsbPhase = 'absent';
  private activity: UsbActivity = null;
  private drive: DriveInternal | null = null;
  private drives: DriveInternal[] = [];
  private songs: Song[] = [];
  private songsVersion = 0;
  private lastScanErrors = 0;
  private health: UsbHealth | undefined;
  private healthAbort: AbortController | null = null;
  private session: AbortController | null = null;
  private maintenanceStep: string | undefined;
  private ejectedLabel: string | undefined;
  /** After maintenance, prefer the stick at this path (its id may have changed, e.g. after format). */
  private reselectPath: string | undefined;
  private reselectUntil = 0;
  private missingPolls = 0;
  private lastFree = 0;
  private pollTask: Promise<void> | null = null;
  /** Drive ids present when the last eject finished ("Safe to remove" stays until a new one appears). */
  private idsAtEject: Set<string> | null = null;
  private scanTask: Promise<void> | null = null;
  private scanAgain = false;
  private readonly lock = new OpLock();

  constructor(private readonly cb: UsbCallbacks) {}

  // ── state ──────────────────────────────────────────────────────────────

  private get inMaintenance(): boolean { return MAINTENANCE.includes(this.phase); }

  private setPhase(next: UsbPhase): void {
    if (next === this.phase) return;
    if (!TRANSITIONS[this.phase].includes(next)) {
      // Programming error: log loudly, but don't wedge the app.
      console.error(`[usb] illegal phase transition ${this.phase} → ${next}`);
    }
    console.log(`[usb] ${this.phase} → ${next}`);
    this.phase = next;
    this.cb.onChange();
  }

  /** The stick songs may be written to right now, if any. */
  writableDrive(): DriveInternal | null {
    return this.phase === 'ready' && !this.drive?.readOnly ? this.drive : null;
  }

  /** The stick that is attached, readable, and write-protected (songs wait). */
  isWriteProtected(): boolean { return this.phase === 'ready' && !!this.drive?.readOnly; }

  /** Has this stick (by id) been confirmed by the user's action? Rejects stale UI requests. */
  private assertSameDrive(expectedId: string | undefined): void {
    if (expectedId && this.drive?.id !== expectedId) {
      throw new AppError('usb-absent', 'A different USB is plugged in now. Check which USB is selected, then try again.');
    }
  }

  isCopying(): boolean { return this.activity === 'copy'; }
  getSongs(): Song[] { return this.songs; }
  getSongsVersion(): number { return this.songsVersion; }

  status(includeSongs: boolean): UsbStatus {
    const d = this.drive;
    const avg = this.songs.length ? this.songs.reduce((s, x) => s + x.size, 0) / this.songs.length : 8 * 1024 * 1024;
    const strip = (x: DriveInternal): DriveInfo => ({
      id: x.id, path: x.path, label: x.label, fsType: x.fsType, totalBytes: x.totalBytes,
      freeBytes: x.freeBytes, readable: x.readable, readOnly: x.readOnly, problem: x.problem, foreign: x.foreign,
    });
    const ready = this.phase === 'ready' && d !== null;
    return {
      phase: this.phase,
      activity: this.activity,
      healthRunning: this.healthAbort !== null,
      drives: this.drives.map(strip),
      drive: d ? strip(d) : undefined,
      songs: includeSongs && d ? this.songs : undefined,
      songsVersion: this.songsVersion,
      health: d ? this.health : undefined,
      maintenanceStep: this.maintenanceStep,
      ejectedLabel: this.ejectedLabel,
      avgSongSizeBytes: avg,
      estimatedSongsFit: ready ? Math.max(0, Math.floor(d.freeBytes / avg)) : undefined,
      isFull: ready ? d.freeBytes < avg : undefined,
    };
  }

  // ── detection ──────────────────────────────────────────────────────────

  /** Concurrent callers share one in-flight poll (so selectDrive sees its result). */
  poll(): Promise<void> {
    if (this.inMaintenance) return Promise.resolve();
    if (this.pollTask) return this.pollTask;
    this.pollTask = this.pollOnce().finally(() => { this.pollTask = null; });
    return this.pollTask;
  }

  private async pollOnce(): Promise<void> {
    try {
      const found = await detectDrives();
      if (found === null) return;                          // probe failed: keep current state
      if (this.inMaintenance) return;                      // maintenance began meanwhile
      this.drives = found;
      if (this.ejectedLabel && found.some(d => !this.idsAtEject?.has(d.id))) { this.ejectedLabel = undefined; this.idsAtEject = null; }

      const current = this.drive;
      const currentNow = current ? found.find(d => d.id === current.id) : undefined;
      // Debounce removal: one missed poll can be a busy stick, not a removal.
      if (current && !currentNow) {
        this.missingPolls++;
        if (this.missingPolls < 2) return;
      } else {
        this.missingPolls = 0;
      }

      const pref = settings.get().selectedDriveId;
      if (this.reselectPath && Date.now() > this.reselectUntil) this.reselectPath = undefined;
      const reselected = this.reselectPath ? found.find(d => d.path === this.reselectPath) : undefined;
      // While waiting for a just-repaired/formatted stick to come back, don't
      // fall back to some other attached stick.
      // No saved choice: prefer a readable stick we've used before, then any
      // readable removable stick, then a USB hard drive — never a RAW drive first.
      const known = settings.get().knownDriveIds ?? [];
      const rank = (d: DriveInternal) => (d.readable ? 4 : 0) + (known.includes(d.id) ? 2 : 0) + (d.fixedDisk ? 0 : 1);
      const fallback = this.reselectPath ? null : [...found].sort((a, b) => rank(b) - rank(a))[0] ?? null;
      const chosen = found.find(d => d.id === pref) ?? currentNow ?? reselected ?? fallback;
      if (reselected && chosen === reselected) {
        // Same stick, possibly a new identity (formatting changes the serial).
        if (pref && pref !== chosen.id) settings.update(s => { s.selectedDriveId = chosen.id; });
        this.reselectPath = undefined;
      }

      if (current && (!chosen || chosen.id !== current.id || chosen.readable !== current.readable)) this.detach();
      if (chosen && !this.drive) {
        this.attach(chosen);
      } else if (chosen && this.drive && chosen !== current) {
        const changed = chosen.freeBytes !== this.drive.freeBytes;
        const freed = chosen.freeBytes > this.lastFree + 1024 * 1024;
        this.drive = chosen;
        this.lastFree = chosen.freeBytes;
        if (changed && this.activity !== 'copy') void this.scan(); // changed outside the app
        if (freed) this.cb.onSpaceFreed();
      }
      this.cb.onChange();
    } catch (e) {
      console.error('[usb] poll failed:', e);
    }
  }

  private attach(d: DriveInternal): void {
    this.drive = d;
    this.lastFree = d.freeBytes;
    this.missingPolls = 0;
    this.songs = []; this.songsVersion++;
    this.health = undefined;
    this.session = new AbortController();
    this.setPhase(d.readable ? 'ready' : 'unreadable');
    void (async () => {
      if (d.readable) {
        // Our own interrupted copies are always safe to remove.
        await this.withUsb('cleanup', async drive => { await cleanupPartials(drive.path); }).catch(() => {});
        await this.scan();
        this.cb.onReady();
      }
      await this.runHealthCheck();
    })().catch(e => console.error('[usb] start-up of the new stick failed:', e));
  }

  private detach(): void {
    this.session?.abort();
    this.session = null;
    this.healthAbort?.abort();
    this.drive = null;
    this.songs = []; this.songsVersion++;
    this.health = undefined;
    if (this.phase !== 'absent') this.setPhase('absent');
  }

  async selectDrive(id: string): Promise<void> {
    settings.update(s => { s.selectedDriveId = id; });
    await this.poll();
  }

  // ── the lock ───────────────────────────────────────────────────────────

  /**
   * Run `fn` with exclusive access to the ready stick. Rejects with an
   * AppError ('usb-absent' | 'usb-busy' | 'usb-unreadable') if the stick
   * isn't usable or disappears while waiting; `signal` fires on removal.
   */
  async withUsb<T>(kind: Exclude<UsbActivity, null>, fn: (drive: DriveInternal, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertReady();
    const driveId = this.drive!.id;
    const session = this.session!;
    await this.lock.acquire();
    try {
      if (this.drive?.id !== driveId || session.signal.aborted) throw usbRemovedError();
      this.assertReady();
      this.activity = kind;
      this.cb.onChange();
      try {
        return await fn(this.drive, session.signal);
      } catch (e) {
        if (session.signal.aborted) throw usbRemovedError(String(e));
        throw e;
      }
    } finally {
      this.activity = null;
      this.lock.release();
      this.cb.onChange();
    }
  }

  private assertReady(): void {
    switch (this.phase) {
      case 'ready': return;
      case 'absent': throw new AppError('usb-absent', 'No USB is plugged in.');
      case 'unreadable': throw new AppError('usb-unreadable', 'Windows can’t read this USB. Open “My songs” and choose Repair USB.');
      default: throw new AppError('usb-busy', 'Your USB is busy being ejected, repaired or formatted. Try again in a moment.');
    }
  }

  // ── scanning ───────────────────────────────────────────────────────────

  /**
   * Re-read the song list. Coalesces: requests during a scan cause exactly
   * one more scan, and every caller's promise resolves after the scan that
   * covers its request.
   */
  scan(): Promise<void> {
    if (this.scanTask) { this.scanAgain = true; return this.scanTask; }
    this.scanTask = (async () => {
      try {
        do {
          this.scanAgain = false;
          if (this.phase !== 'ready') break;
          await this.withUsb('scan', async drive => {
            const stats = { errors: 0 };
            this.songs = await this.tagged(drive, await scanAudioFiles(drive.path, stats));
            this.songsVersion++;
            this.lastScanErrors = stats.errors;
          }).catch(e => { if (!(e instanceof AppError)) console.error('[usb] scan failed:', e); });
        } while (this.scanAgain);
      } finally {
        this.scanTask = null;
      }
    })();
    return this.scanTask;
  }

  /**
   * Attach cached tags. A few new files (songs just copied) are checked and
   * read right away, so their tags show without waiting for the next health
   * check; a stick full of unknown files is left to the background check.
   */
  private async tagged(drive: DriveInternal, songs: Song[]): Promise<Song[]> {
    const cached = verdictStore.get()[drive.id] ?? {};
    const fresh = songs.filter(s => !freshVerdict(cached, s));
    if (fresh.length && fresh.length <= 25) {
      const add: FileVerdicts = {};
      for (const s of fresh) {
        const { reason, tags, gone, readError } = await inspectAudioFile(join(drive.path, s.relPath), s.size);
        if (!reason && !gone && !readError) add[s.relPath.toLowerCase()] = { size: s.size, mtimeMs: s.mtimeMs, reason, tags, v: VERDICT_VERSION };
      }
      if (Object.keys(add).length) saveVerdicts(drive.id, { ...cached, ...add });
      return withTags(songs, { ...cached, ...add });
    }
    return withTags(songs, cached);
  }

  /** Re-read free space after a write. False if the stick changed meanwhile. */
  private async refreshSpace(): Promise<boolean> {
    const id = this.drive?.id;
    if (!id) return false;
    rememberDrive(id);
    const d = (await detectDrives())?.find(x => x.id === id);
    if (d && this.drive?.id === id) { this.drive = d; this.lastFree = d.freeBytes; }
    return this.drive?.id === id;
  }

  /**
   * A song was just copied: add it to the list (and drop the damaged file it
   * replaced) instead of rescanning the whole stick after every song, which
   * on a big stick is thousands of stat() calls and a full list push.
   */
  async afterCopy(relPath: string, replaced?: string): Promise<void> {
    if (!(await this.refreshSpace()) || this.phase !== 'ready') return;
    try {
      await this.withUsb('scan', async drive => {
        const st = await stat(join(drive.path, relPath));
        const filename = basename(relPath);
        const song: Song = { id: relPath, filename, relPath, size: st.size, mtimeMs: st.mtimeMs, title: basename(filename, extname(filename)) };
        const [withTagsRead] = await this.tagged(drive, [song]);
        const drop = new Set([relPath.toLowerCase(), replaced?.toLowerCase()]);
        this.songs = [...this.songs.filter(s => !drop.has(s.relPath.toLowerCase())), withTagsRead!];
        this.songsVersion++;
      });
    } catch {
      await this.scan(); // anything unexpected: the full scan is always right
    }
    this.recheckIfUnhealthy();
  }

  /** A known problem may just have been fixed (a damaged song replaced or deleted): check again. */
  private recheckIfUnhealthy(): void {
    if (this.health && this.health.state !== 'ok' && !this.healthAbort) void this.runHealthCheck();
  }

  // ── health ─────────────────────────────────────────────────────────────

  private async computeHealth(drive: DriveInternal, songs: Song[], scanErrors: number, signal: AbortSignal,
    yieldLock?: () => Promise<void>, useCache = false): Promise<HealthResult> {
    const res = await checkUsbHealth(drive, songs, scanErrors, backup.get(), settings.get().knownDriveIds ?? [], signal, yieldLock,
      useCache ? verdictStore.get()[drive.id] ?? {} : {});
    // Pulled out mid-check: reads failed fast and the results describe nothing — don't keep them.
    const stillThere = !signal.aborted && drive.readable && ((await detectDrives())?.some(d => d.id === drive.id) ?? true);
    if (stillThere) saveVerdicts(drive.id, res.verdicts);
    if (res.historyFixes.length && !signal.aborted) { applyHistoryFixes(res.historyFixes); this.cb.onHistoryChanged(); }
    return res;
  }

  /** Background, read-only check. Safe to call any time; never throws. */
  async runHealthCheck(): Promise<UsbHealth | undefined> {
    const drive = this.drive;
    if (!drive || this.inMaintenance) return this.health;
    this.healthAbort?.abort();
    const ctrl = new AbortController();
    this.healthAbort = ctrl;
    this.cb.onChange();
    try {
      const yieldLock = async () => {
        if (!this.lock.contended) return;
        this.activity = null; this.lock.release();
        await this.lock.acquire();
        this.activity = 'health';
      };
      const res = drive.readable
        ? await this.withUsb('health', () => this.computeHealth(drive, this.songs, this.lastScanErrors, ctrl.signal, yieldLock, true))
        : await this.computeHealth(drive, [], 0, ctrl.signal); // unreadable: report only, nothing is read
      // Pulled out mid-check? Read errors would look like damage — discard.
      const stillThere = (await detectDrives())?.some(d => d.id === drive.id) ?? true;
      if (!ctrl.signal.aborted && this.drive?.id === drive.id && stillThere) {
        this.health = res.health;
        // The check read every file's tags: show them.
        const before = this.songs;
        const after = withTags(before, res.verdicts);
        if (after.some((s, i) => JSON.stringify(s.tags) !== JSON.stringify(before[i]!.tags))) { this.songs = after; this.songsVersion++; }
        if (res.health.state !== 'ok') console.log(`[health] ${drive.path}: ${res.health.summary}`);
      }
    } catch (e) {
      if (!(e instanceof AppError)) console.error('[health] check failed:', e);
    } finally {
      if (this.healthAbort === ctrl) this.healthAbort = null;
      this.cb.onChange();
    }
    return this.health;
  }

  /** User asked to re-check: fresh scan now; the health check continues in the background. */
  async recheck(): Promise<void> {
    await this.poll();
    if (this.phase === 'ready') await this.scan();
    void this.runHealthCheck();
  }

  // ── user operations ────────────────────────────────────────────────────

  async deleteSong(relPath: string, expectedDriveId?: string): Promise<void> {
    await this.deleteSongs([relPath], expectedDriveId);
  }

  /**
   * Delete songs in one pass (one lock, one rescan). Returns how many were
   * deleted; throws only if none could be (e.g. the stick is write-protected).
   */
  async deleteSongs(relPaths: string[], expectedDriveId?: string): Promise<number> {
    this.assertSameDrive(expectedDriveId);
    const deleted = new Set<string>();
    let firstError: unknown;
    await this.withUsb('delete', async drive => {
      if (expectedDriveId && drive.id !== expectedDriveId) throw new AppError('usb-absent', 'A different USB is plugged in now, so nothing was deleted.');
      for (const rel of relPaths) {
        try { await deleteFromUsb(drive.path, rel); deleted.add(rel); }
        catch (e) { firstError ??= e; console.warn('[usb] delete failed:', rel, e); }
      }
      if (deleted.size) {
        this.songs = this.songs.filter(s => !deleted.has(s.relPath));
        this.songsVersion++;
      }
    });
    if (deleted.size) {
      await this.refreshSpace(); // the list was already updated above
      this.cb.onSpaceFreed();
      this.recheckIfUnhealthy();
    }
    if (!deleted.size && firstError !== undefined) throw firstError;
    return deleted.size;
  }

  /** Path of the ready stick (for "Open in Explorer"). */
  readyPath(): string | null { return this.phase === 'ready' ? this.drive?.path ?? null : null; }

  /**
   * Exclusive maintenance: blocks new operations immediately, waits for the
   * one in flight (e.g. a song copy) to finish, runs `fn` while holding the
   * lock, then forgets the stick and re-detects it from scratch.
   */
  private async maintenance<T>(phase: 'ejecting' | 'repairing' | 'formatting', firstStep: string,
    expectedDriveId: string | undefined, fn: (drive: DriveInternal) => Promise<T>): Promise<T> {
    const drive = this.drive;
    if (this.inMaintenance) throw new AppError('usb-busy', 'Another USB task is still running. Try again when it finishes.');
    if (!drive) throw new AppError('usb-absent', 'No USB is plugged in.');
    this.assertSameDrive(expectedDriveId);
    this.healthAbort?.abort();
    this.maintenanceStep = firstStep;
    this.setPhase(phase);
    await this.lock.acquire(); // waits for an in-flight copy to complete
    try {
      // Still the same stick at that letter? (It could have been swapped while we waited.)
      const now = (await detectDrives())?.find(d => d.path === drive.path);
      if (!now || now.id !== drive.id) throw new AppError('usb-absent', 'The USB was removed or swapped, so nothing was changed.');
      return await fn(now);
    } finally {
      this.lock.release();
      this.maintenanceStep = undefined;
      this.session?.abort();
      this.session = null;
      this.drive = null;
      this.songs = []; this.songsVersion++;
      this.health = undefined;
      if (phase !== 'ejecting') { this.reselectPath = drive.path; this.reselectUntil = Date.now() + 60_000; }
      this.setPhase('absent');
      await Bun.sleep(1000); // let Windows remount
      await this.poll();
    }
  }

  private step(text: string): void { this.maintenanceStep = text; this.cb.onChange(); }

  async eject(expectedDriveId?: string): Promise<void> {
    const waiting = this.activity === 'copy';
    await this.maintenance('ejecting', waiting ? 'Finishing the current copy, then ejecting…' : 'Ejecting…', expectedDriveId, async drive => {
      this.step('Ejecting…');
      await ejectDrive(drive);
      this.ejectedLabel = drive.label || drive.path;
      this.idsAtEject = new Set(((await detectDrives()) ?? []).map(d => d.id));
    });
  }

  /** Throws an AppError if it can't start or the stick goes away; other failures come back as the result. */
  async repair(expectedDriveId?: string): Promise<RepairResult> {
    await assertNoElevatedOperation();
    return await this.maintenance('repairing', 'Checking the USB…', expectedDriveId, async drive => {
      // Fresh look while holding the lock — never act on a stale report.
      const fresh = async (d: DriveInternal): Promise<UsbHealth> => {
        const stats = { errors: 0 };
        const songs = d.readable ? await scanAudioFiles(d.path, stats) : [];
        return (await this.computeHealth(d, songs, stats.errors, new AbortController().signal)).health;
      };
      const health = await fresh(drive);
      return await repairUsb(drive, health, {
        setStep: t => this.step(t),
        // After chkdsk the volume remounts; wait (≤ 30 s) until it is READABLE
        // again. 'absent' means it was unplugged — never a reason to format.
        redetect: async () => {
          let last: DriveInternal | undefined;
          for (let i = 0; i < 30; i++) {
            await Bun.sleep(1000);
            last = (await detectDrives())?.find(x => x.id === drive.id || x.path === drive.path);
            if (last?.readable) return { state: 'readable' as const, drive: last };
          }
          return last ? { state: 'unreadable' as const, drive: last } : { state: 'absent' as const };
        },
        recheck: fresh,
        requeueReplacements: (items, driveId) => this.cb.requeueReplacements(items, driveId),
      });
    });
  }

  /** Throws like `repair`. */
  async format(expectedDriveId?: string): Promise<RepairResult> {
    await assertNoElevatedOperation();
    return await this.maintenance('formatting', 'Formatting the USB (Windows asks for permission)…', expectedDriveId, async drive => {
      const r = await formatUsb(drive, drive.readable ? drive.label : 'MUSIC');
      if (r.cancelled) return { success: false, cancelled: true, summary: 'Formatting needs your permission. Try again and choose “Yes” when Windows asks.' };
      if (!r.ok) {
        console.error('[usb] format failed:', r.detail);
        return { success: false, summary: 'Windows couldn’t format this USB. It may be physically damaged, so try another USB.' };
      }
      const added = this.cb.requeueAll();
      return { success: true, requeued: added, summary: `USB formatted. Adding ${added} song${added === 1 ? '' : 's'} back from your History.` };
    });
  }

  /** Stop everything (app shutdown). */
  shutdown(): void {
    this.session?.abort();
    this.healthAbort?.abort();
  }
}
