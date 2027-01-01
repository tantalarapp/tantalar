import type { FastifyInstance } from "fastify";
import { Type } from "@sinclair/typebox";
import { sql, type Kysely } from "kysely";
import { jsonText, PluginDocumentStore, type Db } from "@tantalar/db";
import {
  EventTypes, TITLE_SETTINGS,
  type TitleHistory, type TitleHistoryEntry, type TitleHistoryType, type TitleSetting, type TitleSettingChange,
} from "@tantalar/contracts";
import { filmListAdditions } from "./film-lists.js";
import { normalizeQualityProfile } from "./acquisition/managed-search.js";
import type { VersionProfiles } from "./version-profiles.js";

/**
 * The history of one managed title. It only reads: the audit log, the event log, the download jobs, the library catalog
 * and the film lists. Each date is the date of a stored record, and nothing fills a gap between them.
 */

type Kind = "movie" | "series";
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Entry = Mutable<TitleHistoryEntry>;
type Json = Record<string, unknown>;

const MINUTE = 60_000;
/** Records of one kind closer together than this are one action, for example a scan of a season. */
const GROUP_GAP = 10 * MINUTE;
/** The audit record of an add follows its event. A film list writes its record after the first search. */
const ADD_AUDIT_WINDOW = 5 * MINUTE, FILM_LIST_WINDOW = 60 * MINUTE;
/** The catalog row of an import follows its event, and the decision of a search follows its download. */
const IMPORT_WINDOW = MINUTE, DECISION_WINDOW = 5 * MINUTE;
const GROUPED = new Set<TitleHistoryType>(["file-found", "file-imported", "file-matched", "file-renamed", "import-failed"]);

const RENAMED = "dev.tantalar.event.job.file.renamed";
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
const parse = (raw: string): Json => {
  try { return JSON.parse(raw || "{}") as Json; } catch { return {}; }
};
/** `later` is not before `earlier`, and not more than `window` after it. */
const follows = (later: string, earlier: string, window: number) => {
  const gap = Date.parse(later) - Date.parse(earlier);
  return gap >= 0 && gap <= window;
};

function settingsOf(kind: Kind, record: Json): Record<TitleSetting, string | null> {
  const profile = normalizeQualityProfile(record.profile);
  const value = (field: string) => record[field] === undefined || record[field] === null || record[field] === "" ? null : String(record[field]);
  const list = (values: unknown) => Array.isArray(values) && values.length ? values.map(String).join(", ") : null;
  return {
    title: value(kind === "movie" ? "title" : "name"), year: value("year"), overview: value("overview"), artworkUrl: value("artworkUrl"),
    // The monitor mode of a series already says if it is monitored.
    monitored: kind === "movie" ? value("monitored") : null,
    monitorMode: kind === "series" ? value("monitorMode") : null,
    searchSpecials: kind === "series" ? String(record.searchSpecials === true) : null,
    qualityProfile: text(profile.name) ?? null, videoCodecOverride: profile.videoCodecOverride ?? null, languages: list(profile.preferredLanguages),
    minimumAvailability: value("minimumAvailability"), destinationLibraryId: value("destinationLibraryId"),
    wantedVersionProfileIds: kind === "movie" ? list(record.wantedVersionProfileIds ?? ["default"]) : null,
  };
}

/** What a save changed. The audit log keeps this, because the title itself holds only its newest values. */
export function settingChanges(kind: Kind, before: Json, after: Json): TitleSettingChange[] {
  const old = settingsOf(kind, before), now = settingsOf(kind, after);
  return TITLE_SETTINGS.filter(field => old[field] !== now[field])
    .map(field => field === "overview" || field === "artworkUrl" ? { field } : { field, from: old[field], to: now[field] });
}

