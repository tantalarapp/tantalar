import { access, constants, stat } from "node:fs/promises";
import { Type, type Static } from "@sinclair/typebox";
import { uuidv7, sanitizeMediaName, type VersionProfile, type VideoCodecName } from "@tantalar/contracts";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { QualityProfileBody, validateQualityProfile } from "./quality-profile.js";

export const WantedVersionProfileIds = Type.Array(Type.String({ minLength: 1, maxLength: 100 }), {
  minItems: 1, maxItems: 100, uniqueItems: true,
});
export const VersionProfileBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 100, pattern: "\\S" }),
  qualityProfile: QualityProfileBody,
  destinationLibraryId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
}, { additionalProperties: false });
export type VersionProfileInput = Static<typeof VersionProfileBody>;

const owner = "dev.tantalar.core.version-profiles";
const qualityOwner = "dev.tantalar.core.quality";
const libraryDefaultsOwner = "dev.tantalar.core.library-defaults";

/** Default library ID for each media type. `null`: no default. */
export interface LibraryDefaults { movie: string | null; series: string | null }
export interface DestinationChoice {
  libraries: Array<{ id: string; name: string }>;
  /** The saved default, also when it is no longer eligible. */
  defaultLibraryId: string | null;
  /** The library a new title starts with. `null`: the admin must choose. */
  selectedLibraryId: string | null;
  /** The saved default is disabled, removed, read-only or for another media type. */
  unavailableDefault?: { id: string; name: string | null };
}
const defaultProfile: VersionProfile = { id: "default", name: "Default", qualityProfile: null };
/**
 * Ready-made profiles. No movie selects one until an administrator adds it, so they never start a search.
 * They live in code until the first edit, which stores a normal profile under the same ID.
 * Each accepts one resolution: a wider list could fetch a second copy of the Default quality.
 */
