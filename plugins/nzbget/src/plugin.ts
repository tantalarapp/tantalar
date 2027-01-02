/**
 * NZBGet download-client plugin. EXPERIMENTAL: checked against
 * NZBGet 26.3; Native Usenet is the supported path.
 *
 * First-party adapter over the provider-neutral download-client schema,
 * mapped onto the NZBGet JSON-RPC API.
 *
 * The password comes from redacted config; it is never logged or placed into
 * event payloads.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheReleaseSource, runPlugin, definePlugin, type PluginContext, type PluginDefinition } from "@tantalar/plugin-sdk";
import {
  PROTOCOL_VERSION,
  validateManifest,
  validateDownloadRequest,
  DownloadClientError,
  EventTypes,
  type DownloadRequest,
  type DownloadState,
  type DownloadStatus,
} from "@tantalar/contracts";
import { nzbgetApi, nzbgetConnection, type NzbgetApi } from "./connection.js";

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.nzbget";
const MAX_NZB_BYTES = 16 * 1024 * 1024;
/** NZBGet reads a new NZB file a moment after its answer. */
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

let api: NzbgetApi | null = null;
let releaseRequest: PluginContext["releaseRequest"];
let emitFn: ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>) | null =
  null;
/** Tracks already-reported failure states per downloadId to avoid duplicate DownloadFailed events. */
const reportedFailures = new Map<string, string>();
/** Remembers correlationId from add() so a later DownloadFailed event links back to the grab. */
const correlationIds = new Map<string, string>();

/**
 * NZBGet keeps parameters with each download, also in its history. One of them holds the ID, and the ID holds the
 * item, so a restart loses nothing, and the same file that is added a second time is a new download.
 */
const PARAMETER = "tantalar";
const DOWNLOAD_ID = /^tantalar:[0-9a-f]{8}:(.+)$/;

interface Row {
  NZBID: number;
  Status: string;
  DestDir?: string;
  FinalDir?: string;
  Parameters?: Array<{ Name: string; Value: string }>;
  FileSizeLo?: number; FileSizeHi?: number;
  RemainingSizeLo?: number; RemainingSizeHi?: number;
  PausedSizeLo?: number; PausedSizeHi?: number;
}
/** A download in the queue, where NZBGet also checks and unpacks it, or in the history, where it ends. */
interface Job { row: Row; downloadId: string; place: "queue" | "history" }

/** NZBGet gives each size as two halves of 32 bits. */
const size = (row: Row, name: "FileSize" | "RemainingSize" | "PausedSize"): number =>
  (Number(row[`${name}Hi`]) || 0) * 2 ** 32 + (Number(row[`${name}Lo`]) || 0);

/** NZBGet has all the data, and works on it. */
const AFTER_TRANSFER = new Set(["PP_QUEUED", "LOADING_PARS", "VERIFYING_SOURCES", "REPAIRING", "VERIFYING_REPAIRED", "RENAMING", "UNPACKING", "MOVING", "POST_UNPACK_RENAMING", "EXECUTING_SCRIPT", "PP_FINISHED"]);

/** Map the status of a job onto the normalized state machine. */
export function mapNzbgetState(status: string, place: Job["place"]): DownloadState {
  // After a failed script the files are complete. Each other warning is about files that are damaged or still packed.
  if (place === "history") return status.startsWith("SUCCESS/") || status === "WARNING/SCRIPT" ? "completed" : "failed";
  if (status === "PAUSED") return "paused";
  return status === "DOWNLOADING" || status === "FETCHING" || AFTER_TRANSFER.has(status) ? "downloading" : "queued";
}

const stateOf = ({ row, place }: Job): DownloadState => {
  // After a pause, the status stays "DOWNLOADING" until the last article arrives.
  const left = size(row, "RemainingSize");
  if (place === "queue" && !AFTER_TRANSFER.has(row.Status) && left > 0 && size(row, "PausedSize") >= left) return "paused";
  return mapNzbgetState(row.Status, place);
};

async function jobs(): Promise<Job[]> {
  const read = async (place: Job["place"], method: string, argument: unknown): Promise<Job[]> =>
    ((await api!(method, [argument]) ?? []) as Row[]).flatMap((row) => {
      const downloadId = row.Parameters?.find(({ Name }) => Name.toLowerCase() === PARAMETER)?.Value;
      return downloadId && DOWNLOAD_ID.test(downloadId) ? [{ row, downloadId, place }] : [];
    });
  // The queue comes first: a job can move to the history between the two questions, but not back.
  const queue = await read("queue", "listgroups", 0);
  const history = await read("history", "history", false);
  // A parked download stays in NZBGet history, but is no longer an active Tantalar download.
  return [...history, ...queue.filter((job) => !history.some(({ row }) => row.NZBID === job.row.NZBID))]
    .filter(({ row }) => row.Status !== "DELETED/MANUAL");
}

