/** Late timers get this much time back, so a high limit is also reached. */
const CREDIT_MS = 100;
/** A waiting connection looks again after this time, so a changed limit applies at once. */
const RECHECK_MS = 250;

/**
 * Keeps the average speed of all connections to one Usenet server at a limit.
 * Each received byte costs time. A connection that is ahead stops reading until
 * its own bytes are paid, so the connections take turns. TCP then slows the
 * server down, and no byte is thrown away.
 */
export class SpeedLimiter {
  #bytesPerSecond = 0;
  /** The time at which all received bytes are paid. */
  #paidAt = 0;

  /** 0 is no limit. A new limit starts without the debt of the old one. */
  set(bytesPerSecond: number): void {
    this.#bytesPerSecond = bytesPerSecond;
    this.#paidAt = 0;
  }

  get active(): boolean {
    return this.#bytesPerSecond > 0;
  }

  /** Counts received bytes. Returns the time at which they are paid, or 0 when the connection can read on. */
  received(bytes: number): number {
    if (!this.active) return 0;
    const now = performance.now();
    this.#paidAt = Math.max(this.#paidAt, now - CREDIT_MS) + bytes * 1_000 / this.#bytesPerSecond;
    return this.#paidAt > now ? this.#paidAt : 0;
  }

  /** Time until the next look, or 0 when the connection can read again. */
  waitMs(paidAt: number): number {
    // A later time than the last one comes from before a change of the limit.
    if (!this.active || paidAt > this.#paidAt) return 0;
    return Math.min(RECHECK_MS, Math.max(0, paidAt - performance.now()));
  }
}
