/**
 * Between the UsbController and the window: what the UI is told about the
 * stick, and the long USB operations it can start.
 */

import type { RepairResult, UsbOperation, UsbStatus } from '../shared/types';
import { AppError } from './errors';
import { recordIncident, reportProblem, type Area } from './incidents';
import type { UsbController } from './usbController';

/**
 * Pushes USB status at most every 100 ms. The stick is polled every 2 s and
 * almost every poll finds nothing new: a status identical to the last one
 * sent isn't sent at all, so the UI does no work (and no redraw) for it. The
 * (possibly large) song list is included only when it changed.
 */
export class UsbStatusPush {
  private sentSongsVersion = -1;
  private sentSig = '';
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly usb: UsbController, private readonly push: (status: UsbStatus) => void) {}

  /** Something may have changed: push soon, if it did. */
  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const withSongs = this.sentSongsVersion !== this.usb.getSongsVersion();
      const status = this.usb.status(withSongs);
      if (!this.remember(status, withSongs)) return;
      this.push(status);
    }, 100);
  }

  /** The full status for an RPC reply; the next push is compared against it. */
  full(): UsbStatus {
    const status = this.usb.status(true);
    this.remember(status, true);
    return status;
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /** Record `status` as what the UI has; false if it already had exactly this. */
  private remember(status: UsbStatus, withSongs: boolean): boolean {
    const { songs: _songs, ...rest } = status;
    const sig = JSON.stringify(rest);
    if (!withSongs && sig === this.sentSig) return false;
    this.sentSig = sig;
    if (withSongs) this.sentSongsVersion = status.songsVersion;
    return true;
  }
}

const AREA: Record<UsbOperation, Area> = { eject: 'U', repair: 'R', format: 'F' };

/**
 * Eject/repair/format can outlast any RPC timeout (chkdsk on a big stick
 * takes minutes), so they start in the background and report back by
 * message. One at a time.
 */
export class UsbOperations {
  private running: UsbOperation | null = null;

  constructor(private readonly usb: UsbController, private readonly onDone: (op: UsbOperation, result: RepairResult) => void) {}

  get current(): UsbOperation | null { return this.running; }

  start(op: UsbOperation, run: () => Promise<RepairResult>): { started: boolean; error?: string } {
    if (this.running) return { started: false, error: 'Another USB task is still running. Try again when it finishes.' };
    this.running = op;
    void this.settle(op, run)
      .then(result => this.onDone(op, result))
      .catch(e => console.error(`[usb] reporting the ${op} result failed:`, e))
      .finally(() => { this.running = null; });
    return { started: true };
  }

  /** Run `op` and turn every way it can end into a result with a problem code if it failed. */
  private async settle(op: UsbOperation, run: () => Promise<RepairResult>): Promise<RepairResult> {
    const u = this.usb.status(false);
    const context = { fs: u.drive?.fsType, phase: u.phase };
    try {
      const result = await run();
      if (!result.success && !result.cancelled && !result.incident) {
        // Repair/format report some failures as a result rather than a throw.
        const kind = result.needsFormat ? 'usb-unreadable' : 'usb-io';
        result.incident = recordIncident(AREA[op], new AppError(kind, result.summary), { action: op, ...context }, result.summary);
      }
      return result;
    } catch (e) {
      const p = reportProblem(AREA[op], e, op, context);
      return { success: false, summary: p.error, incident: p.incident };
    }
  }
}
