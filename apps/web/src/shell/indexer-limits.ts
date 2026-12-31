import type { IndexerRecord } from "../api";
import { formatUpcomingTime } from "../date";

/** The automatic limits of one indexer, in the order of the form. An empty field uses `initial`. */
export const REQUEST_LIMITS = [
  { key: "automaticPerHour", label: "Automatic requests per hour", description: "One search can use more than one request. 0 means no limit.", initial: 20, min: 0 },
  { key: "automaticPerDay", label: "Automatic requests per day", description: "0 means no limit.", initial: 400, min: 0 },
  { key: "spacingSeconds", label: "Seconds between requests", description: "Your own searches wait too. 0 means no wait.", initial: 3, min: 0 },
  { key: "repeatHours", label: "Hours before a search repeats", description: "For automatic searches that found nothing. 0 means no wait.", initial: 24, min: 0 },
  { key: "recoveryMinutes", label: "Minutes to pause after a refusal", description: "Repeated refusals increase the pause. With 0, this indexer skips the rest of the batch. Its own waiting time always applies.", initial: 60, min: 0 },
] as const;

type RequestLimitKey = (typeof REQUEST_LIMITS)[number]["key"];
export type RequestLimits = Record<RequestLimitKey, number>;
/** The form keeps an empty field as "". */
export type RequestLimitFields = Record<RequestLimitKey, number | "">;

const each = <T>(value: (limit: (typeof REQUEST_LIMITS)[number]) => T) =>
  Object.fromEntries(REQUEST_LIMITS.map((limit) => [limit.key, value(limit)])) as Record<RequestLimitKey, T>;

/** The saved limits. A record from an older version has none, so it shows the initial values. */
export const savedRequestLimits = (limits?: Partial<RequestLimits>): RequestLimits => each(({ key, initial }) => limits?.[key] ?? initial);

export const requestLimitsToSave = (fields: RequestLimitFields): RequestLimits =>
  each(({ key, initial, min }) => { const value = fields[key]; return value === "" ? initial : Math.max(min, value); });

/** What an indexer can still do, or why it waits. Null when the server does not count its requests. */
export function describeAllowance({ allowance, limits, searchModes }: Pick<IndexerRecord, "allowance" | "limits" | "searchModes">): { readonly text: string; readonly tone: "neutral" | "warning" } | null {
  if (!allowance) return null;
  const { reason, recoverAt, remainingHour, remainingDay } = allowance;
  const time = formatUpcomingTime(recoverAt);
  const until = time ? ` until ${time}` : "";
  // These two also stop a search by hand.
  if (reason === "provider") return { text: `Indexer paused all searches${until}`, tone: "warning" };
  if (reason === "window") return { text: `All searches paused${until}, window full`, tone: "neutral" };
  if (searchModes?.automatic === false) return { text: "Off", tone: "neutral" };
  if (reason) return { text: `Paused${until}, ${reason === "hour" ? "hourly" : "daily"} limit reached`, tone: "neutral" };
  const saved = savedRequestLimits(limits);
  const left = [
    remainingHour === null ? null : { count: `${remainingHour} of ${saved.automaticPerHour}`, period: "per hour" },
    remainingDay === null ? null : { count: `${remainingDay} of ${saved.automaticPerDay}`, period: "per day" },
  ].filter((part) => part !== null);
  return { text: left.map(({ count, period }, index) => `${count}${index ? "" : " left"} ${period}`).join(", ") || "No limit", tone: "neutral" };
}
