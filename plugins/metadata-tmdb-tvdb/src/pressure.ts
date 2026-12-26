/**
 * Provider request pressure. The hosted gateway allows 120 requests per 60 s for each
 * client address, and every request of this server shares that budget. Background work
 * (library scan identification) may use only part of it, so operator searches keep capacity.
 * Operator requests are never held by the budget, and each one they send counts against it:
 * background work gets up to 100 only while no operator traffic is in the window.
 * An own TMDB key does not use the gateway. TMDB allows about 40 requests per second for each
 * address, so that budget has a window of 5 s: at most 20 background requests per second.
 * After HTTP 429 the provider gets a cooldown; background work waits it out instead of
 * sending more requests into the limit.
 */

export const PRESSURE_WINDOW_MS = 60_000;
/** Of the gateway's 120 requests per minute: at least 20 stay free for operator requests. */
export const BACKGROUND_REQUESTS_PER_WINDOW = 100;
/** One background lookup needs a request for the show page and for each season. All must fit in one window, with room for other work. */
export const MAX_SERIES_SEASONS = 80;
/** Window and smallest gap between two background requests for an own TMDB key. */
export const DIRECT_PACE = { windowMs: 5_000, gapMs: 40 } as const;
export const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 15 * 60_000;

export type RequestPriority = "background" | "interactive";
/** Which limit sent HTTP 429: the hosted gateway's own per-address limit, TMDB itself, or not known. */
export type RateLimiter = "gateway" | "tmdb" | "unknown";

/** Parses Retry-After (seconds or HTTP date). Falls back to the default cooldown. */
export function retryAfterMs(header: string | null | undefined, now: number): number {
  const value = header?.trim() ?? "";
  let ms = /^\d+$/.test(value) ? Number(value) * 1000 : value ? Date.parse(value) - now : Number.NaN;
  if (!Number.isFinite(ms) || ms <= 0) ms = DEFAULT_COOLDOWN_MS;
  return Math.min(MAX_COOLDOWN_MS, Math.max(1000, Math.ceil(ms)));
}

/** A deferred series lookup's known demand. Other background work leaves room for it until it returns. */
interface SeriesClaim {
  key: string;
  count: number;
  until: number;
}

/** After the claim's wait ends, the deferred lookup has this long to return before others may use its room. */
export const CLAIM_GRACE_MS = 60_000;

export class RequestPressure {
  readonly #now: () => number;
  readonly #backgroundLimit: number;
  readonly #windowMs: number;
  readonly #gapMs: number;
  #nextStart = 0;
  #sent: number[] = [];
  #cooldownUntil = 0;
  #limiter: RateLimiter = "unknown";
  #held = 0;
  #claim: SeriesClaim | null = null;

  constructor(now: () => number = Date.now, backgroundLimit = BACKGROUND_REQUESTS_PER_WINDOW, pace: { windowMs: number; gapMs: number } = { windowMs: PRESSURE_WINDOW_MS, gapMs: 0 }) {
    this.#now = now;
    this.#backgroundLimit = backgroundLimit;
    this.#windowMs = pace.windowMs;
    this.#gapMs = pace.gapMs;
  }

