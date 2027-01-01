/**
 * SABnzbd download-client plugin. EXPERIMENTAL: checked against
 * SABnzbd 4.5.5, 5.0.4 and 5.2.0; Native Usenet is the supported path.
 *
 * First-party adapter over the provider-neutral download-client schema,
 * mapped onto the SABnzbd JSON API.
 *
 * The API key comes from redacted config; it is never logged or placed into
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

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.sabnzbd";
const MAX_NZB_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

const manifest = validateManifest({
  id: PLUGIN_ID,
  version: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  provides: [CLIENT_CAPABILITY],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
  subscriptions: [],
  entry: { command: "node dist/plugin.js" },
});

type Answer = Record<string, any>;
/** One API call. With an NZB file it is an upload. */
type SabApi = (mode: string, params?: Record<string, string>, nzb?: Uint8Array) => Promise<Answer>;

function sabApi(cfg: Record<string, unknown>): SabApi {
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:8081").replace(/\/+$/, "");
  const apiKey = String(cfg.apiKey ?? ""); // secret; never logged
  return async (mode, params = {}, nzb) => {
    const fields = { mode, output: "json", ...(apiKey ? { apikey: apiKey } : {}), ...params };
    let res: Response, text: string;
    try {
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      if (nzb) {
        const body = new FormData();
        for (const [key, value] of Object.entries(fields)) body.set(key, value);
        body.set("name", new Blob([new Uint8Array(nzb)], { type: "application/x-nzb" }), "release.nzb");
        res = await fetch(`${baseUrl}/api`, { method: "POST", body, signal });
      } else res = await fetch(`${baseUrl}/api?${new URLSearchParams(fields)}`, { signal });
      text = await res.text();
    } catch {
      throw new DownloadClientError("unavailable", "SABnzbd did not answer. Check its address.");
    }
    if (res.status === 401 || res.status === 403) throw new DownloadClientError("blocked", "SABnzbd refused the API key. Check the address and the API key.");
    if (!res.ok) throw new DownloadClientError("unavailable", `SABnzbd API ${res.status} on ${mode}`);
    // A reverse proxy can answer with a page of its own.
    try { return JSON.parse(text) as Answer; }
    catch { throw new DownloadClientError("unavailable", "The address of SABnzbd gives an answer that is not from SABnzbd."); }
  };
}

let api: SabApi | null = null;
let releaseRequest: PluginContext["releaseRequest"];
let emitFn: ((type: string, payload: Record<string, unknown>, opts?: { correlationId?: string }) => Promise<void>) | null =
  null;
/** Tracks already-reported failure states keyed by SABnzbd mark to avoid duplicate DownloadFailed events. */
const reportedFailures = new Map<string, string>();
/** Remembers full downloadId, itemKey, and correlationId per mark for failure events observed via list/status. */
const jobMeta = new Map<string, { downloadId: string; itemKey: string; correlationId?: string }>();

/**
 * SABnzbd gives a job a new ID when a person retries it, and it keeps the name. So a download is known by a mark at
 * the start of its name. The mark is unique, and the ID in Tantalar also holds the item, so a restart loses nothing.
 */
const DOWNLOAD_ID = /^(tantalar-[0-9a-f]{8})(?::(.+))?$/;
const NAME_MARK = /^tantalar-[0-9a-f]{8}(?![0-9a-f])/;

/** A download in the queue, or in the history: there SABnzbd checks and unpacks it, and there it ends. */
interface Job { id: string; name: string; status: string; place: "queue" | "history"; percent: number; sizeBytes: number; receivedBytes?: number; error: string; storage: string }

/** Map the status of a job onto the normalized state machine. */
export function mapSabState(status: string, place: Job["place"]): DownloadState {
  switch (status) {
    case "Completed": return "completed";
    case "Failed": return "failed";
    case "Paused": return "paused";
    case "Downloading":
    case "Fetching":
    case "Grabbing":
    case "Checking":
      return "downloading";
    // In the history, each other status is a step after the transfer, such as Verifying, Extracting and Moving.
    default: return place === "history" ? "downloading" : "queued";
  }
}

async function jobs(search: string): Promise<Job[]> {
  const number = (value: unknown) => Math.max(0, Number(value) || 0);
  // The queue comes first: a job can move to the history between the two questions, but not back.
  const queue = (await api!("queue", { search, limit: "0" })).queue?.slots ?? [];
  // Without a limit, the history gives only its last entries.
  const history = (await api!("history", { search, limit: "10000" })).history?.slots ?? [];
  return [
    // SABnzbd says "Completed" a moment before it writes down where the files are.
    ...history.map((slot: Answer): Job => {
      const sizeBytes = slot.status === "Failed" ? 0 : Math.trunc(number(slot.bytes));
      return { id: String(slot.nzo_id), name: String(slot.name ?? ""), place: "history",
        status: slot.status === "Completed" && !slot.storage ? "Moving" : String(slot.status),
        percent: slot.status === "Failed" ? 0 : 100, sizeBytes, receivedBytes: sizeBytes,
        error: String(slot.fail_message ?? ""), storage: String(slot.storage ?? "") };
    }),
    ...queue.map((slot: Answer): Job => {
      const mb = number(slot.mb);
      const sizeBytes = Math.round(mb * 1024 * 1024);
      const hasLeft = slot.mbleft !== undefined && Number.isFinite(Number(slot.mbleft));
      const receivedBytes = hasLeft ? Math.max(0, Math.min(sizeBytes, Math.round((mb - number(slot.mbleft)) * 1024 * 1024))) : undefined;
      return { id: String(slot.nzo_id), name: String(slot.filename ?? ""), status: String(slot.status), place: "queue",
        percent: Math.min(100, number(slot.percentage)), sizeBytes, ...(receivedBytes !== undefined ? { receivedBytes } : {}), error: "", storage: "" };
    }),
  ].filter((job) => NAME_MARK.test(job.name));
}

