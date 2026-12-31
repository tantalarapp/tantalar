import { basename } from "node:path";
import { PluginDocumentStore, type Db, type LibraryRecord, type MediaCatalogRecord } from "@tantalar/db";
import { EventTypes, seriesOfItemKey } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "./container.js";
import type { LibraryService } from "./library.js";
import { catalogIdentity } from "./catalog-identification.js";
import { withoutTags } from "./movie-evidence.js";
import type { EventBus } from "./events.js";
import { refreshManagedMetadata } from "./managed-metadata-refresh.js";
import { safeJobError, type Scheduler } from "./scheduler.js";
import { AUTO_RENAME_JOB, AUTO_RENAME_POLICY, FileMaintenance } from "./file-maintenance.js";

/** Names of missing titles for the confirmation of a person. An unmatched file has only the title in its name. */
async function missingNames(container: ServiceContainer, rows: readonly MediaCatalogRecord[], kind: LibraryRecord["kind"]): Promise<string[]> {
  const names = new Map<string, string>();
  const dated = (title: unknown, year: unknown) => `${String(title)}${year ? ` (${String(year)})` : ""}`;
  for (const [capability, operation, id] of [["movies", "list-movies", "movieId"], ["series", "list-series", "seriesId"]] as const) {
    if (!container.hasProviders(`dev.tantalar.capability.automation.${capability}`)) continue;
    const listed = await container.resolve(`dev.tantalar.capability.automation.${capability}`).invoke(operation, {}).catch(() => ({})) as Record<string, Record<string, unknown>[]>;
    for (const row of listed[capability] ?? []) names.set(String(row[id] ?? row.id), dated(row.title ?? row.name, row.year));
  }
  return rows.map(row => {
    const file = catalogIdentity(withoutTags(basename(row.path)), "", kind);
    return names.get(seriesOfItemKey(row.itemKey)) ?? dated(file.title || basename(row.path), file.year);
  }).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

export async function registerLibraryJobs(scheduler: Scheduler, library: LibraryService, container: ServiceContainer, bus: EventBus, db: Kysely<Db>) {
  const cursors = new PluginDocumentStore(db);
  const maintenance = new FileMaintenance(db, library, container, scheduler, bus);
  const declare = async () => {
    const libraries = await library.list();
    for (const lib of libraries) {
      const owner = `core.library.${lib.id}`;
      await scheduler.declareJob(owner, "rename", "every 24h", ({ runId, input, progress }) => {
        const ids = input?.fileIds;
        if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id => typeof id === "string"))) throw new Error("Invalid rename selection.");
        return maintenance.run(lib.id, "rename", runId, typeof input?.planToken === "string" ? input.planToken : undefined, ids, progress);
      }, { name: "Rename files", scope: lib.name, enabled: false, manualOnly: true, resource: `library:${lib.id}` });
      // Off by default. Only the library's rename settings turn it on or change its time.
      await scheduler.declareJob(owner, AUTO_RENAME_JOB, "daily 04:00", ({ runId }) => maintenance.autoRename(lib.id, runId),
        { name: "Automatic renames", scope: lib.name, enabled: false, policy: AUTO_RENAME_POLICY, resource: `library:${lib.id}` });
      await maintenance.syncSchedule(lib.id);
      await scheduler.declareJob(owner, "recycle-cleanup", "daily 04:30", ({ runId, input }) => maintenance.run(lib.id, "recycle", runId, typeof input?.planToken === "string" ? input.planToken : undefined),
        { name: "Recycle-bin cleanup", scope: lib.name, resource: `library:${lib.id}` });
      // Imports update the catalog immediately. Reconcile external changes once a week.
      await scheduler.declareJob(owner, "scan", "every 168h", async ({ runId, trigger, input }) => {
        if (!(await library.get(lib.id)).enabled) return { state: "skipped", outcome: "Library is disabled." };
        // Only the run that a person confirmed removes many missing titles, never a later retry of it.
        const confirmed = trigger === "manual" && typeof input?.removeMissingTitles === "string" ? input.removeMissingTitles : undefined;
        const { errors, notice, missing, ...counts } = await library.rescan(lib.id, runId, confirmed);
        // The scan is complete without this. The next scan tries again.
        await maintenance.removeStoppedCopies(lib.id).catch(() => undefined);
        return { state: errors.length ? "partial" : "succeeded", outcome: notice ?? `${counts.checked} checked, ${counts.discovered} added, ${counts.missingRemoved} missing records removed, ${errors.length} errors.`, counts,
          // The notice is the outcome, so the reasons do not repeat it.
          reasons: notice ? errors.filter(error => !notice.includes(error)) : errors,
          ...(missing ? { missing: { titles: missing.titles.length, list: missing.list, names: (await missingNames(container, missing.titles, lib.kind)).slice(0, 5) } } : {}) };
      }, { name: "Library scan", scope: lib.name, resource: `library:${lib.id}` });
      await scheduler.declareJob(owner, "metadata-refresh", "daily 03:00", async ({ runId }) => {
        if (!(await library.get(lib.id)).enabled) return { state: "skipped", outcome: "Library is disabled." };
        if (!container.hasProviders("dev.tantalar.capability.metadata-provider")) return { state: "blocked", outcome: "Metadata provider is unavailable. Check Media → Metadata." };
        const items: Array<{ id: string; kind: "movie" | "series" }> = [];
        for (const kind of ["movie", "series"] as const) {
          const capability = `dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`;
          if (!container.hasProviders(capability)) continue;
          const result = await container.resolve(capability).invoke(kind === "movie" ? "list-movies" : "list-series", {}) as { movies?: Record<string, unknown>[]; series?: Record<string, unknown>[] };
          for (const row of (kind === "movie" ? result.movies : result.series) ?? []) {
            const id = row[kind === "movie" ? "movieId" : "seriesId"] ?? row.id;
            if (row.destinationLibraryId === lib.id && typeof id === "string") items.push({ id, kind });
          }
        }
        items.sort((a, b) => a.id.localeCompare(b.id));
        const cursor = (await cursors.get(owner, "metadata-cursor"))?.doc;
        const ordered = [...items.filter(i => typeof cursor !== "string" || i.id > cursor), ...items.filter(i => typeof cursor === "string" && i.id <= cursor)].slice(0, 50);
        let refreshed = 0, blocked = 0;
        const reasons: string[] = [];
        for (const item of ordered) {
          try {
            await refreshManagedMetadata(container, item.kind, item.id, undefined, true);
            refreshed++;
            await bus.publish({ type: "dev.tantalar.event.job.metadata.refreshed", producer: "dev.tantalar.core.scheduler", subject: item.id, correlationId: runId, payload: { kind: item.kind } });
          } catch (error) {
            blocked++;
            reasons.push(`${item.id}: ${safeJobError(error)}`);
            // Leave the cursor before a throttled item so the next run retries it.
            if (error instanceof Error && /^(?:deferred|rate_limited):/.test(error.message)) break;
          }
          await cursors.put(owner, "metadata-cursor", item.id);
        }
        const deferred = items.length - refreshed - blocked;
        return { state: blocked ? refreshed ? "partial" : "blocked" : ordered.length ? "succeeded" : "skipped", outcome: `${refreshed} refreshed, ${blocked} require attention, ${deferred} deferred.`, counts: { refreshed, blocked, deferred }, reasons };
      }, { name: "Metadata refresh", scope: lib.name, resource: `library:${lib.id}` });
    }
    const valid = new Set(libraries.map(l => `core.library.${l.id}`));
    for (const job of await scheduler.listJobs()) if (job.pluginId.startsWith("core.library.") && !valid.has(job.pluginId)) {
      await scheduler.removeJobsFor(job.pluginId);
      await maintenance.forgetLibrary(job.pluginId.slice("core.library.".length));
    }
  };
  await declare();
  let pending = Promise.resolve();
  const off = bus.subscribe("dev.tantalar.event.library.", event => {
    if (![EventTypes.LibraryCreated, EventTypes.LibraryEdited, EventTypes.LibraryRemoved].includes(event.type as never)) return;
    pending = pending.catch(() => undefined).then(declare);
    return pending;
  });
  await scheduler.declareJob("core", "history-cleanup", "daily 04:00", async () => {
    const removed = await scheduler.pruneHistory();
    return { outcome: `${removed} completed run records older than 30 days removed. Media files are unchanged.`, counts: { removed } };
  }, { name: "Run history cleanup", scope: "Completed job records · 30 days" });
  return async () => { off(); await pending; };
}
