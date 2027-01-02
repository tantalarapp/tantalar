/**
 * Deluge download-client plugin. EXPERIMENTAL: checked against
 * Deluge 2.2.0; Native Torrent is the supported path.
 *
 * First-party adapter: speaks the provider-neutral download-client schema
 * from @tantalar/contracts and maps it onto the JSON API of the Deluge web page.
 *
 * The password comes from redacted config and is never logged or emitted in
 * event payloads.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheReleaseSource, runPlugin, definePlugin, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  validateDownloadRequest,
  DownloadClientError,
  type DownloadRequest,
  type DownloadState,
  type DownloadStatus,
  EventTypes,
} from "@tantalar/contracts";
import { delugeApi, delugeConnection, type DelugeApi } from "./connection.js";

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.deluge";
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
/** Deluge applies an add, a start or a removal a moment after its answer. */
const APPLY_TIMEOUT_MS = 5_000;

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [CLIENT_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

interface TorrentRow {
  name: string;
  state: string;
  message: string;
  progress: number; // 0..100
  total_wanted: number;
  total_done: number;
  all_time_download: number;
  total_payload_download: number;
  is_finished: boolean;
  save_path: string;
}
const FIELDS = ["name", "state", "message", "progress", "total_wanted", "total_done", "all_time_download", "total_payload_download", "is_finished", "save_path"];
interface Torrent { hash: string; row: TorrentRow }

/** Map a torrent onto the normalized state machine. */
export function mapDelugeState({ state, is_finished }: Pick<TorrentRow, "state" | "is_finished">): DownloadState {
  switch (state) {
    case "Error": return "failed";
    // The files are not ready while Deluge checks or moves them.
    case "Checking":
    case "Allocating":
    case "Moving": return "downloading";
    case "Paused": return is_finished ? "completed" : "paused";
    case "Queued": return is_finished ? "completed" : "queued";
    // Deluge says "Seeding" a moment before it moves the files. They are in their last folder when "is_finished" is true.
    default: return is_finished ? "completed" : "downloading";
  }
}

let api: DelugeApi | null = null;
let releaseRequest: PluginContext["releaseRequest"];
let emitFn: ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>) | null =
  null;
/** Tracks already-reported failure states per downloadId to avoid duplicate DownloadFailed events. */
const reportedFailures = new Map<string, string>();
/** Remembers the ID with its item, and the correlationId from add(), so a later DownloadFailed event links back to the grab. */
const grabs = new Map<string, { downloadId: string; itemKey: string; correlationId?: string }>();

async function maybeEmitFailure(status: DownloadStatus): Promise<void> {
  const mark = markOf(status.downloadId);
  if (status.state !== "failed") {
    reportedFailures.delete(mark);
    return;
  }
  const key = status.error ?? "failed";
  if (reportedFailures.get(mark) === key) return;
  reportedFailures.set(mark, key);
  const grab = grabs.get(mark);
  const correlationId = grab?.correlationId;
  try {
    await emitFn?.(EventTypes.DownloadFailed, {
      downloadId: grab?.downloadId ?? status.downloadId,
      itemKey: grab?.itemKey ?? status.itemKey,
      state: "failed",
      progressPercent: status.progressPercent,
      sizeBytes: status.sizeBytes,
      ...(status.error ? { error: status.error } : {}),
    }, correlationId !== undefined ? { correlationId } : undefined);
  } catch {
    // Status and list reads must still succeed if event emission fails transiently.
  }
}

/**
 * Deluge has no labels without an add-on. So a download is known by a mark at the start of its name, which changes no
 * file. The mark is unique, and the ID in Tantalar also holds the item, so a restart loses nothing.
 */
const DOWNLOAD_ID = /^(tantalar-[0-9a-f]{8})(?::(.+))?$/;
const NAME_MARK = /^tantalar-[0-9a-f]{8}(?![0-9a-f])/;
const markOf = (downloadId: string): string => DOWNLOAD_ID.exec(downloadId)?.[1] ?? downloadId;

function toStatus({ row }: Torrent, downloadId: string): DownloadStatus {
  const state = mapDelugeState(row);
  const sizeBytes = Math.max(0, Math.trunc(Number(row.total_wanted) || 0));
  return {
    downloadId,
    itemKey: DOWNLOAD_ID.exec(downloadId)?.[2] ?? downloadId,
    state,
    progressPercent: Math.min(100, Math.round(Number(row.progress) || 0)),
    // The size of a magnet link is not known at first.
    sizeBytes,
    receivedBytes: Math.min(sizeBytes, Math.max(0, Math.trunc(Number(row.total_done) || 0))),
    ...(state === "failed" ? { error: `Deluge: ${row.message}` } : {}),
  };
}