async function findOrThrow(payload: Record<string, unknown>): Promise<{ job: Job; downloadId: string }> {
  const downloadId = String(payload.downloadId ?? "");
  const mark = DOWNLOAD_ID.exec(downloadId)?.[1];
  // A job leaves the queue a moment before it is in the history. An unknown download counts as lost, so look again.
  for (const wait of mark ? [0, 1_000] : []) {
    if (wait) await new Promise((done) => setTimeout(done, wait));
    const job = (await jobs(mark!)).find(({ name }) => name.startsWith(mark!));
    if (job) return { job, downloadId };
  }
  throw new DownloadClientError("unknown_download", "unknown download");
}

function toStatus(job: Job, downloadId: string): DownloadStatus {
  const state = mapSabState(job.status, job.place);
  return {
    downloadId,
    itemKey: DOWNLOAD_ID.exec(downloadId)?.[2] ?? downloadId,
    state,
    // A failed job has no progress. Zeros keep the last progress that the queue recorded.
    progressPercent: job.percent,
    sizeBytes: job.sizeBytes,
    ...(job.receivedBytes !== undefined ? { receivedBytes: job.receivedBytes } : {}),
    ...(state === "failed" ? { error: `SABnzbd: ${job.error}` } : {}),
  };
}

function markOf(downloadId: string): string {
  return DOWNLOAD_ID.exec(downloadId)?.[1] ?? downloadId;
}

async function maybeEmitFailure(status: DownloadStatus): Promise<void> {
  const key = markOf(status.downloadId);
  if (status.state !== "failed") {
    reportedFailures.delete(key);
    return;
  }
  const reasonKey = status.error ?? "failed";
  if (reportedFailures.get(key) === reasonKey) return;
  reportedFailures.set(key, reasonKey);
  const meta = jobMeta.get(key);
  const correlationId = meta?.correlationId;
  try {
    await emitFn?.(EventTypes.DownloadFailed, {
      downloadId: meta?.downloadId ?? status.downloadId,
      itemKey: meta?.itemKey ?? status.itemKey,
      state: "failed",
      progressPercent: status.progressPercent,
      sizeBytes: status.sizeBytes,
      ...(status.error ? { error: status.error } : {}),
    }, correlationId !== undefined ? { correlationId } : undefined);
  } catch {
    // Status and list reads must still succeed if event emission fails transiently.
  }
}

/** SABnzbd answers 200 also when it did nothing. */
function accept(answer: Answer, message: string): void {
  if (answer.status !== true) throw new DownloadClientError("unavailable", message);
}

async function add(req: DownloadRequest): Promise<DownloadStatus> {
  if (req.kind !== "nzb") throw new DownloadClientError("invalid_request", "SABnzbd accepts nzb releases only");
  // Read the NZB file here: SABnzbd may not reach the indexer, and it gives no reason when a link fails.
  const directory = mkdtempSync(join(tmpdir(), "tantalar-sabnzbd-"));
  let nzb: Uint8Array;
  try { nzb = readFileSync(await cacheReleaseSource(req.sourceUrl, directory, ".nzb", MAX_NZB_BYTES, false, releaseRequest?.({ indexerId: req.trackerId, url: req.sourceUrl }))); }
  finally { rmSync(directory, { recursive: true, force: true }); }
  const mark = `tantalar-${randomUUID().slice(0, 8)}`;
  // In a name, SABnzbd reads the text after "/", after "password=" and in "{{ }}" as a password.
  const title = req.title.replace(/[/\\{}=]+/g, " ").replace(/\s+/g, " ").trim();
  // A category with this name can give the downloads a folder of their own. Without it, SABnzbd uses the default.
  const answer = await api!("addfile", { nzbname: `${mark} ${title}`, cat: "tantalar" }, nzb).catch(async (error: unknown) => {
    // SABnzbd can have the file although its answer did not arrive. The mark shows it, so nobody downloads it two times.
    if ((error as DownloadClientError).code === "unavailable" && (await jobs(mark).catch(() => [])).length) return { status: true };
    throw error;
  });
  if (answer.status !== true) throw new DownloadClientError("invalid_request", "SABnzbd refused this NZB file. It may be empty or damaged, or SABnzbd has it already.");
  return { downloadId: `${mark}:${req.itemKey}`, itemKey: req.itemKey, state: "queued", progressPercent: 0, sizeBytes: 0 };
}

