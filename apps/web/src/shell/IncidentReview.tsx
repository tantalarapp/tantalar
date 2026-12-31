import { SidePane } from "../components/SidePane";
import { useContext, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Text, VisuallyHidden } from "@mantine/core";
import { api, type DiagnosticsReport } from "../api";
import { StatusIndicator } from "../components/StatusIndicator";
import { CollectionUserContext } from "../admin/DenseGrid";
import type { ControlArea, ControlChild } from "./ControlSurface";
import "./incident-review.css";

/*
 * Incident review and dismissal for Overview and System Health.
 *
 * A dismissal hides an incident for the signed-in user only. It is stored in the
 * user's ui-preferences document (key `incidentDismissals`), so it survives a
 * refresh and other devices. Events and audit records do not change.
 *
 * - Dismiss: hides one incident by its stable event or audit ID.
 * - Dismiss all: hides each incident that occurred at or before the newest one on
 *   screen, including incidents past the five that the server lists. A failure
 *   that arrives later stays visible, also for the same movie.
 */

type Navigate = (area: ControlArea, child?: ControlChild) => void;
export type Incident = DiagnosticsReport["recentIncidents"][number];
type Dismissals = { through: string | null; ids: string[] };

const DIAGNOSTICS_KEY = ["admin", "diagnostics", "snapshot"] as const;
const PREFERENCE = "incidentDismissals";
const NONE: Dismissals = { through: null, ids: [] };

function readDismissals(value: unknown): Dismissals {
  if (!value || typeof value !== "object" || Array.isArray(value)) return NONE;
  const record = value as Record<string, unknown>;
  return {
    through: typeof record.through === "string" && !Number.isNaN(Date.parse(record.through)) ? record.through : null,
    ids: Array.isArray(record.ids) ? record.ids.filter((id): id is string => typeof id === "string") : [],
  };
}

/** Mirrors the server merge: a merge never shows an incident that either side hides. */
function mergeDismissals(a: Dismissals, b: Dismissals): Dismissals {
  const through = a.through === null ? b.through : b.through === null ? a.through
    : Date.parse(b.through) > Date.parse(a.through) ? b.through : a.through;
  return { through, ids: [...new Set([...a.ids, ...b.ids])] };
}

function isDismissed(incident: Incident, state: Dismissals) {
  return state.ids.includes(incident.id) || (state.through !== null && Date.parse(incident.occurredAt) <= Date.parse(state.through));
}

export type IncidentDismissal = ReturnType<typeof useIncidentDismissals>;

export function useIncidentDismissals() {
  const userId = useContext(CollectionUserContext);
  const client = useQueryClient();
  const key = ["admin", "incident-dismissals", userId] as const;
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // Saves that have not finished. They hide incidents at once and leave on success or failure.
  const [pending, setPending] = useState<readonly Dismissals[]>([]);
  const query = useQuery({
    queryKey: key,
    enabled: Boolean(userId),
    // The cache holds only saved dismissals. The server only adds to them, so a read that
    // started before a save merges into the newer cache and cannot drop that save.
    queryFn: async () => {
      const server = readDismissals((await api.uiPreferences(userId!)).preferences[PREFERENCE]);
      return mergeDismissals(client.getQueryData<Dismissals>(key) ?? NONE, server);
    },
    staleTime: 60_000,
  });
  const state = pending.reduce(mergeDismissals, query.data ?? NONE);

  /** The report's incidents without the dismissed ones, with a count that includes unlisted incidents. */
  const visible = (report: DiagnosticsReport) => {
    const incidents = report.recentIncidents.filter((incident) => !isDismissed(incident, state));
    const reported = report.recentIncidentTotal ?? report.recentIncidents.length;
    // The server lists the newest incidents, so a Dismiss all that hides a listed incident hides every unlisted one too.
    const allOlderHidden = state.through !== null && report.recentIncidents.some((incident) => Date.parse(incident.occurredAt) <= Date.parse(state.through!));
    const total = allOlderHidden ? incidents.length : Math.max(incidents.length, reported - (report.recentIncidents.length - incidents.length));
    return { incidents, total };
  };

  const save = async (patch: Dismissals, message: string) => {
    if (!userId) return;
    setPending((current) => [...current, patch]);
    setError(null);
    setAnnouncement(message);
    try {
      await client.cancelQueries({ queryKey: DIAGNOSTICS_KEY });
      const saved = await api.saveUiPreferences(userId, { [PREFERENCE]: patch });
      client.setQueryData<Dismissals>(key, (current) => mergeDismissals(current ?? NONE, readDismissals(saved.preferences?.[PREFERENCE])));
    } catch {
      setAnnouncement("");
      setError("The dismissal was not saved. Try again.");
    } finally {
      setPending((current) => current.filter((item) => item !== patch));
      // The server fills the list again from older incidents that were not listed.
      void client.invalidateQueries({ queryKey: DIAGNOSTICS_KEY });
    }
  };

  return {
    enabled: Boolean(userId),
    visible,
    isDismissed: (incident: Incident) => isDismissed(incident, state),
    dismiss: (incident: Incident) => save({ through: null, ids: [incident.id] }, `${incidentName(incident.type)} dismissed.`),
    /** Dismisses the shown incidents and every older one. */
    dismissAll: (shown: readonly Incident[]) => {
      if (shown.length === 0) return Promise.resolve();
      const newest = shown.reduce((latest, incident) => Date.parse(incident.occurredAt) > Date.parse(latest.occurredAt) ? incident : latest);
      return save({ through: newest.occurredAt, ids: shown.map((incident) => incident.id) }, "Recent incidents dismissed.");
    },
    error,
    announcement,
  };
}

