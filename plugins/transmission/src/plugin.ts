/**
 * Transmission download-client plugin. EXPERIMENTAL: checked against
 * Transmission 4.1.5; Native Torrent is the supported path.
 *
 * First-party adapter: speaks the provider-neutral download-client schema
 * from @tantalar/contracts and maps it onto the Transmission RPC.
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
import { transmissionConnection, transmissionRpc, type TransmissionRpc } from "./connection.js";

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.transmission";
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
/** Transmission applies an add, a start or a removal a moment after its answer. */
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
  hashString: string;
  status: number;
  error: number;
  errorString: string;
  percentDone: number; // 0..1
  metadataPercentComplete: number; // 0..1
  sizeWhenDone: number;
  leftUntilDone: number;
  haveValid: number;
  downloadedEver: number;
  downloadDir: string;
  labels: string[];
}
const FIELDS = ["hashString", "status", "error", "errorString", "percentDone", "metadataPercentComplete", "sizeWhenDone", "leftUntilDone", "haveValid", "downloadedEver", "downloadDir", "labels"];

/** Map a torrent onto the normalized state machine. */
export function mapTransmissionState(row: Pick<TorrentRow, "status" | "error" | "percentDone" | "metadataPercentComplete">): DownloadState {
  // 1 and 2 are about a tracker, and the download continues. 3 is a fault on the computer, for example a full disk.
  if (row.error === 3) return "failed";
  // A magnet link has no size at first, and then no data is missing.
  const complete = row.metadataPercentComplete === 1 && row.percentDone === 1;
  switch (row.status) {
    case 0: return complete ? "completed" : "paused";
    // The files are not ready while Transmission checks them.
    case 1:
    case 2: return "downloading";
    case 3: return "queued";
    case 4: return "downloading";
    case 5:
    case 6: return complete ? "completed" : "downloading";
    default: return "queued";
  }
}

let rpc: TransmissionRpc | null = null;
let releaseRequest: PluginContext["releaseRequest"];
let emitFn: ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>) | null =
  null;
/** Tracks already-reported failure states per downloadId to avoid duplicate DownloadFailed events. */
const reportedFailures = new Map<string, string>();
/** Remembers correlationId from add() so a later DownloadFailed event links back to the grab. */
const correlationIds = new Map<string, string>();

