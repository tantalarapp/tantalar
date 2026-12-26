/**
 * Admin retry of automatic matching for unmatched catalog files.
 *
 * The retry reads catalog rows only: no directory walk and no new probes.
 * It checks one file at a time, under the library file lock, so it never
 * overlaps a scan or an import. Adjacent files of one show folder share one
 * hold of the lock: the series list is read once and the series records their
 * episodes in one call before the lock is released. Each file goes through the same guarded
 * identification as a scan, which keeps manual matches and never deletes or
 * replaces a file. AppleDouble files and samples are not eligible. Status lives in memory; a restart forgets it.
 */
import { basename, relative, sep } from "node:path";
import type { Db, LibraryRecord, MediaCatalogRecord } from "@tantalar/db";
import type { LibraryEntry } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import { catalogIdentity, identifyCatalogFile, resetIdentificationMemos, SeriesAcquisitions } from "./catalog-identification.js";
import type { ServiceContainer } from "./container.js";
import { metadataWait, type MetadataWaitReason } from "./metadata-pacing.js";
import { catalogArtefact } from "./library.js";

export type RematchState = "idle" | "running" | "completed" | "failed";

export interface RematchStatus {
  state: RematchState;
  /** Eligible unmatched files in enabled libraries. */
  total: number;
  checked: number;
  matched: number;
  errors: number;
  stage?: "library" | "checking" | "metadata" | "finishing";
  fileName?: string;
  fileStartedAt?: number;
  retryAt?: number;
  /** Why the current file waits for metadata. Set with `retryAt`. */
  waitReason?: MetadataWaitReason;
  message?: string;
}

export interface CatalogRematchDeps {
  db: Kysely<Db>;
  libraries: { list(): Promise<LibraryRecord[]> };
  /** The library file lock that scans and imports hold. */
  exclusive<T>(libraryId: string, work: () => Promise<T>): Promise<T>;
  /** True while a scan or import of the library runs or holds its lock. */
  busy(libraryId: string): Promise<boolean>;
  container: ServiceContainer;
  /**
   * Identify one unmatched row with the scan's checks and update serving.
   * `libraryPaths` lists every catalogued file of the library.
   * "unserved": the match is saved, but serving did not take the new entry.
   * "pending": the match is saved, and `acquisitions` holds its episodes for `settle`.
   */
  identify(record: MediaCatalogRecord, library: LibraryRecord, libraryPaths: readonly string[],
    acquisitions: SeriesAcquisitions): Promise<RematchOutcome | "pending">;
  /** Record the batch's pending episodes, then serve those files. Each pending file gets an outcome or its error. */
  settle(acquisitions: SeriesAcquisitions, library: LibraryRecord): Promise<Map<string, RematchOutcome | { error: unknown }>>;
  /** Called once when a run ends, also after a fault or a stop: writes the serving snapshot. */
  finish?(): Promise<void>;
  /** Saved probe duration. Short samples are not matched. */
  durationMs?(fileId: string): number | undefined;
  warn?(context: Record<string, unknown>, message: string): void;
  /** Test hook. */
  waitMs?: number;
}

export type RematchOutcome = "matched" | "unmatched" | "unserved";
type FileOutcome = RematchOutcome | "skipped" | "fault";

const UNMATCHED = "existing:%";
/** Bounds of one hold of the library lock: the time a scan can wait, and the matches not yet recorded in the series. */
const REMATCH_BATCH_FILES = 50;
const REMATCH_BATCH_MS = 2000;
/** The show folder of a file: its first folder below the library root. */
export const showOf = (library: LibraryRecord, path: string) => {
  const inside = relative(library.rootPath, path);
  return inside.includes(sep) ? inside.slice(0, inside.indexOf(sep)) : inside;
};
/** A scan holds the lock anyway and probes each file. This is how long a new episode can wait before the library lists it. */
const SCAN_BATCH_MS = 5000;
/** True when a scan must record its batch before the next file. A range can hide a valid single episode. */
export const scanBatchFull = (batch: SeriesAcquisitions, began: number): boolean =>
  batch.endsWithRange || batch.size >= REMATCH_BATCH_FILES || Date.now() - began >= SCAN_BATCH_MS;
/** Consecutive provider or file faults that stop a run, so an outage does not fail every file. */
export const REMATCH_FAULT_LIMIT = 20;

/** A refused match (400 or 409) is an answer, not a fault. */
const refused = (error: unknown) => (error instanceof Error && error.message === "query must contain at least 2 characters")
  || [400, 409].includes((error as { statusCode?: number }).statusCode ?? 0);