function humanize(type: string) {
  return type.replace(/^dev\.tantalar\.event\./, "").split(/[.-]/).map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(" ");
}

export function incidentName(type: string) {
  switch (type) {
    case "client.incident.reported": return "Browser error";
    case "dev.tantalar.event.download.failed": return "Download failed";
    case "dev.tantalar.event.import.failed": return "Import failed";
    case "dev.tantalar.event.plugin.failed": return "Plugin failed";
    default: return humanize(type);
  }
}

function incidentSubject(subject: string) {
  const movie = /^movie-(.+)-(\d{4})$/.exec(subject);
  return movie ? `${humanize(movie[1]!)} (${movie[2]})` : subject;
}

function incidentTime(value: string) {
  return new Date(value).toLocaleString();
}

export function incidentLabel(incident: Incident) {
  return `${incidentName(incident.type)}, ${incidentTime(incident.occurredAt)}`;
}

/**
 * Moves focus when a dismissed control leaves the page: to the dismiss control
 * now at the same position, or to the first fallback element that exists.
 */
function focusAfterDismiss(trigger: HTMLElement, container: HTMLElement | null, index: number, fallbacks: readonly string[]) {
  let frames = 0;
  const step = () => {
    // Wait for the render that removes the dismissed control.
    if (trigger.isConnected && frames++ < 30) { requestAnimationFrame(step); return; }
    const controls = container?.isConnected ? [...container.querySelectorAll<HTMLElement>("[data-incident-dismiss]")] : [];
    const next = controls[Math.min(index, controls.length - 1)];
    if (next) { next.focus(); return; }
    for (const selector of fallbacks) {
      const target = document.querySelector<HTMLElement>(selector);
      if (!target) continue;
      if (!target.matches("button, a, input, select, textarea, [tabindex]")) target.setAttribute("tabindex", "-1");
      target.focus();
      return;
    }
  };
  requestAnimationFrame(step);
}

/** Announces each dismissal and shows a failed save. Render it once on each page. */
export function IncidentDismissalStatus({ dismissal }: { dismissal: IncidentDismissal }) {
  return (
    <>
      <VisuallyHidden role="status" aria-live="polite">{dismissal.announcement}</VisuallyHidden>
      {dismissal.error ? <Text role="alert" size="sm" className="incident-dismiss-error">{dismissal.error}</Text> : null}
    </>
  );
}

