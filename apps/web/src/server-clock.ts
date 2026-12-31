/**
 * Tracks the difference between server HTTP Date timestamps and the browser
 * clock so ETA countdowns stay accurate when the browser clock is skewed.
 */

/** Ignore sub-2s jitter from HTTP Date 1-second resolution; compensate larger browser clock skew. */
const SERVER_CLOCK_SKEW_THRESHOLD_MS = 2_000;
let serverClockOffsetMs = 0;

/** Record the difference between server HTTP Date and the browser clock. */
export function recordServerClock(dateHeader: string | null | undefined, clientNowMs = Date.now()): void {
  if (!dateHeader) return;
  const serverMs = Date.parse(dateHeader);
  if (!Number.isFinite(serverMs)) return;
  const offset = serverMs - clientNowMs;
  serverClockOffsetMs = Math.abs(offset) >= SERVER_CLOCK_SKEW_THRESHOLD_MS ? offset : 0;
}

/** Current server-aligned timestamp in ms (adjusts for browser clock skew when known). */
export function serverNow(clientNowMs = Date.now()): number {
  return clientNowMs + serverClockOffsetMs;
}

/** Reset the measured server clock offset (used by tests). */
export function resetServerClockOffset(): void {
  serverClockOffsetMs = 0;
}