async function findOrThrow(payload: Record<string, unknown>): Promise<Job> {
  const downloadId = String(payload.downloadId ?? "");
  // An unknown download counts as lost. A job can be between the two lists for a moment, so look again.
  for (const wait of DOWNLOAD_ID.test(downloadId) ? [0, 1_000] : []) {
    if (wait) await new Promise((done) => setTimeout(done, wait));
    const job = (await jobs()).find((candidate) => candidate.downloadId === downloadId);
    if (job) return job;
  }
  throw new DownloadClientError("unknown_download", "unknown download");
}

function toStatus(job: Job): DownloadStatus {
  const state = stateOf(job);
  const sizeBytes = size(job.row, "FileSize");
  const receivedBytes = state === "failed" ? 0 : Math.max(0, sizeBytes - (job.place === "history" ? 0 : size(job.row, "RemainingSize")));
  return {
    downloadId: job.downloadId,
    itemKey: decodeURIComponent(DOWNLOAD_ID.exec(job.downloadId)![1]!),
    state,
    // A failed job has no progress. Zeros keep the last progress that the queue recorded.
    progressPercent: state === "completed" ? 100 : sizeBytes ? Math.round((receivedBytes / sizeBytes) * 100) : 0,
    sizeBytes: state === "failed" ? 0 : sizeBytes,
    receivedBytes,
    // NZBGet gives a status and no text.
    ...(state === "failed" ? { error: `NZBGet: ${job.row.Status}` } : {}),
  };
}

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

/** NZBGet answers "false" when it did nothing. */
async function edit(command: string, job: Job, message: string): Promise<void> {
  if (await api!("editqueue", [command, "", [job.row.NZBID]]) !== true) throw new DownloadClientError("unavailable", message);
}

async function add(req: DownloadRequest): Promise<DownloadStatus> {
  if (req.kind !== "nzb") throw new DownloadClientError("invalid_request", "NZBGet accepts nzb releases only");
  // Read the NZB file here: NZBGet may not reach the indexer, and it gives no reason when a link fails.
  const directory = mkdtempSync(join(tmpdir(), "tantalar-nzbget-"));
  let nzb: Buffer;
  try { nzb = readFileSync(await cacheReleaseSource(req.sourceUrl, directory, ".nzb", MAX_NZB_BYTES, false, releaseRequest?.({ indexerId: req.trackerId, url: req.sourceUrl }))); }
  finally { rmSync(directory, { recursive: true, force: true }); }
  const mark = randomUUID().slice(0, 8);
  const downloadId = `tantalar:${mark}:${encodeURIComponent(req.itemKey)}`;
  // In a name, NZBGet reads the text before "/" as a folder, and the text in "{{ }}" as a password.
  // Two downloads with the same name share one folder, so the mark is also in the name.
  const title = req.title.replace(/[/\\{}]+/g, " ").replace(/\s+/g, " ").trim();
  const found = async () => (await jobs()).find((job) => job.downloadId === downloadId);
  // "FORCE": Tantalar chose this release, so the duplicate check of NZBGet does not stop it. A category with the name
  // "tantalar" can give the downloads a folder of their own.
  const id = await api!("append", [`tantalar-${mark} ${title}.nzb`, nzb.toString("base64"), "tantalar", 0, false, false, "", 0, "FORCE", [{ [PARAMETER]: downloadId }]]).catch(async (error: unknown) => {
    // NZBGet can have the file although its answer did not arrive. The parameter shows it, so nobody downloads it two times.
    if ((error as DownloadClientError).code === "unavailable" && await found().catch(() => undefined)) return 1;
    throw error;
  });
  const refused = () => new DownloadClientError("invalid_request", "NZBGet refused this NZB file. It may be empty or damaged.");
  if (!(Number(id) > 0)) throw refused();
  const end = Date.now() + APPLY_TIMEOUT_MS;
  for (;;) {
    const job = await found();
    // A damaged file goes directly to the history.
    if (job?.row.Status === "FAILURE/SCAN") {
      await edit("HistoryFinalDelete", job, "").catch(() => undefined);
      throw refused();
    }
    if (job) return toStatus(job);
    if (Date.now() > end) throw new DownloadClientError("unavailable", "NZBGet accepted this NZB file, but does not list it.");
    await new Promise((done) => setTimeout(done, 100));
  }
}