async function maybeEmitFailure(status: DownloadStatus): Promise<void> {
  if (status.state !== "failed") {
    reportedFailures.delete(status.downloadId);
    return;
  }
  const key = status.error ?? "failed";
  if (reportedFailures.get(status.downloadId) === key) return;
  reportedFailures.set(status.downloadId, key);
  const correlationId = correlationIds.get(status.downloadId);
  try {
    await emitFn?.(EventTypes.DownloadFailed, {
      downloadId: status.downloadId,
      itemKey: status.itemKey,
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
 * A download is known by its own label in Transmission. The label holds the item, so a restart loses nothing,
 * and a torrent that is added a second time is a new download. A label cannot hold a comma.
 */
const LABEL = /^tantalar:[0-9a-f]{8}:(.+)$/;
const labelFor = (itemKey: string): string => `tantalar:${randomUUID().slice(0, 8)}:${itemKey.replace(/[%,\s]/g, encodeURIComponent)}`;

function toStatus(row: TorrentRow, downloadId: string): DownloadStatus {
  const state = mapTransmissionState(row);
  const sizeBytes = Math.max(0, Math.trunc(Number(row.sizeWhenDone) || 0));
  return {
    downloadId,
    itemKey: decodeURIComponent(LABEL.exec(downloadId)?.[1] ?? downloadId),
    state,
    progressPercent: Math.round(row.percentDone * 100),
    // The size of a magnet link is not known at first.
    sizeBytes,
    receivedBytes: Math.min(sizeBytes, Math.max(0, sizeBytes - (Number(row.leftUntilDone) || 0))),
    ...(state === "failed" ? { error: `Transmission: ${row.errorString}` } : {}),
  };
}

async function call(method: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const { result, arguments: answer } = await rpc!(method, args);
  if (result !== "success") throw new DownloadClientError("unavailable", `Transmission refused ${method}.`);
  return answer;
}

async function rows(): Promise<TorrentRow[]> {
  return ((await call("torrent-get", { fields: FIELDS })).torrents ?? []) as TorrentRow[];
}

const find = async (downloadId: string): Promise<TorrentRow | undefined> =>
  LABEL.test(downloadId) ? (await rows()).find((row) => row.labels.includes(downloadId)) : undefined;

async function findOrThrow(payload: Record<string, unknown>): Promise<TorrentRow> {
  const row = await find(String(payload.downloadId ?? ""));
  if (!row) throw new DownloadClientError("unknown_download", "unknown download");
  return row;
}

async function waitFor(downloadId: string, done: (row: TorrentRow | undefined) => boolean, timeoutMs = APPLY_TIMEOUT_MS): Promise<TorrentRow | undefined> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const row = await find(downloadId);
    if (done(row) || Date.now() > end) return row;
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function control(payload: Record<string, unknown>, action: "pause" | "resume"): Promise<void> {
  await call(action === "pause" ? "torrent-stop" : "torrent-start", { ids: [(await findOrThrow(payload)).hashString] });
}

/** Transmission keeps a fault until it checked the files again. Then a start gets the missing ones. */
async function retry(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { hashString, error } = await findOrThrow(payload);
  const downloadId = String(payload.downloadId);
  const ids = [hashString];
  const fine = (row: TorrentRow | undefined) => !row || mapTransmissionState(row) !== "failed";
  if (error === 3) {
    await call("torrent-verify", { ids });
    // A long check continues by itself, and the download starts after it.
    await waitFor(downloadId, (row) => !row || (row.status !== 1 && row.status !== 2), 1_000);
  }
  await call("torrent-start", { ids });
  const row = await waitFor(downloadId, fine);
  if (!row) throw new DownloadClientError("unknown_download", "unknown download");
  if (!fine(row)) throw new DownloadClientError("unavailable", "Transmission did not start this download again. Check its log, free space and folder permissions.");
  reportedFailures.delete(downloadId);
  return toStatus(row, downloadId);
}

/** Read the torrent file here: Transmission may not reach the indexer, and it gives no reason when a link fails. */
async function torrentSource({ sourceUrl, publicOnly, trackerId }: DownloadRequest): Promise<{ magnet: string } | { file: Uint8Array }> {
  if (!/^https?:\/\//i.test(sourceUrl)) {
    // Transmission would get another address itself.
    if (!/^magnet:\?/i.test(sourceUrl) || /[\r\n]/.test(sourceUrl)) throw new DownloadClientError("invalid_request", "This release has no magnet link or web address.");
    return { magnet: sourceUrl.replace(/^magnet/i, "magnet") };
  }
  const directory = mkdtempSync(join(tmpdir(), "tantalar-transmission-"));
  try {
    const source = await cacheReleaseSource(sourceUrl, directory, ".torrent", MAX_TORRENT_FILE_BYTES, publicOnly, releaseRequest?.({ indexerId: trackerId, url: sourceUrl }));
    return source.startsWith("magnet:") ? { magnet: source } : { file: readFileSync(source) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function add(req: DownloadRequest): Promise<DownloadStatus> {
  if (req.kind !== "torrent") throw new DownloadClientError("invalid_request", "Transmission accepts torrent releases only");
  const source = await torrentSource(req);
  const downloadId = labelFor(req.itemKey);
  const { result, arguments: answer } = await rpc!("torrent-add", {
    labels: [downloadId],
    paused: false,
    ...("file" in source ? { metainfo: Buffer.from(source.file).toString("base64") } : { filename: source.magnet }),
  });
  // A torrent that Transmission has already is also a "success".
  if (result !== "success" || !answer["torrent-added"]) {
    throw new DownloadClientError("invalid_request", "Transmission refused this torrent. It may already have it, or the torrent is not valid.");
  }
  const row = await waitFor(downloadId, Boolean);
  if (!row) throw new DownloadClientError("unavailable", "Transmission accepted this torrent, but does not list it.");
  return toStatus(row, downloadId);
}

/** The finished files, at the paths that Transmission sees. The importer checks that they are in a permitted folder. */
async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const row = await findOrThrow(payload);
  if (mapTransmissionState(row) !== "completed") return { files: [] };
  const [torrent] = (await call("torrent-get", { ids: [row.hashString], fields: ["files", "fileStats"] })).torrents as Array<{ files: Array<{ name: string; length: number; bytesCompleted: number }>; fileStats: Array<{ wanted: boolean }> }>;
  return { files: (torrent?.files ?? []).filter((file, index) => torrent!.fileStats[index]?.wanted && file.bytesCompleted === file.length).map((file) => ({ path: join(row.downloadDir, file.name), sizeBytes: file.length })) };
}

async function remove(payload: Record<string, unknown>): Promise<void> {
  const row = await findOrThrow(payload);
  const downloadId = String(payload.downloadId);
  // Files stay, unless the caller asks for their deletion.
  const deleteFiles = payload.keepFiles === false;
  if (deleteFiles && row.haveValid > row.downloadedEver) {
    throw new DownloadClientError("blocked", "Transmission found files of this download that it did not download itself. Remove the download without deleting its files.");
  }
  await call("torrent-remove", { ids: [row.hashString], "delete-local-data": deleteFiles });
  // The same torrent can come back only after this one is gone.
  if (await waitFor(downloadId, (found) => !found)) throw new DownloadClientError("unavailable", "Transmission did not remove this torrent.");
  reportedFailures.delete(downloadId);
  correlationIds.delete(downloadId);
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  reportsReleaseRequests: true,
  mount(ctx) {
    releaseRequest = ctx.releaseRequest;
    rpc = transmissionRpc(ctx.config);
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    ctx.log("info", "transmission plugin mounted");
    ctx.log("warn", "Transmission is experimental. It imports a finished download only when Tantalar sees the files at the same path as Transmission and that folder is the finished downloads folder in Acquisition, or is in sourceRoots of the library plugin. Use Native Torrent if you are not sure.");
  },
  unmount(ctx) {
    releaseRequest = undefined;
    rpc = null;
    emitFn = null;
    reportedFailures.clear();
    correlationIds.clear();
    ctx.log("info", "transmission plugin unmounted");
  },
  handlers: {
    [CLIENT_CAPABILITY]: async (operation, payload) => {
      if (!rpc) throw new DownloadClientError("unavailable", "plugin not mounted");
      switch (operation) {
        case "add": {
          const req: DownloadRequest = validateDownloadRequest(payload);
          const status = await add(req);
          if (req.correlationId !== undefined) correlationIds.set(status.downloadId, req.correlationId);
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
          // Other torrents in Transmission are not downloads of Tantalar.
          const downloads = (await rows()).flatMap((row) => row.labels.filter((label) => LABEL.test(label)).map((label) => toStatus(row, label)));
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
          return transmissionConnection(rpc);
        case "conformance-probe":
          return { ok: true };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },
  },
});

runPlugin(plugin);