async function call(method: string, params: unknown[]): Promise<any> {
  const { result, error } = await api!(method, params);
  // The error of Deluge is a trace of its program.
  if (error) throw new DownloadClientError("unavailable", `Deluge refused ${method}.`);
  return result;
}

async function torrents(): Promise<Torrent[]> {
  return Object.entries((await call("core.get_torrents_status", [{}, FIELDS]) ?? {}) as Record<string, TorrentRow>)
    .map(([hash, row]) => ({ hash, row })).filter(({ row }) => NAME_MARK.test(row.name ?? ""));
}

async function find(downloadId: string): Promise<Torrent | undefined> {
  const mark = DOWNLOAD_ID.exec(downloadId)?.[1];
  return mark ? (await torrents()).find(({ row }) => NAME_MARK.exec(row.name)![0] === mark) : undefined;
}

async function findOrThrow(payload: Record<string, unknown>): Promise<Torrent> {
  const torrent = await find(String(payload.downloadId ?? ""));
  if (!torrent) throw new DownloadClientError("unknown_download", "unknown download");
  return torrent;
}

async function waitFor(downloadId: string, done: (torrent: Torrent | undefined) => boolean): Promise<Torrent | undefined> {
  const end = Date.now() + APPLY_TIMEOUT_MS;
  for (;;) {
    const torrent = await find(downloadId);
    if (done(torrent) || Date.now() > end) return torrent;
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function control(payload: Record<string, unknown>, action: "pause" | "resume"): Promise<void> {
  await call(action === "pause" ? "core.pause_torrent" : "core.resume_torrent", [(await findOrThrow(payload)).hash]);
}

/** A start clears an error. The check before it finds the files that are missing. */
async function retry(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { hash, row } = await findOrThrow(payload);
  const downloadId = String(payload.downloadId);
  const failed = (torrent: Torrent | undefined) => Boolean(torrent && mapDelugeState(torrent.row) === "failed");
  if (row.state === "Error") await call("core.force_recheck", [[hash]]);
  await call("core.resume_torrent", [hash]);
  // The old error can stay for a moment.
  const torrent = await waitFor(downloadId, (found) => !failed(found));
  if (!torrent) throw new DownloadClientError("unknown_download", "unknown download");
  if (failed(torrent)) throw new DownloadClientError("unavailable", "Deluge did not start this download again. Check its log, free space and folder permissions.");
  reportedFailures.delete(markOf(downloadId));
  return toStatus(torrent, downloadId);
}

/** Read the torrent file here: Deluge may not reach the indexer, and it gives no reason when a link fails. */
async function torrentSource({ sourceUrl, publicOnly, trackerId }: DownloadRequest): Promise<{ magnet: string } | { file: Uint8Array }> {
  if (!/^https?:\/\//i.test(sourceUrl)) {
    // Deluge would get another address itself.
    if (!/^magnet:\?/i.test(sourceUrl) || /[\r\n]/.test(sourceUrl)) throw new DownloadClientError("invalid_request", "This release has no magnet link or web address.");
    return { magnet: sourceUrl.replace(/^magnet/i, "magnet") };
  }
  const directory = mkdtempSync(join(tmpdir(), "tantalar-deluge-"));
  try {
    const source = await cacheReleaseSource(sourceUrl, directory, ".torrent", MAX_TORRENT_FILE_BYTES, publicOnly, releaseRequest?.({ indexerId: trackerId, url: sourceUrl }));
    return source.startsWith("magnet:") ? { magnet: source } : { file: readFileSync(source) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function add(req: DownloadRequest): Promise<DownloadStatus> {
  if (req.kind !== "torrent") throw new DownloadClientError("invalid_request", "Deluge accepts torrent releases only");
  const source = await torrentSource(req);
  const mark = `tantalar-${randomUUID().slice(0, 8)}`;
  const downloadId = `${mark}:${req.itemKey}`;
  const options = { name: `${mark} ${req.title}`, add_paused: false };
  const { result, error } = "file" in source
    ? await api!("core.add_torrent_file", ["release.torrent", Buffer.from(source.file).toString("base64"), options])
    : await api!("core.add_torrent_magnet", [source.magnet, options]);
  if (error || typeof result !== "string") {
    throw new DownloadClientError("invalid_request", "Deluge refused this torrent. It may already have it, or the torrent is not valid.");
  }
  const torrent = await waitFor(downloadId, Boolean);
  if (!torrent) throw new DownloadClientError("unavailable", "Deluge accepted this torrent, but does not list it.");
  return toStatus(torrent, downloadId);
}

/** The finished files, at the paths that Deluge sees. The importer checks that they are in a permitted folder. */
async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const { hash, row } = await findOrThrow(payload);
  if (mapDelugeState(row) !== "completed") return { files: [] };
  const { files = [], file_priorities = [], file_progress = [] } = await call("core.get_torrent_status", [hash, ["files", "file_priorities", "file_progress"]]) as { files?: Array<{ path: string; size: number }>; file_priorities?: number[]; file_progress?: number[] };
  return { files: files.filter((_file, index) => file_priorities[index] !== 0 && file_progress[index] === 1).map((file) => ({ path: join(row.save_path, file.path), sizeBytes: file.size })) };
}

async function remove(payload: Record<string, unknown>): Promise<void> {
  const { hash, row } = await findOrThrow(payload);
  const downloadId = String(payload.downloadId);
  // Files stay, unless the caller asks for their deletion.
  const deleteFiles = payload.keepFiles === false;
  // The total of all sessions comes a moment later than the one of this session.
  if (deleteFiles && row.total_done > Math.max(row.all_time_download, row.total_payload_download)) {
    throw new DownloadClientError("blocked", "Deluge found files of this download that it did not download itself. Remove the download without deleting its files.");
  }
  await call("core.remove_torrent", [hash, deleteFiles]);
  // The same torrent can come back only after this one is gone.
  if (await waitFor(downloadId, (found) => !found)) throw new DownloadClientError("unavailable", "Deluge did not remove this torrent.");
  reportedFailures.delete(markOf(downloadId));
  grabs.delete(markOf(downloadId));
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  reportsReleaseRequests: true,
  mount(ctx) {
    releaseRequest = ctx.releaseRequest;
    api = delugeApi(ctx.config);
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    ctx.log("info", "deluge plugin mounted");
    ctx.log("warn", "Deluge is experimental. It imports a finished download only when Tantalar sees the files at the same path as Deluge and that folder is the finished downloads folder in Acquisition, or is in sourceRoots of the library plugin. Use Native Torrent if you are not sure.");
  },
  unmount(ctx) {
    releaseRequest = undefined;
    api = null;
    emitFn = null;
    reportedFailures.clear();
    grabs.clear();
    ctx.log("info", "deluge plugin unmounted");
  },
  handlers: {
    [CLIENT_CAPABILITY]: async (operation, payload) => {
      if (!api) throw new DownloadClientError("unavailable", "plugin not mounted");
      switch (operation) {
        case "add": {
          const req: DownloadRequest = validateDownloadRequest(payload);
          const status = await add(req);
          grabs.set(markOf(status.downloadId), { downloadId: status.downloadId, itemKey: status.itemKey, ...(req.correlationId !== undefined ? { correlationId: req.correlationId } : {}) });
          await emitFn?.(EventTypes.DownloadQueued, {
            downloadId: status.downloadId,
            itemKey: status.itemKey,
            state: status.state,
          }, req.correlationId !== undefined ? { correlationId: req.correlationId } : undefined);
          await maybeEmitFailure(status);
          return status;
        }
        case "status": {
          const status = toStatus(await findOrThrow(payload), String(payload.downloadId));
          await maybeEmitFailure(status);
          return status;
        }
        case "list": {
          // Other torrents in Deluge are not downloads of Tantalar.
          const downloads = (await torrents()).map((torrent) => {
            const mark = NAME_MARK.exec(torrent.row.name)![0];
            return toStatus(torrent, grabs.get(mark)?.downloadId ?? mark);
          });
          for (const status of downloads) await maybeEmitFailure(status);
          return { downloads };
        }
        case "completed-files":
          return completedFiles(payload);
        case "pause":
          await control(payload, "pause");
          return { paused: true };
        case "resume":
          await control(payload, "resume");
          return { resumed: true };
        case "retry":
          return retry(payload);
        case "remove":
          await remove(payload);
          return { removed: true };
        // The session of this plugin answers, so the page shows what a download would meet.
        case "connection-status":
          return delugeConnection(api);
        case "conformance-probe":
          return { ok: true };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },
  },
});

runPlugin(plugin);
