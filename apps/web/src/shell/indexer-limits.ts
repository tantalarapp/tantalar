import type { IndexerRecord } from "../api";
import { formatUpcomingTime } from "../date";
import { serverNow } from "../server-clock";
import { grabPauseNow, pausedIndexers, type PausedIndexer } from "./indexer-health";

/** The timing of the requests to one indexer. An empty field uses `initial`. */
export const REQUEST_TIMING = {
  spacingSeconds: { label: "Seconds between requests", description: "Your own searches wait too. Raise it if the indexer asks for a longer wait. 0 means no wait.", initial: 3 },
  repeatHours: { label: "Hours before a search repeats", description: "For automatic searches that found nothing suitable. The wait doubles each time, up to 8 times and 7 days. 0 means no wait.", initial: 24 },
  recoveryMinutes: { label: "Minutes to pause after a refusal", description: "Used when the indexer refuses a request and gives no waiting time. Repeated refusals increase the pause. With 0, this indexer skips the rest of the batch.", initial: 60 },
} as const;

export type TimingKey = keyof typeof REQUEST_TIMING;
export type RequestTiming = Record<TimingKey, number>;
/** The form keeps an empty field as "". */
export type RequestTimingFields = Record<TimingKey, number | "">;

const each = (value: (key: TimingKey) => number): RequestTiming =>
  ({ spacingSeconds: value("spacingSeconds"), repeatHours: value("repeatHours"), recoveryMinutes: value("recoveryMinutes") });

/** The saved timing. A record from an older version has none, so it shows the initial values. */
export const savedTiming = (limits?: Partial<RequestTiming>): RequestTiming => each((key) => limits?.[key] ?? REQUEST_TIMING[key].initial);

export const timingToSave = (fields: RequestTimingFields): RequestTiming =>
  each((key) => { const value = fields[key]; return value === "" ? REQUEST_TIMING[key].initial : Math.min(1_000_000, Math.max(0, value)); });

const PAUSE_REASONS: Record<PausedIndexer["reason"], string> = {
  provider: "Limited by indexer",
  window: "Account search limit",
  hour: "Saved hourly limit",
  day: "Saved daily limit",
  grabs: "Account grab limit",
  "grabs-refused": "Grabs limited by indexer",
};

/** "24 hours", "20 seconds". The server counts back from now, so a period never starts at midnight. */
export function describePeriod(ms: number): string {
  const [size, unit] = ms >= 3_600_000 && ms % 3_600_000 === 0 ? [3_600_000, "hour"] : ms > 60_000 && ms % 60_000 === 0 ? [60_000, "minute"] : [1_000, "second"];
  const count = ms / size;
  return `${count.toLocaleString()} ${unit}${count === 1 ? "" : "s"}`;
}

/** The saved grab limit. A record from an older version has none. */
export const savedGrabLimit = (limits: IndexerRecord["limits"]) => ({ limit: limits.maxGrabsPerWindow ?? 0, periodMs: limits.grabWindowMs ?? 86_400_000 });

/** What is used of the grab limit, or null when the server does not count grabs. */
export function describeGrabs({ grabs, limits }: Pick<IndexerRecord, "grabs" | "limits">): { readonly label: string; readonly value: string } | null {
  if (!grabs) return null;
  const { limit, periodMs } = savedGrabLimit(limits);
  const used = grabs.used.toLocaleString();
  return { label: `Grabs, past ${describePeriod(periodMs)}`,
    value: !limit ? `${used}` : grabs.used >= limit ? `Limit of ${limit.toLocaleString()} reached` : `${used} of ${limit.toLocaleString()} used` };
}

/**
 * Who stopped the requests, then why. Tantalar stops only at a limit that a person entered for the account at the
 * indexer. Each other pause starts with a refusal of the indexer.
 */
export function pauseCause({ limits }: Pick<IndexerRecord, "limits">, reason: PausedIndexer["reason"]): string {
  const reached = (limit: number, periodMs: number) => `${limit.toLocaleString()}/${limit.toLocaleString()} in ${describePeriod(periodMs)}`;
  const grabs = savedGrabLimit(limits);
  if (reason === "hour") return `Tantalar paused automatic searches. Saved hourly limit reached (${reached(limits.automaticPerHour ?? 0, 3_600_000)}).`;
  if (reason === "day") return `Tantalar paused automatic searches. Saved daily limit reached (${reached(limits.automaticPerDay ?? 0, 86_400_000)}).`;
  if (reason === "window") return `Tantalar paused searches. Account search limit reached (${reached(limits.maxSearchesPerWindow, limits.windowMs)}).`;
  if (reason === "grabs") return `Tantalar paused download requests (grabs). Account grab limit reached (${reached(grabs.limit, grabs.periodMs)}).`;
  return reason === "provider" ? "The indexer accepts no more requests now, so Tantalar waits." : "The indexer accepts no more download requests (grabs) now, so Tantalar waits.";
}