/** The incident dialog. `open(items, true)` reviews all incidents and offers Dismiss all. */
export function useIncidentReview(onNavigate: Navigate, dismissal: IncidentDismissal) {
  // Keep the selected records stable when diagnostics refresh in the background.
  const [selection, setSelection] = useState<{ items: readonly Incident[]; all: boolean }>({ items: [], all: false });
  const list = useRef<HTMLOListElement>(null);
  const shown = selection.items.filter((incident) => !dismissal.isDismissed(incident));
  const close = () => setSelection({ items: [], all: false });
  const open = (items: readonly Incident[], all = false) => setSelection({ items, all });
  const dismissOne = (incident: Incident, index: number) => {
    // When the last incident goes, the dialog closes and returns focus by itself.
    if (shown.length > 1) {
      // Keep Escape within the pane even before the next animation frame.
      const controls = list.current?.querySelectorAll<HTMLButtonElement>("[data-incident-dismiss]");
      (controls?.[index + 1] ?? controls?.[index - 1])?.focus();
    } else close();
    void dismissal.dismiss(incident);
  };
  const dialog = (
    <SidePane opened={shown.length > 0} onClose={close} title="Recent incidents" closeLabel="Close incidents" size="lg">
      <ol className="incident-list" ref={list}>
        {shown.map((incident, index) => (
          <li key={incident.id}>
            <Group gap={4} justify="space-between" wrap="nowrap" align="baseline">
              <Text fw={600}>{incidentName(incident.type)}</Text>
              <Text component="time" dateTime={incident.occurredAt} size="xs" c="var(--tantalar-color-text-dimmed)">{incidentTime(incident.occurredAt)}</Text>
            </Group>
            {incident.subject && <Text size="sm">{incidentSubject(incident.subject)}</Text>}
            {incident.route && <Text size="sm">{incident.route === "/#/admin/audit/log" ? "Audit log" : incident.route}</Text>}
            {incident.message && <Text size="sm" c="var(--tantalar-color-text-dimmed)">{incident.message}</Text>}
            {dismissal.enabled ? (
              <button type="button" className="incident-dismiss" data-incident-dismiss
                aria-label={`Dismiss ${incidentLabel(incident)}`} onClick={() => dismissOne(incident, index)}>Dismiss</button>
            ) : null}
          </li>
        ))}
      </ol>
      {dismissal.error ? <Text role="alert" size="sm" mt="md" className="incident-dismiss-error">{dismissal.error}</Text> : null}
      <Group gap="sm" mt="md">
        {shown.some(i => /\.(download|import)\.failed$/.test(i.type)) &&
          <Button variant="default" onClick={() => { close(); onNavigate("acquisition", "downloads"); }}>Open Downloads</Button>}
        {shown.some(i => i.type === "dev.tantalar.event.plugin.failed") &&
          <Button variant="default" onClick={() => { close(); onNavigate("extensions"); }}>Open Plugins</Button>}
        {dismissal.enabled && selection.all && shown.length > 1 ? (
          <Button variant="subtle" color="gray" ml="auto" onClick={() => { close(); void dismissal.dismissAll(shown); }}>Dismiss all</Button>
        ) : null}
      </Group>
    </SidePane>
  );
  return { open, dialog };
}

/** Rows for the System Health "Recent incidents" table. */
export function IncidentRows({ incidents, dismissal, onView }: {
  incidents: readonly Incident[];
  dismissal: IncidentDismissal;
  onView: (incident: Incident) => void;
}) {
  return (
    <>
      {incidents.map((incident, index) => (
        <div key={incident.id} className="health-table__row health-incident-row" role="row" data-testid="health-row">
          <strong className="health-table__name" role="cell">{incidentName(incident.type)}</strong>
          <div className="health-table__detail" role="cell">
            <time dateTime={incident.occurredAt}>{incidentTime(incident.occurredAt)}</time>
            {incident.subject ? <span className="health-incident-row__subject">{incidentSubject(incident.subject)}</span> : null}
          </div>
          <div className="health-table__value" role="cell"><StatusIndicator tone="warning">Incident</StatusIndicator></div>
          <div className="health-table__action" role="cell">
            <button type="button" aria-label={`View details of ${incidentLabel(incident)}`} onClick={() => onView(incident)}>View details</button>
            {dismissal.enabled ? (
              <button type="button" data-incident-dismiss aria-label={`Dismiss ${incidentLabel(incident)}`}
                onClick={(event) => {
                  focusAfterDismiss(event.currentTarget, event.currentTarget.closest<HTMLElement>("[role='rowgroup']"), index, ["#health-recent-incidents"]);
                  void dismissal.dismiss(incident);
                }}>Dismiss</button>
            ) : null}
          </div>
        </div>
      ))}
    </>
  );
}

/** "Dismiss all" for a list of shown incidents. */
export function DismissAllIncidents({ incidents, total, dismissal, className, focusTo }: {
  incidents: readonly Incident[];
  /** All undismissed incidents, also those that are not listed. */
  total: number;
  dismissal: IncidentDismissal;
  className?: string;
  /** Selectors to focus, in order, after the control leaves the page. */
  focusTo: readonly string[];
}) {
  if (!dismissal.enabled || incidents.length === 0) return null;
  return (
    <button type="button" className={className}
      aria-label={total === 1 ? `Dismiss ${incidentLabel(incidents[0]!)}` : `Dismiss all ${total} recent incidents`}
      onClick={(event) => {
        focusAfterDismiss(event.currentTarget, null, 0, focusTo);
        void dismissal.dismissAll(incidents);
      }}>{total === 1 ? "Dismiss" : "Dismiss all"}</button>
  );
}
