import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import type { Db, LibraryRecord, MediaCatalogRecord, PluginDocumentStore } from "@tantalar/db";
import type { Kysely } from "kysely";
import { probeMedia, refreshSummary, type MediaProbeDetail, type MediaProbeResult } from "./media-probe.js";

const OWNER = "dev.tantalar.core.probes.v1";
type Probe = MediaProbeResult & { fingerprint: string; sizeBytes: number };
type Slot = { legacy?: MediaProbeDetail; value?: Probe; saved?: string; pending?: { fingerprint: string; result: Promise<Probe> } };

/** The saved durations of these files, for callers without the probes of the running server. */
export async function savedDurations(db: Kysely<Db>, fileIds: readonly string[]): Promise<Map<string, number>> {
  const durations = new Map<string, number>();
  if (!fileIds.length) return durations;
  for (const { docKey, doc } of await db.selectFrom("plugin_documents").select(["docKey", "doc"]).where("pluginId", "=", OWNER).where("docKey", "in", fileIds).execute()) {
    try {
      const value = (typeof doc === "string" ? JSON.parse(doc) : doc) as Partial<Probe> | null;
      const duration = value?.summary?.durationMs ?? value?.detail?.durationMs;
      if (typeof duration === "number") durations.set(docKey, duration);
    } catch { /* A damaged cache entry is a miss. */ }
  }
  return durations;
}

export async function catalogPath(library: LibraryRecord, record: MediaCatalogRecord) {
  const root = await realpath(library.rootPath);
  const path = await realpath(record.path);
  if (!path.startsWith(root + sep)) {
    throw Object.assign(new Error("catalog path escapes its library root"), { statusCode: 403 });
  }
  return path;
}

/** Restore the last scan without waking the media disks. Revalidate before playback. */
export function catalogProbes(db: Kysely<Db>, documents: PluginDocumentStore) {
  const slots = new Map<string, Slot>();
  let changes = 0;
  return {
    /** Counts the changes of `detail`, also of a result that no scan saved yet. */
    changes: () => changes,
    async restore() {
      const rows = await db.selectFrom("plugin_documents")
        .innerJoin("media_catalog", "media_catalog.fileId", "plugin_documents.docKey")
        .where("pluginId", "=", OWNER).select(["docKey", "doc"]).execute();
      for (const { docKey, doc } of rows) {
        try {
          const value = (typeof doc === "string" ? JSON.parse(doc) : doc) as Probe;
          if (typeof value?.fingerprint === "string" && Array.isArray(value.summary?.audioTracks)
            && Array.isArray(value.detail?.streams) && value.detail.streams.length) {
            // Older releases saved "unknown" for VP9, Opus and similar codecs. The
            // saved stream detail has the real names, so correct the summary in memory.
            changes++;
            slots.set(docKey, { value: { ...value, summary: refreshSummary(value.summary, value.detail) }, saved: value.fingerprint });
          }
        } catch { /* A damaged cache entry is a miss. */ }
      }
    },
    get: (fileId: string) => slots.get(fileId)?.value,
    detail: (fileId: string) => slots.get(fileId)?.value?.detail ?? slots.get(fileId)?.legacy,
    restoreDuration(fileId: string, durationMs: number) {
      if (slots.has(fileId)) return;
      changes++;
      slots.set(fileId, { legacy: { durationMs, streams: [] } });
    },
    async remove(fileId: string) {
      changes++;
      slots.delete(fileId);
      await documents.delete(OWNER, fileId);
    },
    async read(fileId: string, path: string, save: boolean) {
      const slot = slots.get(fileId) ?? {};
      slots.set(fileId, slot);
      const info = await stat(path, { bigint: true });
      if (!info.isFile()) throw new Error("catalog path is not a file");
      const fingerprint = createHash("sha256").update(
        [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("\0"),
      ).digest("hex");
      if (slots.get(fileId) !== slot) return;
      let value = slot.value;
      if (value?.fingerprint !== fingerprint) {
        if (slot.pending?.fingerprint !== fingerprint) {
          slot.pending = {
            fingerprint,
            result: probeMedia(path).then(result => ({ ...result, fingerprint, sizeBytes: Number(info.size) })),
          };
        }
        const pending = slot.pending;
        value = await pending.result;
        if (slots.get(fileId) !== slot || slot.pending !== pending) return;
        // Let all callers of this probe consume even a failed result. The
        // next read after this turn must retry a failure.
        changes++;
        slot.legacy = undefined;
        slot.value = value.detail.streams.length ? value : undefined;
        queueMicrotask(() => { if (slot.pending === pending) slot.pending = undefined; });
      }
      // Scans persist successful probes, including a previous on-demand hit.
      // Never retain an old success when a replacement fails to probe.
      if (save && slot.saved !== slot.value?.fingerprint) {
        if (slot.value) await documents.put(OWNER, fileId, slot.value);
        else await documents.delete(OWNER, fileId);
        slot.saved = slot.value?.fingerprint;
      }
      return value;
    },
  };
}