const presetProfiles: readonly VersionProfile[] = [
  { id: "preset-1080p", name: "1080p", qualityProfile: { name: "hd", preferredQualities: ["1080p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true } },
  { id: "preset-4k", name: "4K", qualityProfile: { name: "uhd", preferredQualities: ["2160p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true } },
];
const presetsOwner = "dev.tantalar.core.version-presets";
/** Owners of the documents that `list` reads. */
export const VERSION_PROFILE_OWNERS: readonly string[] = [owner, presetsOwner];
/** Two profiles cannot share this: it is part of each imported file name. */
const fileNameKey = (name: string) => sanitizeMediaName(name).toLowerCase();
const error = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/** Missing movie assignments retain the original single-version behaviour. */
export function wantedVersionProfileIds(movie: Record<string, unknown>): string[] {
  return Array.isArray(movie.wantedVersionProfileIds) ? movie.wantedVersionProfileIds as string[] : ["default"];
}

export class VersionProfiles {
  private readonly documents: PluginDocumentStore;
  private pending = Promise.resolve();
  constructor(private readonly db: Kysely<Db>) { this.documents = new PluginDocumentStore(db); }

  /** Serialize profile deletion with API assignments across plugin IPC awaits. */
  async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await operation(); } finally { release(); }
  }

  async validDestination(kind: "movie" | "series", id: string, currentId?: unknown): Promise<boolean> {
    const library = await this.db.selectFrom("libraries").select(["kind", "enabled", "rootPath"]).where("id", "=", id).executeTakeFirst();
    if (!library?.enabled || (library.kind !== "mixed" && library.kind !== kind)) return false;
    // Metadata edits can retain a read-only library. Dispatch always requires write access.
    return id === currentId || this.writableRoot(library.rootPath);
  }

  /**
   * The library for imports. A library that was removed is replaced by the only enabled library
   * that accepts this media type. A library that exists is never replaced, also when it is disabled.
   */
  async importLibrary(kind: "movie" | "series", savedId: string): Promise<string> {
    if (await this.db.selectFrom("libraries").select("id").where("id", "=", savedId).executeTakeFirst()) return savedId;
    const rows = await this.db.selectFrom("libraries").select("id").where("enabled", "=", 1).where("kind", "in", [kind, "mixed"]).execute();
    if (rows.length !== 1) {
      throw error(`The library of this title was removed, and there is ${rows.length ? "more than one" : "no"} enabled library for ${kind === "movie" ? "movies" : "series"}. Choose a library for the title.`, 409);
    }
    return rows[0]!.id;
  }

  private async writableRoot(root: string): Promise<boolean> {
    try {
      await access(root, constants.W_OK | constants.X_OK);
      return (await stat(root)).isDirectory();
    } catch { return false; }
  }

  async importDestinations(kind: "movie" | "series") {
    const rows = await this.db.selectFrom("libraries").select(["id", "name", "rootPath"])
      .where("enabled", "=", 1).where("kind", "in", [kind, "mixed"]).orderBy("name").execute();
    const available = [];
    for (const { id, name, rootPath } of rows) {
      if (await this.writableRoot(rootPath)) available.push({ id, name });
    }
    return available;
  }

  /** Saved default libraries for new titles. A value can become stale when its library changes. */
  async savedLibraryDefaults(): Promise<LibraryDefaults> {
    const doc = (await this.documents.get(libraryDefaultsOwner, "settings"))?.doc as Partial<LibraryDefaults> | undefined;
    return { movie: typeof doc?.movie === "string" ? doc.movie : null, series: typeof doc?.series === "string" ? doc.series : null };
  }

  /**
   * The destinations for one media type and the library a new title starts with.
   * One eligible library is selected. More than one needs a valid saved default, else no selection.
   */
  async destinationChoice(kind: "movie" | "series"): Promise<DestinationChoice> {
    const [libraries, saved] = await Promise.all([this.importDestinations(kind), this.savedLibraryDefaults()]);
    const savedId = saved[kind];
    const fallback = libraries.length === 1 ? libraries[0]!.id : null;
    if (!savedId) return { libraries, defaultLibraryId: null, selectedLibraryId: fallback };
    if (libraries.some(library => library.id === savedId)) return { libraries, defaultLibraryId: savedId, selectedLibraryId: savedId };
    const stale = await this.db.selectFrom("libraries").select("name").where("id", "=", savedId).executeTakeFirst();
    return { libraries, defaultLibraryId: savedId, selectedLibraryId: fallback, unavailableDefault: { id: savedId, name: stale?.name ?? null } };
  }

  /** Change only the media types in `input`. `null` clears a default. */
  async saveLibraryDefaults(input: Partial<LibraryDefaults>): Promise<LibraryDefaults> {
    const next = await this.savedLibraryDefaults();
    for (const kind of ["movie", "series"] as const) {
      const value = input[kind];
      if (value === undefined) continue;
      if (value !== null && !(await this.validDestination(kind, value))) {
        throw error(`Choose an enabled, writable library that accepts ${kind === "movie" ? "movies" : "series"}.`, 400);
      }
      next[kind] = value;
    }
    await this.documents.put(libraryDefaultsOwner, "settings", next);
    return next;
  }

  async list(): Promise<VersionProfile[]> {
    const rows = await this.db.selectFrom("plugin_documents").selectAll().where("pluginId", "in", [owner, presetsOwner, qualityOwner]).orderBy("docKey").execute();
    const settingsDoc = rows.find(row => row.pluginId === qualityOwner && row.docKey === "settings")?.doc;
    const settings = (typeof settingsDoc === "string" ? JSON.parse(settingsDoc) : settingsDoc) as
      { preferredVideoCodec?: VideoCodecName; legacyVersionCodec?: VideoCodecName } | undefined;
    const codec = settings?.preferredVideoCodec ?? settings?.legacyVersionCodec;
    const stored = rows.filter(row => row.pluginId === owner && row.docKey !== "default").map(row =>
      (typeof row.doc === "string" ? JSON.parse(row.doc) : row.doc) as VersionProfile);
    const removedDoc = rows.find(row => row.pluginId === presetsOwner && row.docKey === "removed")?.doc;
    const removed = (typeof removedDoc === "string" ? JSON.parse(removedDoc) : removedDoc ?? []) as string[];
    const names = new Set(stored.map(profile => fileNameKey(profile.name)));
    // A stored profile wins over a preset with the same ID or name.
    const presets = presetProfiles.flatMap(preset => stored.find(profile => profile.id === preset.id)
      ?? (removed.includes(preset.id) || names.has(fileNameKey(preset.name)) ? [] : preset));
    const profiles: (VersionProfile & { codecConfigured?: boolean })[] = [
      defaultProfile, ...presets, ...stored.filter(profile => !presetProfiles.some(preset => preset.id === profile.id)),
    ];
    return profiles.map(({ codecConfigured, ...profile }) => {
      if (!codec || codecConfigured || !profile.qualityProfile || profile.qualityProfile.preferredVideoCodec) return profile;
      return { ...profile, qualityProfile: { ...profile.qualityProfile, preferredVideoCodec: codec } };
    });
  }
  private async removedPresets(): Promise<string[]> {
    return ((await this.documents.get(presetsOwner, "removed"))?.doc as string[] | undefined) ?? [];
  }
  async get(id: string): Promise<VersionProfile> {
    if (id === "default") return defaultProfile;
    const stored = (await this.documents.get(owner, id))?.doc as (VersionProfile & { codecConfigured?: boolean }) | undefined;
    if (stored?.codecConfigured) {
      const { codecConfigured: _flag, ...profile } = stored;
      return profile;
    }
    const profile = (await this.list()).find(item => item.id === id);
    if (!profile) throw error("Version profile not found.", 404);
    return profile;
  }
  async validateIds(ids: string[]): Promise<void> {
    const profiles = new Set((await this.list()).map(profile => profile.id));
    const unknown = ids.filter(id => !profiles.has(id));
    if (unknown.length) throw error(`Unknown version profile IDs: ${unknown.join(", ")}.`, 400);
  }
  /** Include retained files and jobs, even after a title deselects their profile. */
  async presentation(itemKey: string, versionId: string, wantedIds: string[] = ["default"]) {
    let showVersionBadge = versionId !== "default" || wantedIds.some(id => id !== "default");
    if (!showVersionBadge) {
      const [file, job] = await Promise.all([
        this.db.selectFrom("media_catalog").select("fileId").where("itemKey", "=", itemKey).where("versionId", "!=", "default").executeTakeFirst(),
        this.db.selectFrom("download_jobs").select("jobId").where("itemKey", "=", itemKey).where("versionId", "!=", "default").where("removed", "=", 0).executeTakeFirst(),
      ]);
      showVersionBadge = Boolean(file || job);
    }
    const profile = await this.get(versionId).catch(() => null);
    return { versionName: profile?.name ?? "Unavailable version", showVersionBadge };
  }
  /** `presentation` for every wanted version of many movies, with the same few reads for one movie or for all of them. */
  async presentations(wanted: ReadonlyArray<{ itemKey: string; versionId: string }>): Promise<(itemKey: string, versionId: string) => { versionName: string; showVersionBadge: boolean }> {
    if (!wanted.length) return () => ({ versionName: "Unavailable version", showVersionBadge: false });
    const [profiles, files, jobs] = await Promise.all([
      this.list(),
      this.db.selectFrom("media_catalog").select("itemKey").distinct().where("versionId", "!=", "default").execute(),
      this.db.selectFrom("download_jobs").select("itemKey").distinct().where("versionId", "!=", "default").where("removed", "=", 0).execute(),
    ]);
    const names = new Map(profiles.map(profile => [profile.id, profile.name]));
    const badges = new Set([...files, ...jobs, ...wanted.filter(row => row.versionId !== "default")].map(row => row.itemKey));
    return (itemKey, versionId) => ({ versionName: names.get(versionId) ?? "Unavailable version", showVersionBadge: badges.has(itemKey) });
  }
  async save(input: VersionProfileInput, id = uuidv7()): Promise<VersionProfile> {
    if (id === "default") throw error("The default version profile inherits title settings and cannot be changed.", 409);
    validateQualityProfile(input.qualityProfile);
    const name = input.name.trim();
    if ((await this.list()).some(profile => profile.id !== id && fileNameKey(profile.name) === fileNameKey(name))) {
      throw error("Another version profile has the same file name. Choose a different name.", 409);
    }
    const profile: VersionProfile = { ...input, name, id };
    await this.documents.put(owner, id, { ...profile, codecConfigured: true });
    return profile;
  }
  async delete(id: string, inUseCount: number): Promise<void> {
    if (id === "default") throw error("The default version profile cannot be deleted.", 409);
    const { name } = await this.get(id);
    const [jobs, files] = await Promise.all([
      this.db.selectFrom("download_jobs").select(({ fn }) => fn.countAll<number>().as("count"))
        .where("versionId", "=", id).where("removed", "=", 0).where("state", "!=", "cancelled")
        .where("importHandoffPath", "is", null).executeTakeFirstOrThrow(),
      this.db.selectFrom("media_catalog").select(({ fn }) => fn.countAll<number>().as("count"))
        .where("versionId", "=", id).executeTakeFirstOrThrow(),
    ]);
    const jobCount = Number(jobs.count), fileCount = Number(files.count);
    if (inUseCount || jobCount || fileCount) throw Object.assign(error(
      `Version profile is used by ${inUseCount} title(s), ${jobCount} pending job(s), and ${fileCount} installed file(s).`, 409,
    ), { inUseCount, jobCount, fileCount });
    // Also drop a preset that this profile hides, or the deleted name would come back.
    const dropped = presetProfiles.filter(preset => preset.id === id || fileNameKey(preset.name) === fileNameKey(name)).map(preset => preset.id);
    if (dropped.length) await this.documents.put(presetsOwner, "removed", [...new Set([...await this.removedPresets(), ...dropped])]);
    await this.documents.delete(owner, id);
  }
}

/** Stable identity for acquisition cursors and active-job lookups. */
export function versionWorkKey(itemKey: string, versionId = "default"): string {
  return JSON.stringify([itemKey, versionId]);
}
