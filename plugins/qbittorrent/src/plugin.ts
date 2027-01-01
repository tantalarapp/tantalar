/**
 * qBittorrent download-client plugin. EXPERIMENTAL: checked against
 * qBittorrent 4.6.7, 5.1.2 and 5.3.1; Native Torrent is the supported path.
 *
 * First-party adapter: speaks the provider-neutral download-client schema
 * from @tantalar/contracts and maps it onto the qBittorrent WebUI API v2.
 * The transport is injected (`transport` config or the default fetch-based
 * adapter), so tests need no qBittorrent and no network.
 *
 * Secrets (username/password) come from redacted config and are
 * never logged or emitted in event payloads.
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

const CLIENT_CAPABILITY = "dev.tantalar.capability.download-client";
const PLUGIN_ID = "dev.tantalar.plugin.qbittorrent";
const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
/** qBittorrent applies an add, a start or a removal a moment after its answer. */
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

/** One WebUI call. The status stays visible, because it is a part of several answers. */
export interface QbitTransport {
  call(method: "GET" | "POST", path: string, fields?: Record<string, string>, torrentFile?: Uint8Array): Promise<{ status: number; text: string }>;
}

function defaultTransport(cfg: Record<string, unknown>): QbitTransport {
  if (cfg.transport === "memory") return memoryTransport(cfg.memoryState as Record<string, unknown> | undefined);
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
  const username = String(cfg.username ?? "");
  const password = String(cfg.password ?? "");
  // The WebUI refuses a request whose Referer or Origin is another site.
  const headers = { referer: baseUrl };
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    try { return await fetch(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }); }
    catch { throw new DownloadClientError("unavailable", "qBittorrent did not answer. Check its address."); }
  };

  let session: Promise<string> | null = null;
  const signIn = async (): Promise<string> => {
    // Without a name, qBittorrent must trust the address of Tantalar.
    if (!username) return "";
    const res = await send("/api/v2/auth/login", { method: "POST", headers, body: new URLSearchParams({ username, password }) });
    // Up to 5.1 a wrong password gives 200 with "Fails.". Later versions give 401. The cookie name also differs.
    if (res.status === 401 || res.status === 403 || (await res.text()).startsWith("Fails")) {
      throw new DownloadClientError("blocked", "qBittorrent refused the sign-in. Check the address, user name and password, then restart this plugin.");
    }
    // A reverse proxy can answer while qBittorrent does not run.
    if (!res.ok) throw new DownloadClientError("unavailable", `qBittorrent is not available at its address (HTTP ${res.status}).`);
    return res.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
  };
  // qBittorrent bans an address after a few wrong passwords, so a refused sign-in is not sent again.
  // An answer without a cookie is no session, for example the page of a reverse proxy.
  const cookie = (): Promise<string> => session ??= signIn().then((sid) => {
    if (!sid) session = null;
    return sid;
  }, (error: unknown) => {
    if ((error as DownloadClientError).code !== "blocked") session = null;
    throw error;
  });

  return {
    async call(method, path, fields = {}, torrentFile) {
      const request = async (sid: string): Promise<Response> => {
        const auth = sid ? { ...headers, cookie: sid } : headers;
        if (method === "GET") return send(`${path}?${new URLSearchParams(fields)}`, { headers: auth });
        let body: URLSearchParams | FormData = new URLSearchParams(fields);
        if (torrentFile) {
          body = new FormData();
          for (const [key, value] of Object.entries(fields)) body.set(key, value);
          body.set("torrents", new Blob([new Uint8Array(torrentFile)], { type: "application/x-bittorrent" }), "release.torrent");
        }
        return send(path, { method, headers: auth, body });
      };
      let sid = await cookie();
      let res = await request(sid);
      // The session ended, or qBittorrent restarted.
      if (res.status === 403 && sid) {
        if (await session === sid) session = null;
        sid = await cookie();
        res = await request(sid);
      }
      if (res.status === 401 || res.status === 403) {
        throw new DownloadClientError("unavailable", "qBittorrent refused access. Check the address, user name and password.");
      }
      return { status: res.status, text: await res.text() };
    },
  };
}