export class CatalogRematch {
  #status: RematchStatus = { state: "idle", total: 0, checked: 0, matched: 0, errors: 0 };
  #run: Promise<void> | null = null;
  #stopping = false;
  #wake: (() => void) | null = null;

  constructor(private readonly deps: CatalogRematchDeps) {}

  async status(includeIdleTotal = true): Promise<RematchStatus> {
    // Header polling must not read the catalog when no retry is running.
    if (!includeIdleTotal || this.#status.state !== "idle") return { ...this.#status };
    return { ...this.#status, total: (await this.#eligible(await this.#enabled())).length };
  }

  /** Start a retry, or return the running one. */
  async start(): Promise<{ started: boolean; status: RematchStatus }> {
    if (this.#run || this.#stopping) return { started: false, status: { ...this.#status } };
    const reason = rematchUnavailable(this.deps.container);
    if (reason) {
      this.#status = { state: "failed", total: 0, checked: 0, matched: 0, errors: 0, message: reason };
      return { started: false, status: { ...this.#status } };
    }
    const status: RematchStatus = { state: "running", total: 0, checked: 0, matched: 0, errors: 0 };
    resetIdentificationMemos(this.deps.container);
    this.#status = status;
    let counted!: () => void;
    const ready = new Promise<void>(resolve => { counted = resolve; });
    this.#run = this.#execute(status, counted).finally(() => { counted(); this.#run = null; });
    // Answer with the total once the run has counted its files.
    await ready;
    return { started: status.state !== "failed", status: { ...status } };
  }

  /** Shutdown: finish the current file, then stop. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    await this.#run;
  }

  async #enabled() {
    return (await this.deps.libraries.list()).filter(library => library.enabled);
  }

  async #eligible(libraries: readonly LibraryRecord[]): Promise<MediaCatalogRecord[]> {
    if (!libraries.length) return [];
    const rows = await this.deps.db.selectFrom("media_catalog").selectAll()
      .where("libraryId", "in", libraries.map(library => library.id))
      .where("itemKey", "like", UNMATCHED)
      .orderBy("libraryId").orderBy("path").execute() as MediaCatalogRecord[];
    const byId = new Map(libraries.map(library => [library.id, library]));
    // AppleDouble files and samples stay in the catalog, unmatched. So do files of a kind without its module.
    return rows.filter(row => !catalogArtefact(row.path, this.deps.durationMs?.(row.fileId))
      && rematchSupported(this.deps.container, row, byId.get(row.libraryId)!));
  }

  async #pause() {
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.#wake = null; resolve(); }, this.deps.waitMs ?? 1000);
      this.#wake = () => { clearTimeout(timer); this.#wake = null; resolve(); };
    });
  }

  /** Run work under the library lock. Wait while a scan or an import runs. Null when stopped. */
  async #locked<T>(libraryId: string, work: () => Promise<T>): Promise<{ value: T } | null> {
    for (;;) {
      if (this.#stopping) return null;
      if (await this.deps.busy(libraryId)) { await this.#pause(); continue; }
      let entered = false;
      try {
        return { value: await this.deps.exclusive(libraryId, async () => { entered = true; return work(); }) };
      } catch (error) {
        // Another job took the lock between the check and the claim.
        if (!entered && (error as { statusCode?: number }).statusCode === 409) { await this.#pause(); continue; }
        throw error;
      }
    }
  }

  #lastFault = "";

  /** One file, inside the library lock: the guards of a scan, then identification. */
  async #check(status: RematchStatus, row: MediaCatalogRecord, library: LibraryRecord, paths: readonly string[],
    acquisitions: SeriesAcquisitions): Promise<FileOutcome | "pending"> {
    status.stage = "checking";
    const current = await this.deps.db.selectFrom("media_catalog").selectAll()
      .where("fileId", "=", row.fileId).executeTakeFirst() as MediaCatalogRecord | undefined;
    const now = (await this.deps.libraries.list()).find(entry => entry.id === library.id);
    // A file matched, moved or removed meanwhile, or a disabled library, is left as it is.
    if (!current || !current.itemKey.startsWith("existing:") || current.libraryId !== library.id || !now?.enabled) return "skipped";
    try {
      return await metadataWait.run((retryAt, reason) => {
        if (retryAt === null) {
          status.stage = "checking";
          delete status.retryAt;
          delete status.waitReason;
        } else {
          status.stage = "metadata";
          status.retryAt = retryAt;
          status.waitReason = reason ?? "unknown";
        }
      }, () => this.deps.identify(current, now, paths, acquisitions));
    } catch (error) {
      return this.#failed(row.fileId, error);
    }
  }

  #failed(fileId: string, error: unknown): "unmatched" | "fault" {
    if (refused(error)) return "unmatched";
    this.deps.warn?.({ fileId, err: error }, "catalog rematch could not check a file");
    this.#lastFault = (error as Error).message;
    return "fault";
  }

  /** Replace each pending outcome with the series answer. A fault of the call itself fails each pending file. */
  async #settle(status: RematchStatus, acquisitions: SeriesAcquisitions, library: LibraryRecord,
    outcomes: Map<string, FileOutcome | "pending">): Promise<void> {
    status.stage = "checking";
    let settled: Map<string, RematchOutcome | { error: unknown }>;
    try { settled = await this.deps.settle(acquisitions, library); }
    catch (error) { settled = new Map([...outcomes.keys()].map(fileId => [fileId, { error }])); }
    for (const [fileId, outcome] of outcomes) {
      if (outcome !== "pending") continue;
      const result = settled.get(fileId) ?? { error: new Error(this.#lastFault || "the series did not record the episode") };
      outcomes.set(fileId, typeof result === "string" ? result : this.#failed(fileId, result.error));
    }
  }

  async #execute(status: RematchStatus, counted: () => void): Promise<void> {
    let faults = 0;
    this.#lastFault = "";
    let unserved = 0;
    let finalState: "completed" | "failed" = "failed";
    let message: string | undefined;
    try {
      const libraries = await this.#enabled();
      const rows = await this.#eligible(libraries);
      status.total = rows.length;
      counted();
      for (const library of libraries) {
        const files = rows.filter(row => row.libraryId === library.id);
        if (!files.length) continue;
        // Every catalogued file of the library, so combined seasons see their siblings.
        const paths = (await this.deps.db.selectFrom("media_catalog").select(["path", "fileId"])
          .where("libraryId", "=", library.id).execute())
          .filter(row => !catalogArtefact(row.path, this.deps.durationMs?.(row.fileId))).map(row => row.path);
        let index = 0;
        while (index < files.length) {
          status.fileName = basename(files[index]!.path);
          status.fileStartedAt = Date.now();
          status.stage = "library";
          const locked = await this.#locked(library.id, async () => {
            const acquisitions = new SeriesAcquisitions();
            const outcomes = new Map<string, FileOutcome | "pending">();
            const show = showOf(library, files[index]!.path);
            const began = Date.now();
            let run = faults;
            try {
              // Finish the current file at shutdown. Do not start a long batch when faults are close to the limit.
              do {
                const row = files[index++]!;
                status.fileName = basename(row.path);
                status.fileStartedAt = Date.now();
                const outcome = await this.#check(status, row, library, paths, acquisitions);
                outcomes.set(row.fileId, outcome);
                run = outcome === "fault" ? run + 1 : 0;
                // Settle a range before it can hide a valid single episode if the series rejects another key.
                if (acquisitions.endsWithRange) break;
              } while (index < files.length && !this.#stopping && run < REMATCH_FAULT_LIMIT && outcomes.size < REMATCH_BATCH_FILES
                && Date.now() - began < REMATCH_BATCH_MS && showOf(library, files[index]!.path) === show);
            } finally {
              // Record the batch's episodes before the lock is released, also after an unexpected fault.
              if (acquisitions.size) await this.#settle(status, acquisitions, library, outcomes);
            }
            return outcomes;
          });
          if (!locked) {
            message = "The server stopped before the retry finished.";
            return;
          }
          // A single plugin failure can affect more files than the fault limit.
          // Count all settled outcomes before stopping at the batch boundary.
          for (const outcome of locked.value.values()) {
            status.checked++;
            if (outcome === "matched" || outcome === "unserved") status.matched++;
            if (outcome === "unserved") unserved++;
            if (outcome === "fault") {
              status.errors++;
              if (++faults === REMATCH_FAULT_LIMIT) {
                message = `Stopped after ${faults} files in a row could not be checked: ${this.#lastFault}`;
              }
            } else faults = 0;
          }
          if (message) return;
        }
      }
      finalState = "completed";
    } catch (error) {
      this.deps.warn?.({ err: error }, "catalog rematch failed");
      message = `The retry stopped: ${(error as Error).message}`;
    } finally {
      delete status.fileName;
      delete status.fileStartedAt;
      delete status.retryAt;
      delete status.waitReason;
      status.stage = "finishing";
      let refreshed = unserved === 0;
      try { await this.deps.finish?.(); } catch (error) {
        this.deps.warn?.({ err: error }, "catalog rematch serving snapshot unavailable");
        refreshed = false;
      }
      // Saved matches stay. The person learns that playback lists can be out of date.
      if (!refreshed && status.matched > 0) {
        message = `${message ?? ""} The matches were saved, but the playback catalog could not refresh. Restart the server before playback.`.trim();
      }
      // The client stops polling on a terminal state. Include any refresh warning in that same response.
      if (message) status.message = message;
      delete status.stage;
      status.state = finalState;
    }
  }
}

const SERVING = "dev.tantalar.capability.serving";
const METADATA = "dev.tantalar.capability.metadata-provider";

/** Each file needs the module of its own kind, so a series-only install still retries its series. */
function rematchUnavailable(container: ServiceContainer): string | null {
  if (!container.hasProviders(METADATA)) return "Metadata matching is unavailable. Enable the metadata module, then try again.";
  return ["movies", "series"].some(kind => container.hasProviders(`dev.tantalar.capability.automation.${kind}`)) ? null
    : "Matching is unavailable. Enable the movies or the series module, then try again.";
}

function rematchSupported(container: ServiceContainer, record: MediaCatalogRecord, library: LibraryRecord): boolean {
  const kind = catalogIdentity(basename(record.path), "", library.kind).kind === "series" ? "series" : "movies";
  return container.hasProviders(`dev.tantalar.capability.automation.${kind}`);
}

export interface RematchFileDeps {
  container: ServiceContainer;
  db: Kysely<Db>;
  /** The checked real path inside the library root. */
  path(library: LibraryRecord, record: MediaCatalogRecord): Promise<string>;
  /** Saved probe duration. */
  durationMs(fileId: string): number | undefined;
  /** The serving entry of a matched row, or null when serving never listed the file. */
  entry(record: MediaCatalogRecord, library: LibraryRecord): LibraryEntry | null;
  /** True when serving collects scan entries and writes one snapshot at the end. */
  scanSnapshots: boolean;
  warn?(context: Record<string, unknown>, message: string): void;
}

/**
 * One file: the scan's guarded identification with the library's full path list, then serving.
 * With `acquisitions`, a series episode waits for `rematchSettle` and the answer is "pending".
 */
export async function rematchFile(deps: RematchFileDeps, record: MediaCatalogRecord, library: LibraryRecord,
  libraryPaths: readonly string[], acquisitions?: SeriesAcquisitions): Promise<RematchOutcome | "pending"> {
  const path = await deps.path(library, record);
  // Identification saves a match only while the row still has this key.
  await identifyCatalogFile(deps.container, path, library.id, library.kind, { db: deps.db, fileId: record.fileId,
    versionId: record.versionId, itemKey: record.itemKey, root: library.rootPath, durationMs: deps.durationMs(record.fileId),
    scanFiles: libraryPaths, ...(acquisitions ? { acquisitions } : {}) });
  if (acquisitions?.has(record.fileId)) return "pending";
  return serveMatch(deps, record.fileId, library);
}

/** Record a batch's pending episodes in the series, then serve each recorded file. */
export async function rematchSettle(deps: RematchFileDeps, acquisitions: SeriesAcquisitions,
  library: LibraryRecord): Promise<Map<string, RematchOutcome | { error: unknown }>> {
  const settled = new Map<string, RematchOutcome | { error: unknown }>();
  for (const [fileId, error] of await acquisitions.flush(deps.db, deps.container)) {
    if (error) { settled.set(fileId, { error }); continue; }
    try { settled.set(fileId, await serveMatch(deps, fileId, library)); } catch (err) { settled.set(fileId, { error: err }); }
  }
  return settled;
}

async function serveMatch(deps: RematchFileDeps, fileId: string, library: LibraryRecord): Promise<RematchOutcome> {
  const current = await deps.db.selectFrom("media_catalog").selectAll().where("fileId", "=", fileId)
    .executeTakeFirst() as MediaCatalogRecord | undefined;
  if (!current || current.itemKey.startsWith("existing:")) return "unmatched";
  // Serving lists the file under its new title. The scan path writes one snapshot in rematchFinish.
  const entry = deps.container.hasProviders(SERVING) ? deps.entry(current, library) : null;
  if (!entry) return "matched";
  try {
    const result = await deps.container.resolve(SERVING).invoke(deps.scanSnapshots ? "register-scan-entry" : "register-entry",
      entry as unknown as Record<string, unknown>) as { registered?: unknown } | null;
    if (result?.registered !== current.fileId) throw new Error("serving did not register the entry");
    return "matched";
  } catch (err) {
    // The match stays saved. The run reports that playback lists are out of date.
    deps.warn?.({ fileId, err }, "catalog rematch saved a match that serving did not take");
    return "unserved";
  }
}

/** Write the serving snapshot once at the end of a run. */
export async function rematchFinish(container: ServiceContainer, scanSnapshots: boolean): Promise<void> {
  if (scanSnapshots && container.hasProviders(SERVING)) await container.resolve(SERVING).invoke("flush-scan", {});
}
