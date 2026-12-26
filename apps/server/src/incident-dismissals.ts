import { Type } from "@sinclair/typebox";

/**
 * Per-user dismissal of System Health incidents, stored in the user's
 * ui-preferences document under `incidentDismissals`.
 *
 * - `through`: every incident that occurred at or before this time is dismissed
 *   ("Dismiss all"). The client sends the newest occurredAt it showed, never its
 *   own clock, so a failure that arrives later stays visible.
 * - `ids`: incidents dismissed one at a time. IDs are event or audit-log IDs.
 *
 * Dismissal only hides an incident. Events and audit records are not changed.
 */
export type IncidentDismissals = { through: string | null; ids: string[] };

export const INCIDENT_DISMISSALS_KEY = "incidentDismissals";
/** Incidents older than seven days leave the list anyway, so a short list is enough. */
export const MAX_DISMISSED_INCIDENT_IDS = 500;

const IsoTime = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?(Z|[+-]\\d{2}:\\d{2})$", maxLength: 40 });
export const IncidentDismissalsSchema = Type.Object({
  through: Type.Union([IsoTime, Type.Null()]),
  ids: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: MAX_DISMISSED_INCIDENT_IDS }),
}, { additionalProperties: false });

export function readIncidentDismissals(value: unknown): IncidentDismissals {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { through: null, ids: [] };
  const record = value as Record<string, unknown>;
  const through = typeof record.through === "string" && !Number.isNaN(Date.parse(record.through)) ? record.through : null;
  const ids = Array.isArray(record.ids) ? record.ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
  return { through, ids: ids.slice(-MAX_DISMISSED_INCIDENT_IDS) };
}

/**
 * Combine two dismissal states. The result never shows an incident that either
 * state hides, so concurrent saves from two tabs cannot undo each other.
 */
export function mergeIncidentDismissals(current: IncidentDismissals, incoming: IncidentDismissals): IncidentDismissals {
  const through = [current.through, incoming.through]
    .filter((value): value is string => value !== null)
    .reduce<string | null>((latest, value) => latest === null || Date.parse(value) > Date.parse(latest) ? value : latest, null);
  const ids = [...new Set([...current.ids, ...incoming.ids])].slice(-MAX_DISMISSED_INCIDENT_IDS);
  return { through, ids };
}
