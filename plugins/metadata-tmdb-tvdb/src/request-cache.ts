/**
 * Shared provider responses. Callers that ask for the same provider URL at the same time share
 * one request. Successful search responses stay for a short time, bounded by entry count, so
 * repeated searches from operators, other users and library scans reuse one provider request.
 * Failures are never kept.
 */

export const SEARCH_CACHE_TTL_MS = 60 * 60_000;
export const SEARCH_CACHE_MAX_ENTRIES = 256;

export class SharedRequests<T> {
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  #entries = new Map<string, { value: T; expiresAt: number }>();
  #inflight = new Map<string, Promise<T>>();

  constructor(now: () => number = Date.now, ttlMs = SEARCH_CACHE_TTL_MS, maxEntries = SEARCH_CACHE_MAX_ENTRIES) {
    this.#now = now;
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
  }

  /** A kept successful value, or undefined. */
  cached(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    if (entry.expiresAt <= this.#now()) return undefined;
    this.#entries.set(key, entry);
    return entry.value;
  }

  pending(key: string): Promise<T> | undefined {
    return this.#inflight.get(key);
  }

  /** Starts one request for the key. Keeps the value when `keep` is true and the request succeeds. */
  start(key: string, load: () => Promise<T>, keep: boolean): Promise<T> {
    const request = load();
    this.#inflight.set(key, request);
    const clearPending = () => {
      if (this.#inflight.get(key) === request) this.#inflight.delete(key);
    };
    request.then(value => {
      // A clear() during the request (new credentials) discards the result.
      if (keep && this.#inflight.get(key) === request) {
        this.#entries.delete(key);
        this.#entries.set(key, { value, expiresAt: this.#now() + this.#ttlMs });
        while (this.#entries.size > this.#maxEntries) this.#entries.delete(this.#entries.keys().next().value!);
      }
      clearPending();
    }, clearPending);
    return request;
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
    this.#inflight.clear();
  }
}