/** When a grab is possible again, if a longer pause of searches is the one that the status shows. */
export function describeNextGrab(indexer: IndexerRecord): { readonly label: string; readonly value: string } | null {
  const pause = grabPauseNow(indexer);
  if (!pause || pausedIndexers([indexer])[0]?.reason === pause.reason) return null;
  const time = formatUpcomingTime(pause.recoverAt);
  return { label: "Next grab", value: time ? `From ${time}` : "Paused, end not known" };
}

/** The cause and the end of a pause, always together. */
export function describePause({ reason, recoverAt }: Pick<PausedIndexer, "reason" | "recoverAt">): string {
  const time = formatUpcomingTime(recoverAt);
  return `${PAUSE_REASONS[reason]} · ${time ? `Until ${time}` : "Paused"}`;
}

/** The saved limits that searches use now, with what is left of each one. An indexer without a limit has none. */
export function usedLimits({ allowance, limits }: Pick<IndexerRecord, "allowance" | "limits">) {
  return [
    { reason: "window" as const, what: "searches", limit: limits.maxSearchesPerWindow, periodMs: limits.windowMs, left: allowance?.remainingWindow },
    { reason: "hour" as const, what: "automatic requests", limit: limits.automaticPerHour ?? 0, periodMs: 3_600_000, left: allowance?.remainingHour },
    { reason: "day" as const, what: "automatic requests", limit: limits.automaticPerDay ?? 0, periodMs: 86_400_000, left: allowance?.remainingDay },
  ].flatMap(({ left, ...row }) => row.limit && typeof left === "number" ? [{ ...row, left }] : []);
}

/** What is left of each saved limit, or null without one. */
export const searchesLeft = (indexer: Pick<IndexerRecord, "allowance" | "limits">): string | null =>
  usedLimits(indexer).map(({ what, limit, periodMs, left }) => `${left.toLocaleString()} of ${limit.toLocaleString()} ${what} left in ${describePeriod(periodMs)}`).join(", ") || null;

/** If automatic searches use an indexer now, or why they wait. Null when the server does not count its requests. */
export function describeAllowance(indexer: IndexerRecord): { readonly text: string; readonly tone: "neutral" | "warning" } | null {
  if (!indexer.allowance) return null;
  const [pause] = pausedIndexers([indexer]);
  if (pause) return { text: describePause(pause), tone: "warning" };
  return { text: !indexer.enabled || indexer.searchModes?.automatic === false ? "Off" : searchesLeft(indexer) ?? "Ready", tone: "neutral" };
}

/** If a search by hand can use this indexer now. */
export function describeManual(indexer: IndexerRecord, now = serverNow()): { readonly text: string; readonly possible: boolean } {
  if (!indexer.enabled || indexer.searchModes?.interactive === false) return { text: "Searches by hand are off for this indexer.", possible: false };
  if (indexer.manualFrom && Date.parse(indexer.manualFrom) > now) {
    return { text: `Searches by hand wait until ${formatUpcomingTime(indexer.manualFrom)} too.`, possible: false };
  }
  if (grabPauseNow(indexer, now)) {
    return { text: "You can still search by hand, but not download from this indexer.", possible: true };
  }
  return { text: "You can still search by hand.", possible: true };
}

/** If the indexer answered the last request. This does not depend on the limits. */
export function describeConnection(indexer: IndexerRecord): { readonly text: string; readonly tone: "neutral" | "warning" } | null {
  const { contact, protocol, hasApiKey } = indexer;
  if (contact === undefined) return null;
  if (protocol !== "site" && !hasApiKey) return { text: "No API key saved", tone: "warning" };
  if (contact === null) return { text: "No requests yet", tone: "neutral" };
  const time = formatUpcomingTime(contact.at);
  const at = time ? ` at ${time}` : "";
  if (contact.state === "auth_failed") return { text: `API key refused${at}`, tone: "warning" };
  if (contact.state === "unreachable") return { text: `No answer${at}`, tone: "warning" };
  if (contact.state === "failed") return { text: `Request failed${at}`, tone: "warning" };
  return { text: `Answered${at}`, tone: "neutral" };
}