// Match NZBGet's resume action. Extra repair files stay paused unless checking is forced.
async function resume(job: Job): Promise<void> {
  const options = await api!("config") as Array<{ Name: string; Value: string }>;
  const forced = options.some(option => option.Name === "ParCheck" && option.Value.toLowerCase() === "force");
  await edit("GroupResume", job, "NZBGet did not resume this download.");
  if (!forced) await api!("editqueue", ["GroupPauseExtraPars", "", [job.row.NZBID]]);
}

async function control(payload: Record<string, unknown>, action: "pause" | "resume"): Promise<void> {
  const job = await findOrThrow(payload);
  if (job.place === "history" || AFTER_TRANSFER.has(job.row.Status)) throw new DownloadClientError("invalid_request", "NZBGet has all the data of this download, so it cannot pause or resume it.");
  if (action === "resume") return resume(job);
  await edit("GroupPause", job, "NZBGet did not pause this download.");
}

async function retry(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const job = await findOrThrow(payload);
  if (job.place === "queue") await resume(job);
  else if (stateOf(job) === "failed") await edit("HistoryRedownload", job, "NZBGet did not start this download again. Its files may be gone. Search for the release again.");
  reportedFailures.delete(job.downloadId);
  const next = toStatus(await findOrThrow(payload));
  await maybeEmitFailure(next);
  return next;
}

async function remove(payload: Record<string, unknown>): Promise<void> {
  const job = await findOrThrow(payload);
  // Removing a failed history entry can erase the entire destination directory.
  if (job.place === "history" && stateOf(job) === "failed" && payload.keepFiles !== false) {
    throw new DownloadClientError("blocked", "NZBGet can delete files when removing a failed download. Keep the entry or move the files to a safe folder before deleting it.");
  }
  if (job.place === "history" && stateOf(job) === "completed" && payload.keepFiles === false) {
    throw new DownloadClientError("blocked", "NZBGet cannot delete the files of a finished download for another program. Remove the download without deleting its files.");
  }
  const command = job.place === "history" ? "HistoryFinalDelete" : payload.keepFiles === false ? "GroupFinalDelete" : "GroupParkDelete";
  await edit(command, job, "NZBGet did not remove this download.");
  reportedFailures.delete(job.downloadId);
  correlationIds.delete(job.downloadId);
}

/** The finished files, at the path that NZBGet sees. The importer checks that they are in a permitted folder. */
async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const job = await findOrThrow(payload);
  if (stateOf(job) !== "completed") return { files: [] };
  // The API names the folder, and it gives no list.
  const files: Array<{ path: string; sizeBytes: number }> = [];
  const read = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (entry.isFile()) files.push({ path, sizeBytes: entry.size });
    else if (entry.isDirectory()) for (const name of await readdir(path)) await read(join(path, name));
  };
  // A script can move the files, and then it gives the last folder.
  try { await read(job.row.FinalDir || job.row.DestDir || ""); }
  catch { throw new DownloadClientError("unavailable", "Tantalar cannot read the folder of this download. NZBGet and Tantalar must see it at the same path."); }
  return { files };
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  reportsReleaseRequests: true,
  mount(ctx) {
    releaseRequest = ctx.releaseRequest;
    api = nzbgetApi(ctx.config);
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    ctx.log("info", "nzbget plugin mounted");
    ctx.log("warn", "NZBGet is experimental. It imports a finished download only when Tantalar sees the files at the same path as NZBGet and that folder is the finished downloads folder in Acquisition, or is in sourceRoots of the library plugin. Use Native Usenet if you are not sure.");
  },
  unmount(ctx) {
    releaseRequest = undefined;
    api = null;
    emitFn = null;
    reportedFailures.clear();
    correlationIds.clear();
    ctx.log("info", "nzbget plugin unmounted");
  },
  handlers: {
    [CLIENT_CAPABILITY]: async (operation, payload) => {
      if (!api) throw new DownloadClientError("unavailable", "plugin not mounted");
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
          return status;
        }
        case "status": {
          const status = toStatus(await findOrThrow(payload));
          await maybeEmitFailure(status);
          return status;
        }
        case "list": {
          // Other jobs in NZBGet are not downloads of Tantalar.
          const downloads = (await jobs()).map(toStatus);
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
        // The running plugin answers, so the page shows what a download would meet.
        case "connection-status":
          return nzbgetConnection(api);
        case "conformance-probe":
          return { ok: true };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },
  },
});

runPlugin(plugin);