export async function readTitleHistory(db: Kysely<Db>, versions: Pick<VersionProfiles, "list">, kind: Kind, id: string, limit: number): Promise<TitleHistory> {
  /** The title itself, or an episode of it. */
  const ofTitle = (key: ReturnType<typeof sql>) => kind === "movie" ? sql<boolean>`${key} = ${id}`
    : sql<boolean>`(${key} = ${id} or substr(${key}, 1, ${sql.lit([...id].length + 1)}) = ${`${id}:`})`;
  const inPayload = (field: string) => sql`${sql.ref("payload")} ->> ${sql.lit(field)}`;
  const fileIds = db.selectFrom("media_catalog").select("fileId").where(ofTitle(sql.ref("itemKey")));
  const jobIds = db.selectFrom("download_jobs").select("jobId").where(ofTitle(sql.ref("itemKey")));
  const events = () => db.selectFrom("events").select(["eventId", "type", "occurredAt", "correlationId", "subject", jsonText("payload")]);
  const audits = () => db.selectFrom("audit_log").select(["id", "action", "targetId", "actorUsername", "occurredAt", jsonText("detail")]);

  const [titleEvents, itemEvents, renames, titleAudits, jobAudits, duplicates, jobs, files, decisions, libraries, profiles, listed] = await Promise.all([
    events().where("type", "in", kind === "movie" ? [EventTypes.MovieAdded, EventTypes.MovieMonitoringChanged] : [EventTypes.SeriesAdded, EventTypes.SeriesMonitoringChanged])
      .where(sql<boolean>`${inPayload(kind === "movie" ? "movieId" : "seriesId")} = ${id}`).execute(),
    events().where("type", "in", [EventTypes.ImportCompleted, EventTypes.ImportFailed, EventTypes.UpgradeReplaced, EventTypes.DownloadFailed])
      .where(ofTitle(inPayload("itemKey"))).orderBy("occurredAt").orderBy("eventId").execute(),
    events().where("type", "=", RENAMED).where("subject", "in", fileIds).execute(),
    audits().where("targetType", "=", kind).where("targetId", "=", id).execute(),
    audits().where("targetType", "=", "download_job").where("action", "=", "queue.job.removed").where("targetId", "in", jobIds).execute(),
    audits().where("action", "=", "catalog.duplicate.recycled")
      .where(eb => eb.or([sql<boolean>`${sql.ref("detail")} ->> 'movieId' = ${id}`, eb(sql<string>`${sql.ref("detail")} ->> 'keepFileId'`, "in", fileIds)])).execute(),
    db.selectFrom("download_jobs").select(["jobId", "itemKey", "versionId", "title", "providerJobId", "correlationId", "createdAt"]).where("jobId", "in", jobIds).orderBy("createdAt", "desc").orderBy("jobId").execute(),
    db.selectFrom("media_catalog").select(["fileId", "libraryId", "itemKey", "quality", "method", "importedAt"]).where("fileId", "in", fileIds).orderBy("importedAt").execute(),
    db.selectFrom("release_decisions").select(["itemKey", "versionId", "title", "mode", "decidedAt"]).where("outcome", "=", "accepted").where(ofTitle(sql.ref("itemKey"))).orderBy("decidedAt").orderBy("decisionId").execute(),
    db.selectFrom("libraries").select(["id", "name"]).execute(),
    kind === "movie" ? versions.list() : [],
    kind === "movie" ? filmListAdditions(new PluginDocumentStore(db), id) : [],
  ]);

  const libraryName = new Map(libraries.map(library => [library.id, library.name]));
  const versionName = (version: unknown) => profiles.find(profile => profile.id === version)?.name ?? (version === "default" ? "Default" : "Deleted version");
  const episodesOf = (itemKey: unknown) => kind === "series" && typeof itemKey === "string" && itemKey.startsWith(`${id}:`) ? { episodes: [itemKey.slice(id.length + 1)] } : {};
  const qualityOf = (value: unknown) => text(value) && value !== "unknown" ? { quality: String(value) } : {};
  const libraryOf = (libraryId: unknown, name?: unknown) => {
    const library = libraryName.get(String(libraryId)) ?? text(name);
    return library ? { library } : {};
  };
  const entries: Entry[] = [];
  const put = (type: TitleHistoryType, key: string, at: string, more: Partial<Entry> = {}) => {
    const entry: Entry = { id: `${type}:${key}`, type, at, count: 1, ...more };
    entries.push(entry);
    return entry;
  };

  // ---- The title ----
  for (const event of titleEvents) {
    const payload = parse(event.payload);
    if (event.type === EventTypes.MovieAdded || event.type === EventTypes.SeriesAdded) {
      put("added", event.eventId, event.occurredAt, payload.source === "library-scan" ? { source: "library-scan" } : {});
    } else put("monitoring", event.eventId, event.occurredAt, { monitored: payload.monitored === true });
  }
  /** The add that a later record describes. The event has the exact time, and the record says who or what did it. */
  const describeAdd = (key: string, at: string, window: number, more: Partial<Entry>) => {
    const event = entries.filter(entry => entry.type === "added" && !entry.source && follows(at, entry.at, window))
      .sort((a, b) => b.at.localeCompare(a.at))[0];
    if (event) Object.assign(event, more); else put("added", key, at, more);
  };
  for (const row of titleAudits.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))) {
    const detail = parse(row.detail), by = row.actorUsername ? { by: row.actorUsername } : {};
    const add = (type: TitleHistoryType, more: Partial<Entry> = {}) => put(type, row.id, row.occurredAt, { ...by, ...more });
    switch (row.action) {
      case "managed-media.added":
      case "managed-media.local-added": describeAdd(row.id, row.occurredAt, ADD_AUDIT_WINDOW, { ...by, source: "person" }); break;
      case "managed-media.existing": add("added-again"); break;
      case "managed-media.deleted": add("removed"); break;
      case "managed-media.refreshed": add("metadata"); break;
      case "managed-media.artwork.updated":
      case "managed-media.artwork.reset":
        add("artwork", { artwork: { variant: detail.variant === "backdrop" ? "backdrop" : "poster", custom: row.action.endsWith("updated") } }); break;
      case "managed-media.tags.updated": add("tags", { tags: Array.isArray(detail.tags) ? detail.tags.map(String) : [] }); break;
      case "managed-media.updated": {
        if (!Array.isArray(detail.changes)) { add("settings"); break; }
        // The page sends every setting with each save, so a save can change nothing.
        const changes = (detail.changes as TitleSettingChange[]).map(change => {
          const name = change.field === "destinationLibraryId" ? (value: string) => libraryName.get(value) ?? "Deleted library"
            : change.field === "wantedVersionProfileIds" ? (value: string) => value.split(", ").map(versionName).join(", ") : undefined;
          return name ? { ...change, from: change.from && name(change.from), to: change.to && name(change.to) } : change;
        });
        if (changes.length) add("settings", { changes });
        break;
      }
      case "managed-media.file.matched":
      case "managed-media.file.copy-matched":
        add("file-matched", kind === "series" && text(detail.episodeKey) ? { episodes: [String(detail.episodeKey)] } : {}); break;
      case "managed-media.file.moved": add("file-moved", profiles.some(profile => profile.id === detail.newVersionId) || detail.newVersionId === "default" ? { version: versionName(detail.newVersionId) } : {}); break;
      case "release.allowed": add("release-allowed", episodesOf(detail.itemKey)); break;
    }
  }
  for (const { at, listName } of listed) describeAdd(`film-list:${at}`, at, FILM_LIST_WINDOW, { source: "film-list", ...(listName ? { listName } : {}) });

  // ---- Downloads ----
  const grabs = titleAudits.filter(row => row.action === "release.grabbed" && parse(row.detail).grabbed === true);
  /** Takes the first match out of the list, so that a record describes one download only. */
  const take = <T>(rows: T[], matches: (row: T) => boolean): T | undefined => {
    const index = rows.findIndex(matches);
    return index < 0 ? undefined : rows.splice(index, 1)[0];
  };
  // The newest download comes first. Thus an older one without a decision cannot take the decision of a later one.
  for (const job of jobs) {
    const decision = take(decisions, row => row.itemKey === job.itemKey && row.versionId === job.versionId && row.title === job.title && follows(row.decidedAt, job.createdAt, DECISION_WINDOW));
    // A choice by hand writes its decision and then its audit record.
    const grab = decision?.mode === "interactive" ? take(grabs, row => parse(row.detail).versionId === job.versionId && follows(row.occurredAt, decision.decidedAt, MINUTE)) : undefined;
    put("download-started", job.jobId, job.createdAt, { ...episodesOf(job.itemKey), release: job.title,
      ...(decision ? { mode: decision.mode } : {}), ...(grab?.actorUsername ? { by: grab.actorUsername } : {}) });
  }
  for (const row of jobAudits) {
    const job = jobs.find(entry => entry.jobId === row.targetId);
    put("download-removed", row.id, row.occurredAt, { ...(row.actorUsername ? { by: row.actorUsername } : {}), ...(job ? { ...episodesOf(job.itemKey), release: job.title } : {}) });
  }

  // ---- Files ----
  const failures = new Set<string>();
  const upgrades = new Map<string, Json>();
  const imports: Array<{ itemKey: unknown; at: string }> = [];
  // Two events of the same millisecond have no order of their own, and a replacement comes before its import.
  const order = (event: { occurredAt: string; type: string }) => `${event.occurredAt}${event.type === EventTypes.UpgradeReplaced ? 0 : 1}`;
  for (const event of itemEvents.sort((a, b) => order(a).localeCompare(order(b)))) {
    const payload = parse(event.payload), reason = text(payload.error);
    const base = { ...episodesOf(payload.itemKey), ...(reason ? { reason } : {}) };
    switch (event.type) {
      case EventTypes.UpgradeReplaced: upgrades.set(String(payload.new), payload); break;
      case EventTypes.ImportFailed: put("import-failed", event.eventId, event.occurredAt, base); break;
      case EventTypes.DownloadFailed: {
        // A download client reports the same failure again after each restart.
        const failure = `${String(payload.downloadId)}\0${reason ?? ""}`;
        if (failures.has(failure)) break;
        failures.add(failure);
        const job = jobs.find(entry => entry.providerJobId !== null && entry.providerJobId === payload.downloadId);
        put("download-failed", event.eventId, event.occurredAt, { ...base, ...(job ? { release: job.title } : {}) });
        break;
      }
      case EventTypes.ImportCompleted: {
        // The replacement event comes directly before this one and names the same file.
        const path = String(payload.destinationPath), old = payload.upgraded === true ? upgrades.get(path) : undefined;
        upgrades.delete(path);
        imports.push({ itemKey: payload.itemKey, at: event.occurredAt });
        put("file-imported", event.eventId, event.occurredAt, { ...base, ...qualityOf(payload.quality), ...libraryOf(payload.libraryId, payload.libraryName),
          ...(payload.upgraded === true ? { upgraded: true } : {}), ...(text(old?.oldQuality) && old!.oldQuality !== "unknown" ? { previousQuality: String(old!.oldQuality) } : {}) });
        break;
      }
    }
  }
  for (const file of files) {
    if (file.method !== "existing") {
      const known = imports.findIndex(entry => entry.itemKey === file.itemKey && follows(file.importedAt, entry.at, IMPORT_WINDOW));
      if (known >= 0) { imports.splice(known, 1); continue; }
    }
    put(file.method === "existing" ? "file-found" : "file-imported", file.fileId, file.importedAt, { ...episodesOf(file.itemKey), ...qualityOf(file.quality), ...libraryOf(file.libraryId) });
  }
  const fileKeys = new Map(files.map(file => [file.fileId, file.itemKey]));
  for (const event of renames) put("file-renamed", event.eventId, event.occurredAt, episodesOf(fileKeys.get(event.subject ?? "")));
  for (const row of duplicates) {
    const detail = parse(row.detail);
    put("file-recycled", row.id, row.occurredAt, { ...(row.actorUsername ? { by: row.actorUsername } : {}), ...episodesOf(fileKeys.get(String(detail.keepFileId))), ...libraryOf(detail.libraryId) });
  }

  entries.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
  const oldestAt = entries.at(-1)?.at ?? null;
  // After a removal, only a later add describes the title that is managed now.
  const added = entries.find(entry => entry.type === "added" || entry.type === "removed");
  const current = added?.type === "added" ? added : null;
  const shown = groupEntries(entries.filter(entry => entry !== current));
  return { added: current, entries: shown.slice(0, limit), total: shown.length, oldestAt };
}