/**
 * In-memory transport (config `transport: "memory"`): gives the answers of
 * qBittorrent 5.1 in-process, so tests run with no network and no real instance.
 * Optional `memoryState.initialState` seeds the state new torrents get.
 */
export function memoryTransport(state?: Record<string, unknown>): QbitTransport {
  const torrents = new Map<string, TorrentRow>();
  const initial = String((state?.initialState as string | undefined) ?? "queuedDL");
  const ok = { status: 200, text: "Ok." };
  return {
    async call(_method, path, fields = {}) {
      const chosen = [...torrents.values()].filter((t) => (fields.hashes ?? "").split("|").includes(t.hash));
      switch (path) {
        case "/api/v2/torrents/add": {
          const hash = String(torrents.size + 1).padStart(40, "0");
          torrents.set(hash, { hash, name: String(fields.urls ?? ""), state: initial, progress: 0, size: 512, completed: 0, downloaded: 0, save_path: "/downloads", tags: fields.tags ?? "" });
          return ok;
        }
        case "/api/v2/torrents/info":
          return { status: 200, text: JSON.stringify([...torrents.values()].filter((t) => !fields.tag || t.tags === fields.tag)) };
        case "/api/v2/torrents/stop":
          for (const t of chosen) t.state = "stoppedDL";
          return ok;
        case "/api/v2/torrents/start":
          for (const t of chosen) t.state = "downloading";
          return ok;
        case "/api/v2/torrents/delete":
          for (const t of chosen) torrents.delete(t.hash);
          return ok;
        case "/api/v2/torrents/deleteTags":
          return ok;
        default:
          return { status: 404, text: "Not Found" };
      }
    },
  };
}

/** Map a qBittorrent torrent state string onto the normalized state machine. */
export function mapQbitState(qbitState: string): DownloadState {
  switch (qbitState) {
    case "downloading":
    case "stalledDL":
    case "metaDL":
    case "forcedMetaDL":
    case "forcedDL":
    case "allocating":
    // The files are not ready while qBittorrent checks or moves them.
    case "checkingDL":
    case "checkingUP":
    case "checkingResumeData":
    case "moving":
      return "downloading";
    case "pausedDL":
    case "stoppedDL":
      return "paused";
    case "pausedUP":
    case "stoppedUP":
    case "queuedUP":
    case "stalledUP":
    case "forcedUP":
    case "uploading":
      return "completed";
    case "error":
    case "missingFiles":
      return "failed";
    case "queuedDL":
    default:
      return "queued";
  }
}

interface TorrentRow {
  hash: string;
  name: string;
  state: string;
  progress: number; // 0..1
  size: number;
  completed: number;
  downloaded: number;
  save_path: string;
  tags: string; // separated by commas
}

let transport: QbitTransport | null = null;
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
 * A download is known by its own tag in qBittorrent. The tag holds the item, so a restart loses nothing,
 * and a torrent that is added a second time is a new download. A tag cannot hold a comma.
 */
const TAG = /^tantalar:[0-9a-f]{8}:(.+)$/;
const tagFor = (itemKey: string): string => `tantalar:${randomUUID().slice(0, 8)}:${itemKey.replace(/[%,\s]/g, encodeURIComponent)}`;
const tagsOf = (row: TorrentRow): string[] => row.tags.split(",").map((tag) => tag.trim());

function toStatus(row: TorrentRow, downloadId: string): DownloadStatus {
  const state = mapQbitState(row.state);
  const sizeBytes = Math.max(0, Math.trunc(Number(row.size) || 0));
  const completed = Number(row.completed);
  const receivedBytes = Number.isFinite(completed) && completed >= 0 ? Math.min(sizeBytes, Math.trunc(completed)) : undefined;
  return {
    downloadId,
    itemKey: decodeURIComponent(TAG.exec(downloadId)?.[1] ?? downloadId),
    state,
    progressPercent: Math.round(row.progress * 100),
    // The size of a magnet link is not known at first.
    sizeBytes,
    ...(receivedBytes !== undefined ? { receivedBytes } : {}),
    // qBittorrent gives a state and no text.
    ...(state === "failed" ? { error: `qBittorrent: ${row.state}` } : {}),
  };
}

