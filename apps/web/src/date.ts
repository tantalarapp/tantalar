type DateValue = string | number | Date | null | undefined;

function validDate(value: DateValue): Date | null {
  const date = value instanceof Date ? value : new Date(value ?? "");
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatShortDate(value: DateValue): string {
  return validDate(value)?.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }) ?? "—";
}

/** For a `YYYY-MM-DD` date. It has no time zone, so the day never shifts. */
export function formatCalendarDate(value: string): string {
  return validDate(`${value}T00:00:00Z`)?.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }) ?? value;
}

export function formatDateTime(value: DateValue): string {
  return validDate(value)?.toLocaleString() ?? "—";
}

/** The clock time, with the day when it is not today. Null without a valid time. */
export function formatUpcomingTime(value: DateValue): string | null {
  const date = value ? validDate(value) : null;
  if (!date) return null;
  const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}