/** Joins the records of one action. `entries` has the newest first. */
function groupEntries(entries: readonly Entry[]): Entry[] {
  const open = new Map<string, Entry>();
  const result: Entry[] = [];
  for (const entry of entries) {
    const key = [entry.type, entry.by, entry.library, entry.reason, entry.upgraded, entry.upgraded && entry.quality, entry.previousQuality].join("\0");
    const group = GROUPED.has(entry.type) ? open.get(key) : undefined;
    if (!group || Date.parse(group.from ?? group.at) - Date.parse(entry.at) > GROUP_GAP) {
      const first = { ...entry };
      open.set(key, first);
      result.push(first);
      continue;
    }
    group.count++;
    group.from = entry.at;
    if (group.quality !== entry.quality) delete group.quality;
    if (entry.episodes) group.episodes = [...new Set([...group.episodes ?? [], ...entry.episodes])].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  }
  return result;
}

export function registerTitleHistoryRoute(app: FastifyInstance, deps: {
  readonly db: Kysely<Db>;
  readonly versions: Pick<VersionProfiles, "list">;
  readonly record: (kind: Kind, id: string) => Promise<unknown>;
  readonly requireAdmin: (request: any, reply: any) => Promise<unknown>;
}): void {
  app.get("/api/v1/acquisition/managed/:kind/:id/history", {
    schema: {
      params: Type.Object({ kind: Type.Union([Type.Literal("movie"), Type.Literal("series")]), id: Type.String({ minLength: 1, maxLength: 300 }) }),
      querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })) }),
    },
  }, async (request, reply) => {
    // It names people, so it has the access rule of the audit log.
    if (!await deps.requireAdmin(request, reply)) return;
    const { kind, id } = request.params as { kind: Kind; id: string };
    try { await deps.record(kind, id); } catch { return reply.code(404).send({ error: "Managed title not found." }); }
    return readTitleHistory(deps.db, deps.versions, kind, id, (request.query as { limit?: number }).limit ?? 50);
  });
}