async function call(...args: Parameters<QbitTransport["call"]>): Promise<string> {
  const { status, text } = await transport!.call(...args);
  if (status >= 400) throw new DownloadClientError("unavailable", `qBittorrent API ${status} on ${args[1]}`);
  return text;
}

async function rows(fields: Record<string, string> = {}): Promise<TorrentRow[]> {
  return JSON.parse(await call("GET", "/api/v2/torrents/info", fields)) as TorrentRow[];
}

async function find(downloadId: string): Promise<TorrentRow | undefined> {
  // An old version ignores the filter and gives all torrents.
  return (await rows({ tag: downloadId })).find((row) => tagsOf(row).includes(downloadId));
}

async function findOrThrow(payload: Record<string, unknown>): Promise<TorrentRow> {
  const row = await find(String(payload.downloadId ?? ""));
  if (!row) throw new DownloadClientError("unknown_download", "unknown download");
  return row;
}

async function waitFor(downloadId: string, done: (row: TorrentRow | undefined) => boolean): Promise<TorrentRow | undefined> {
  const end = Date.now() + APPLY_TIMEOUT_MS;
  for (;;) {
    const row = await find(downloadId);
    if (done(row) || Date.now() > end) return row;
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Version 5 renamed pause and resume to stop and start. */
async function control(payload: Record<string, unknown>, action: "stop" | "start", before5: "pause" | "resume"): Promise<void> {
  const hashes = (await findOrThrow(payload)).hash;
  const { status } = await transport!.call("POST", `/api/v2/torrents/${action}`, { hashes });
  if (status === 404) await call("POST", `/api/v2/torrents/${before5}`, { hashes });
  else if (status >= 400) throw new DownloadClientError("unavailable", `qBittorrent API ${status} on ${action}`);
}

/** A start also clears an error, and searches for missing files again. */
async function retry(payload: Record<string, unknown>): Promise<DownloadStatus> {
  await control(payload, "start", "resume");
  const downloadId = String(payload.downloadId);
  // The old error can stay for a moment.
  const row = await waitFor(downloadId, (found) => !found || mapQbitState(found.state) !== "failed");
  if (!row) throw new DownloadClientError("unknown_download", "unknown download");
  if (mapQbitState(row.state) === "failed") throw new DownloadClientError("unavailable", "qBittorrent did not start this download again. Check its log, free space and folder permissions.");
  reportedFailures.delete(downloadId);
  return toStatus(row, downloadId);
}

/** Read the torrent file here: qBittorrent may not reach the indexer, and it gives no reason when a link fails. */
async function torrentSource({ sourceUrl, publicOnly, trackerId }: DownloadRequest): Promise<{ magnet: string } | { file: Uint8Array }> {
  if (!/^https?:\/\//i.test(sourceUrl)) {
    // qBittorrent adds a torrent for each line, and gets each address itself.
    if (!/^magnet:\?/i.test(sourceUrl) || /[\r\n]/.test(sourceUrl)) throw new DownloadClientError("invalid_request", "This release has no magnet link or web address.");
    // It reads the scheme only in small letters.
    return { magnet: sourceUrl.replace(/^magnet/i, "magnet") };
  }
  const directory = mkdtempSync(join(tmpdir(), "tantalar-qbittorrent-"));
  try {
    const source = await cacheReleaseSource(sourceUrl, directory, ".torrent", MAX_TORRENT_FILE_BYTES, publicOnly, releaseRequest?.({ indexerId: trackerId, url: sourceUrl }));
    return source.startsWith("magnet:") ? { magnet: source } : { file: readFileSync(source) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function add(req: DownloadRequest): Promise<DownloadStatus> {
  if (req.kind !== "torrent") throw new DownloadClientError("invalid_request", "qBittorrent accepts torrent releases only");
  const source = await torrentSource(req);
  const downloadId = tagFor(req.itemKey);
  const fields = { category: "tantalar", tags: downloadId };
  const { status, text } = "file" in source
    ? await transport!.call("POST", "/api/v2/torrents/add", fields, source.file)
    : await transport!.call("POST", "/api/v2/torrents/add", { ...fields, urls: source.magnet });
  // Up to 5.1 a refusal is 200 with "Fails.". Later versions give 409. A file that is not a torrent gives 415.
  if ([400, 409, 415].includes(status) || text.startsWith("Fails")) {
    throw new DownloadClientError("invalid_request", "qBittorrent refused this torrent. It may already have it, or the torrent is not valid.");
  }
  if (status >= 400) throw new DownloadClientError("unavailable", `qBittorrent API ${status} on /api/v2/torrents/add`);
  const row = await waitFor(downloadId, Boolean);
  if (!row) throw new DownloadClientError("unavailable", "qBittorrent accepted this torrent, but does not list it.");
  return toStatus(row, downloadId);
}

/** The finished files, at the paths that qBittorrent sees. The importer checks that they are in a permitted folder. */
async function completedFiles(payload: Record<string, unknown>): Promise<{ files: Array<{ path: string; sizeBytes: number }> }> {
  const row = await findOrThrow(payload);
  if (mapQbitState(row.state) !== "completed") return { files: [] };
  const files = JSON.parse(await call("GET", "/api/v2/torrents/files", { hash: row.hash })) as Array<{ name: string; size: number; progress: number; priority: number }>;
  return { files: files.filter((file) => file.priority > 0 && file.progress === 1).map((file) => ({ path: join(row.save_path, file.name), sizeBytes: file.size })) };
}

async function remove(payload: Record<string, unknown>): Promise<void> {
  const row = await findOrThrow(payload);
  const downloadId = String(payload.downloadId);
  // Files stay, unless the caller asks for their deletion.
  const deleteFiles = payload.keepFiles === false;
  if (deleteFiles && row.completed > row.downloaded) {
    throw new DownloadClientError("blocked", "qBittorrent found files of this download that it did not download itself. Remove the download without deleting its files.");
  }
  await call("POST", "/api/v2/torrents/delete", { hashes: row.hash, deleteFiles: String(deleteFiles) });
  // The same torrent can come back only after this one is gone.
  if (await waitFor(downloadId, (row) => !row)) throw new DownloadClientError("unavailable", "qBittorrent did not remove this torrent.");
  await call("POST", "/api/v2/torrents/deleteTags", { tags: downloadId });
  reportedFailures.delete(downloadId);
  correlationIds.delete(downloadId);
}

const plugin: PluginDefinition = definePlugin({
  manifest,
  reportsReleaseRequests: true,
  mount(ctx) {
    releaseRequest = ctx.releaseRequest;
    const cfg = ctx.config;
    transport = defaultTransport(cfg);
    emitFn = async (type, payload, opts) => {
      await ctx.emit(type, payload, opts);
    };
    ctx.log("info", "qbittorrent plugin mounted");
    ctx.log("warn", "qBittorrent is experimental. It imports a finished download only when Tantalar sees the files at the same path as qBittorrent and that folder is in sourceRoots of the library plugin. Use Native Torrent if you are not sure.");
  },
  unmount(ctx) {
    releaseRequest = undefined;
    transport = null;
    emitFn = null;
    reportedFailures.clear();
    correlationIds.clear();
    ctx.log("info", "qbittorrent plugin unmounted");
  },
  handlers: {
    [CLIENT_CAPABILITY]: async (operation, payload) => {
      if (!transport) throw new DownloadClientError("unavailable", "plugin not mounted");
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
          // Other torrents in qBittorrent are not downloads of Tantalar.
          const downloads = (await rows()).flatMap((row) => tagsOf(row).filter((tag) => TAG.test(tag)).map((tag) => toStatus(row, tag)));
          for (const status of downloads) await maybeEmitFailure(status);
          return { downloads };
        }
        case "completed-files":
          return completedFiles(payload);
        case "pause":
          await control(payload, "stop", "pause");
          return { paused: true };
        case "resume":
          await control(payload, "start", "resume");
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