async function control(payload: Record<string, unknown>, action: "pause" | "resume"): Promise<void> {
  const { job } = await findOrThrow(payload);
  if (job.place === "history") throw new DownloadClientError("invalid_request", "SABnzbd has all the data of this download, so it cannot pause or resume it.");
  // Without "value" or with another mode, SABnzbd pauses all downloads.
  accept(await api!("queue", { name: action, value: job.id }), `SABnzbd did not ${action} this download.`);
}

async function retry(payload: Record<string, unknown>): Promise<DownloadStatus> {
  const { job, downloadId } = await findOrThrow(payload);
  if (job.place === "queue") await control(payload, "resume");
  else if (job.status === "Failed") accept(await api!("retry", { value: job.id }), "SABnzbd did not start this download again. Its files may be gone. Search for the release again.");
  const next = toStatus((await findOrThrow(payload)).job, downloadId);
  await maybeEmitFailure(next);
  return next;
}

async function remove(payload: Record<string, unknown>): Promise<void> {
  const { job, downloadId } = await findOrThrow(payload);
  // Files stay, unless the caller asks for their deletion.
  const deleteFiles = payload.keepFiles === false;
  if (job.place === "history" && job.status !== "Failed" && deleteFiles) {
    throw new DownloadClientError("blocked", "SABnzbd cannot delete the files of a finished download for another program. Remove the download without deleting its files.");
  }
  accept(await api!(job.place, { name: "delete", value: job.id, del_files: deleteFiles ? "1" : "0" }), "SABnzbd did not remove this download.");
  const key = markOf(downloadId);
  reportedFailures.delete(key);
  jobMeta.delete(key);
}

/** The finished files, at the path that SABnzbd sees. The importer checks that they are in a permitted folder. */
async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const { job } = await findOrThrow(payload);
  if (mapSabState(job.status, job.place) !== "completed") return { files: [] };
  // The API names one file, or the folder of several files, and it gives no list.
  const files: Array<{ path: string; sizeBytes: number }> = [];
  const read = async (path: string): Promise<void> => {
    const entry = await lstat(path);
    if (entry.isFile()) files.push({ path, sizeBytes: entry.size });
    else if (entry.isDirectory()) for (const name of await readdir(path)) await read(join(path, name));
  };
  try { await read(job.storage); }
  catch { throw new DownloadClientError("unavailable", "Tantalar cannot read the folder of this download. SABnzbd and Tantalar must see it at the same path."); }
  return { files };
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  reportsReleaseRequests: true,
  mount(ctx) {
    releaseRequest = ctx.releaseRequest;
    api = sabApi(ctx.config);
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    ctx.log("info", "sabnzbd plugin mounted");
    ctx.log("warn", "SABnzbd is experimental. It imports a finished download only when Tantalar sees the files at the same path as SABnzbd and that folder is in sourceRoots of the library plugin. Use Native Usenet if you are not sure.");
  },
  unmount(ctx) {
    releaseRequest = undefined;
    api = null;
    emitFn = null;
    reportedFailures.clear();
    jobMeta.clear();
    ctx.log("info", "sabnzbd plugin unmounted");
  },
  handlers: {
    [CLIENT_CAPABILITY]: async (operation, payload) => {
      if (!api) throw new DownloadClientError("unavailable", "plugin not mounted");
      switch (operation) {
        case "add": {
          const req: DownloadRequest = validateDownloadRequest(payload);
          const status = await add(req);
          jobMeta.set(markOf(status.downloadId), {
            downloadId: status.downloadId,
            itemKey: status.itemKey,
            ...(req.correlationId !== undefined ? { correlationId: req.correlationId } : {}),
          });
          await emitFn?.(EventTypes.DownloadQueued, {
            downloadId: status.downloadId,
            itemKey: status.itemKey,
            state: status.state,
          }, req.correlationId !== undefined ? { correlationId: req.correlationId } : undefined);
          return status;
        }
        case "status": {
          const { job, downloadId } = await findOrThrow(payload);
          const status = toStatus(job, downloadId);
          const key = markOf(downloadId);
          if (DOWNLOAD_ID.exec(downloadId)?.[2]) {
            const existing = jobMeta.get(key);
            jobMeta.set(key, {
              downloadId,
              itemKey: status.itemKey,
              ...(existing?.correlationId !== undefined ? { correlationId: existing.correlationId } : {}),
            });
          }
          await maybeEmitFailure(status);
          return status;
        }
        case "list": {
          // Other jobs in SABnzbd are not downloads of Tantalar.
          const downloads = (await jobs("tantalar-")).map((job) => toStatus(job, NAME_MARK.exec(job.name)![0]));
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
        case "conformance-probe":
          return { ok: true };
        default:
          throw new DownloadClientError("invalid_request", `unknown operation ${operation}`);
      }
    },
  },
});

runPlugin(plugin);