  /** Time in ms before the next background request may start, so that a burst stays below the limit per second. */
  spacing(): number {
    const now = this.#now();
    const start = Math.max(now, this.#nextStart);
    this.#nextStart = start + this.#gapMs;
    return start - now;
  }

  /** Wait in ms before `count` more background requests fit. `key` names a series lookup: its own claim does not count against it. */
  #delay(count: number, key?: string): number {
    const now = this.#now();
    while (this.#sent.length && this.#sent[0]! <= now - this.#windowMs) this.#sent.shift();
    if (this.#cooldownUntil > now) return this.#cooldownUntil - now;
    if (this.#claim && this.#claim.until <= now) this.#claim = null;
    const claimed = this.#claim && this.#claim.key !== key ? this.#claim.count : 0;
    const excess = this.#sent.length + this.#held + claimed + count - this.#backgroundLimit;
    if (excess <= 0) return 0;
    // Held and claimed slots have no send timestamp yet: wait at least one full window for them.
    return (this.#sent[excess - 1] ?? now) + this.#windowMs - now;
  }

  admit(priority: RequestPriority, count = 1): number {
    const delay = this.#delay(count);
    if (priority === "background" && delay) return delay;
    for (let i = 0; i < count; i++) this.#sent.push(this.#now());
    return 0;
  }

  #checkCooldown(): void {
    const cooldown = this.cooldownMs();
    if (cooldown) throw new Error(`deferred: provider cooldown; retry_after_ms=${cooldown}; limiter=${this.#limiter}`);
  }

  /**
   * A background series lookup: the show page, then its season pages. The lookup holds only the
   * slots it needs. At the start it holds one slot for the show page, or its full known demand when
   * an earlier attempt was deferred. `reserve(n)` holds the season pages before they are sent; when
   * they do not fit, the lookup is deferred and claims its demand, so later background work cannot
   * take that room again before it returns. Each `send()` charges one request at the time it starts.
   * Unused slots are released when the lookup ends, also after a fault.
   */
  async withSeries<T>(key: string, read: (send: () => void, reserve: (count: number) => void) => Promise<T>): Promise<T> {
    this.#checkCooldown();
    const claimed = this.#claim?.key === key && this.#claim.until > this.#now() ? this.#claim.count : 0;
    let remaining = Math.max(1, claimed);
    const wait = this.#delay(remaining, key);
    if (wait) {
      // Operator traffic can delay the same claim by another full window.
      if (claimed && this.#claim) this.#claim.until = this.#now() + wait + CLAIM_GRACE_MS;
      throw new Error(`deferred: background metadata budget in use; retry_after_ms=${wait}`);
    }
    if (claimed) this.#claim = null;
    this.#held += remaining;
    const reserve = (count: number) => {
      const extra = count - remaining;
      if (extra <= 0) return;
      this.#checkCooldown();
      const delay = this.#delay(extra, key);
      if (delay) {
        // The retry sends the show page again, then the season pages.
        const demand = 1 + count;
        // #held still includes this lookup's unused slots until finally runs.
        const retry = this.#delay(demand - remaining, key);
        if (!this.#claim || this.#claim.key === key || this.#claim.until <= this.#now()) {
          this.#claim = { key, count: demand, until: this.#now() + retry + CLAIM_GRACE_MS };
        }
        throw new Error(`deferred: background metadata budget in use; retry_after_ms=${retry}`);
      }
      remaining += extra;
      this.#held += extra;
    };
    try {
      return await read(() => {
        this.#checkCooldown();
        if (!remaining) {
          // A request beyond the held slots (for example a fallback show page) needs a free slot now.
          const delay = this.#delay(1, key);
          if (delay) throw new Error(`deferred: background metadata budget in use; retry_after_ms=${delay}`);
          remaining = 1;
          this.#held++;
        }
        remaining--;
        this.#held--;
        this.#sent.push(this.#now());
      }, reserve);
    } finally {
      this.#held -= remaining;
    }
  }

  /** Records HTTP 429 and returns the cooldown in ms. A longer earlier cooldown stays. */
  limited(retryAfter: string | null | undefined, limiter: RateLimiter = "unknown"): number {
    const now = this.#now();
    const until = now + retryAfterMs(retryAfter, now);
    if (until > this.#cooldownUntil || this.#cooldownUntil <= now) {
      this.#cooldownUntil = until;
      this.#limiter = limiter;
    }
    return this.#cooldownUntil - now;
  }

  /** The limit that started the current cooldown. */
  limiter(): RateLimiter {
    return this.#limiter;
  }

  /** Remaining cooldown in ms, 0 when none. */
  cooldownMs(): number {
    return Math.max(0, this.#cooldownUntil - this.#now());
  }
}
