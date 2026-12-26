import { AsyncLocalStorage } from "node:async_hooks";

// Only the caller that owns this lookup should report its wait. Scans and
// scheduled refreshes may use the same provider at the same time.
export const metadataWait = new AsyncLocalStorage<(retryAt: number | null, reason?: MetadataWaitReason) => void>();

/**
 * Why a background lookup waits. "budget": Tantalar's own background request budget is in use, and no provider
 * refused anything. "gateway", "tmdb", "unknown": the limit that sent HTTP 429, from the plugin's limiter tag.
 */
export type MetadataWaitReason = "budget" | "gateway" | "tmdb" | "unknown";

export function metadataWaitReason(message: string): MetadataWaitReason {
  if (/^deferred: background metadata budget in use;/.test(message)) return "budget";
  const limiter = /; limiter=(gateway|tmdb|unknown)(?:;|$)/.exec(message)?.[1];
  return (limiter as MetadataWaitReason | undefined) ?? "unknown";
}

/** Background metadata pacing. Tests replace sleep so they do not wait for real time. */
export const identificationPacing = {
  sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  /** Attempts for one metadata call before the file is left for the next scan. */
  maxAttempts: 8,
  maxWaitMs: 5 * 60_000,
};

/**
 * Library scans and scheduled refreshes share the provider budget with operator searches. The metadata plugin defers
 * scan calls when the background share is in use and after HTTP 429. Wait and retry the same
 * call, so a temporary limit slows the scan instead of leaving files unmatched.
 */
export async function paced<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/^(?:deferred|rate_limited):/.test(message) || attempt >= identificationPacing.maxAttempts) throw error;
      const requested = Number(/retry_after_ms=(\d+)/.exec(message)?.[1] ?? 60_000);
      const delay = Math.min(identificationPacing.maxWaitMs, Math.max(1000, requested));
      const report = metadataWait.getStore();
      report?.(Date.now() + delay, metadataWaitReason(message));
      try { await identificationPacing.sleep(delay); } finally { report?.(null); }
    }
  }
}
