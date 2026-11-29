/**
 * Waiting and backing off, shared by the download worker, tool maintenance,
 * eject and app shutdown so each doesn't grow its own variant.
 */

/** Exponential backoff: `min`, 2×`min`, 4×`min`… capped at `max`. */
export class Backoff {
  private delay: number;
  constructor(private readonly min: number, private readonly max: number) { this.delay = min; }

  /** The delay to wait now; the following one is twice as long (capped). */
  next(): number {
    const d = this.delay;
    this.delay = Math.min(d * 2, this.max);
    return d;
  }

  reset(): void { this.delay = this.min; }
}

/**
 * Check `cond` now and then every `intervalMs` until it holds or `timeoutMs`
 * has passed. Returns whether it held.
 */
export async function waitUntil(cond: () => boolean | Promise<boolean>, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() >= end) return false;
    await Bun.sleep(intervalMs);
  }
}
