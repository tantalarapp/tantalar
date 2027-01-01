/**
 * HTTP serving surface: library browsing, negotiation, direct-play
 * byte-range streaming, HLS manifest/segment serving, subtitles, resume
 * points, watch history.
 *
 * Security model:
 *  - every route authenticates through the core auth guard (session cookie
 *    or scoped API key) before anything else happens;
 *  - before any metadata or byte leaves the server, an `authorize` call to
 *    the serving capability enforces per-library visibility (fail-closed);
 *  - range requests are resolved to a registered media path and re-checked
 *    against declared media roots, so a range can never escape them.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { normalizeIpAddress } from "@tantalar/config";
import { seriesOfItemKey, trackInLanguage, type PlaybackNegotiation, type PlaybackVersion, type FileVideoCodecName } from "@tantalar/contracts";
import { searchLibrary } from "./library-search.js";
import { homeDiscovery, libraryTitles, representative, titleCard } from "./home-discovery.js";
import { relatedTitles } from "./related-titles.js";
import { collectionFacets, filterByInitial, filterByWatched, mediaCollectionFields, orderCollection, pageOf } from "./collection-page.js";
import { KeptLists } from "./kept-lists.js";
import { compareMembers, groupSeries, seriesFields, seriesRow, SHOW_FILES, type SeriesFile } from "./series-groups.js";
import { createReadStream, statSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, extname, resolve as pathResolve, sep } from "node:path";
import type { MediaEpisodeInput, MediaSegmentStore } from "./media-segments.js";
import { formatSeekPreviewVtt, type SeekPreviewService } from "./seek-previews.js";
import { setTimeout as delay } from "node:timers/promises";
import type { createMovieMetadataService, TaggedImage } from "./movie-metadata.js";
import { registerWatchSyncRoutes, type WatchSyncOptions } from "./watch-sync/routes.js";
import { remuxField } from "./file-sources.js";
import { videoCodecsOf, type MediaProbeDetail } from "./media-probe.js";
import { listMediaSubtitles, readSubtitleVtt, type SubtitleLocation } from "./media-subtitles.js";
import type { UpcomingRelease } from "./upcoming.js";
import { usageDay } from "./download-usage.js";
import { AIRPLAY_REQUEST_HEADER, AirPlayGrants, type AirPlayGrant } from "./airplay.js";
import type { PublicSystemLoadStatus } from "./system-load.js";

export interface ServingDeps {
  prepareProbe?: (fileId: string) => Promise<unknown>;
  /** Cached ffprobe streams of a catalog file, for embedded text subtitles. */
  probeDetail?: (fileId: string) => MediaProbeDetail | undefined;
  versionNames?: () => Promise<Record<string, string>>;
  /** The known video formats of catalog files: measured, or else from the file name. */
  videoCodecs?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, FileVideoCodecName>>;
  /** The catalog files that come from a Blu-ray remux, from the release name of the import or else from the file name. */
  bluRayRemuxes?: (fileIds: readonly string[]) => Promise<ReadonlySet<string>>;
  enrichItems?: ReturnType<typeof createMovieMetadataService>["enrichItems"];
  /** `held` is the browser's If-None-Match header. */
  artwork?: (fileId: string, variant: "poster" | "backdrop" | "logo", held?: string) => Promise<TaggedImage>;
  /** Library and path below its root of catalog files, to group imported episodes by show. */
  seriesFiles?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, SeriesFile>>;
  /** Names the state of every explorer list input outside serving. Null: unknown, so no list is kept. */
  listRevision?: () => Promise<string | null>;
  /** Import time of catalog files, for New in your library. */
  importedAt?: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** File IDs and title keys in the viewer's saved Favourites. */
  savedFavourites?: (userId: string) => Promise<ReadonlySet<string>>;
  /** Upcoming releases of the monitored titles in these libraries. An administrator also sees titles without a library. */
  upcoming?: (viewer: { libraryIds: readonly string[]; isAdmin: boolean }, from: string) => Promise<UpcomingRelease[]>;
  /** Provider headshot of one billed cast member of the file's title. */
  headshot?: (fileId: string, name: string, held?: string) => Promise<TaggedImage>;
  /** Invoke the dev.tantalar.capability.serving provider. */
  invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
  /** Current host system load status, returned on session heartbeats so the player can explain slow buffering. */
  systemLoad?: () => PublicSystemLoadStatus;
  /**
   * Core auth guard (same semantics as the main route table): sends 401/403
   * itself and returns null when the caller may not proceed.
   */
  requireAuth: (
    request: unknown,
    reply: unknown,
    requiredScope?: string,
  ) => Promise<{ kind: "session" | "apiKey"; scopes: string[]; userId?: string; role?: string; browserSession?: string } | null>;
  /**
   * The live browser sign-in for a `browserSession` key, or null. Without it
   * the server issues no AirPlay receiver grants.
   */
  browserSession?: (key: string) => Promise<{ userId: string; role: string } | null>;
  /**
   * Resolve a registered fileId to its on-disk path. The mapping lives in
   * core so the plugin never handles filesystem paths; core re-checks
   * containment against mediaRoots after resolution.
   */
  resolvePath: (fileId: string) => string | null | Promise<string | null>;
  mediaRoots: readonly string[] | (() => readonly string[] | Promise<readonly string[]>);
  /** Resolve current durable grants before each serving operation. */
  resolveLibraryAccess?: (userId: string, isAdmin: boolean) => Promise<readonly string[]>;
  /**
   * Resolve a transcode session's HLS output file to its on-disk path.
   */
  resolveSegmentPath?: (sessionId: string, segment: string) => string | null;
  /** Replaced in tests. */
  wakeDisk?: (filePath: string) => Promise<boolean | void>;
  /** Root that contains all resolved HLS output files. */
  hlsRoot?: string;
  /**
   * Optional valid HLS segment payload provider for isolated tests.
   */
  segmentPayload?: () => Buffer;
  /** Opt-in Trakt and Simkl watch history sync for the signed-in account. */
  watchSync?: WatchSyncOptions;
  /** On-demand intro/recap/credits segment store (never scans idle disks automatically). */
  mediaSegments?: MediaSegmentStore;
  /** Resolve sibling episodes in the same show/season for on-demand audio segment analysis. */
  resolveSeasonEpisodes?: (fileId: string) => Promise<ReadonlyArray<{ fileId: string; filePath: string; durationSec?: number | null }>>;
  /** On-demand seek-bar preview thumbnail sprite generator and local cache. */
  seekPreviews?: SeekPreviewService;
}

const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

export function parseRange(header: unknown, size: number): { start: number; end: number } | "invalid" | null {
  if (typeof header !== "string" || header.length === 0) return null;
  const m = RANGE_RE.exec(header);
  if (!m) return "invalid";
  if (m[1] === "" && m[2] === "") return "invalid";
  let start: number;
  let end: number;
  if (m[1] === "") {
    // suffix range: last N bytes
    end = size - 1;
    start = Math.max(0, size - Number(m[2]));
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size || start < 0)
    return "invalid";
  return { start, end };
}

/** MIME types by media file extension (lower case, without the dot). */
const MEDIA_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mkv: "video/x-matroska",
  mk3d: "video/x-matroska",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  avi: "video/x-msvideo",
  mov: "video/quicktime",
  ts: "video/mp2t",
  m2ts: "video/mp2t",
  mts: "video/mp2t",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  m2v: "video/mpeg",
  vob: "video/mpeg",
  ogv: "video/ogg",
  ogm: "video/ogg",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  asf: "video/x-ms-asf",
  wtv: "video/x-ms-wtv",
  divx: "video/x-msvideo",
  f4v: "video/mp4",
  mxf: "application/mxf",
  rm: "application/vnd.rn-realmedia",
  rmvb: "application/vnd.rn-realmedia-vbr",
};

/** Content type for a media file path or extension; unknown types are octet streams. */
export function contentTypeFor(pathOrExtension: string): string {
  const extension = extname(pathOrExtension).slice(1) || pathOrExtension;
  return MEDIA_CONTENT_TYPES[extension.toLowerCase()] ?? "application/octet-stream";
}

export function isInside(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

/** Resolve + existence-check a fileId path; throws with an HTTP status. */
export function assertContained(p: string | null): string {
  const status404 = Object.assign(new Error("not found"), { statusCode: 404 });
  if (!p) throw status404;
  try {
    const real = realpathSync(pathResolve(p));
    if (!statSync(real).isFile()) throw status404;
    return real;
  } catch {
    throw status404;
  }
}

/** True when a real path lies inside one of the (real) media roots. */
export function isInMediaRoot(roots: readonly string[], filePath: string): boolean {
  for (const root of roots) {
    try {
      if (isInside(realpathSync(pathResolve(root)), filePath)) return true;
    } catch {
      // Missing or unreadable roots cannot authorize a path.
    }
  }
  return false;
}

/** True when a real path lies inside the (real) HLS output root. */
export function isInHlsRoot(hlsRoot: string | undefined, filePath: string): boolean {
  if (!hlsRoot) return false;
  try {
    return isInside(realpathSync(pathResolve(hlsRoot)), filePath);
  } catch {
    return false;
  }
}

/** The time between two looks for output of FFmpeg. A viewer waits for it, and one look takes some microseconds. */
const OUTPUT_POLL_MS = 20;

/** Wait for a worker output file and, for a playlist, until it names `seconds` of media or ends. At the limit an existing file is enough. */
export async function waitForHlsFile(filePath: string, timeoutMs = 12_000, seconds = 0): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const exists = () => existsSync(filePath) && statSync(filePath).size > 0;
  while (Date.now() < deadline) {
    if (exists() && (seconds <= 0 || playlistHolds(readFileSync(filePath, "utf8"), seconds))) return true;
    await delay(OUTPUT_POLL_MS);
  }
  return exists();
}

function playlistHolds(playlist: string, seconds: number): boolean {
  if (/^#EXT-X-ENDLIST/m.test(playlist)) return true;
  let total = 0;
  for (const [, duration] of playlist.matchAll(/^#EXTINF:([\d.]+)/gm)) total += Number(duration);
  return total >= seconds;
}

/** Finished segments that a native HLS player (Safari) needs in a growing playlist before it starts. */
export const NATIVE_PLAYLIST_MIN_SEGMENTS = 3;
/** The longest time that one native playlist request waits for those segments. */
export const NATIVE_PLAYLIST_WAIT_MS = 6_000;
/** A playlist larger than this names far more than enough segments; it is served without a read. */
const NATIVE_PLAYLIST_READ_LIMIT = 4 * 1024;

/**
 * Wait until the playlist names enough finished segments or ends, so that a
 * native player does not start on one or two. Returns at the bound, on
 * disconnect, or when the real path leaves the HLS root; the caller then
 * serves the playlist as it is.
 */
export async function waitForNativePlaylist(
  filePath: string,
  contained: (realPath: string) => boolean,
  signal: AbortSignal,
  timeoutMs = NATIVE_PLAYLIST_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const real = realpathSync(pathResolve(filePath));
      if (!contained(real) || statSync(real).size > NATIVE_PLAYLIST_READ_LIMIT) return;
      const text = readFileSync(real, "utf8");
      if (/^#EXT-X-ENDLIST/m.test(text)) return;
      if ((text.match(/^#EXTINF:.*\r?\n[^#\s]/gm)?.length ?? 0) >= NATIVE_PLAYLIST_MIN_SEGMENTS) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await delay(Math.min(OUTPUT_POLL_MS, remaining), undefined, { signal });
    } catch {
      // The worker removed the playlist or the client closed the connection.
      return;
    }
  }
}

/**
 * Send a contained file with byte-range support. `contentType` defaults to
 * the historical `video/mp4` of the Control serving routes.
 */
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
export async function serveFileBytes(request: any, reply: any, filePath: string, contentType = "video/mp4") {
  const stat = statSync(filePath);
  const size = stat.size;
  const range = parseRange(request.headers.range, size);
  if (range === "invalid") {
    reply.code(416).header("Content-Range", `bytes */${size}`);
    return { error: "range not satisfiable" };
  }
  if (range) {
    reply
      .code(206)
      .header("Content-Type", contentType)
      .header("Accept-Ranges", "bytes")
      .header("Content-Range", `bytes ${range.start}-${range.end}/${size}`)
      .header("Content-Length", String(range.end - range.start + 1));
    return reply.send(createReadStream(filePath, { start: range.start, end: range.end }));
  }
  reply
    .code(200)
    .header("Content-Type", contentType)
    .header("Accept-Ranges", "bytes")
    .header("Content-Length", String(size));
  return reply.send(createReadStream(filePath));
}

export interface HlsTranscodeDeps {
  invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
  resolvePath: (fileId: string) => string | null | Promise<string | null>;
  mediaRoots: () => Promise<readonly string[]>;
  hlsRoot?: string;
  resolveSegmentPath?: (sessionId: string, segment: string) => string | null;
  /** Replaced in tests. Returns false if the wake timed out before storage responded. */
  wakeDisk?: (filePath: string) => Promise<boolean | void>;
}

/** Safe user-facing storage name derived from the matching library root folder (never a raw full path). */
function storageLabelFor(roots: readonly string[], realSource: string): string {
  for (const root of roots) {
    try {
      const realRoot = realpathSync(pathResolve(root));
      if (isInside(realRoot, realSource)) {
        const name = basename(realRoot);
        if (name) return `"${name}"`;
      }
    } catch {
      // Ignore unreadable roots while searching for a label.
    }
  }
  return "media storage";
}

/** The real path of a media file, or null when it is missing or outside the media roots. */
async function containedSource(deps: Pick<HlsTranscodeDeps, "resolvePath" | "mediaRoots">, fileId: string): Promise<string | null> {
  const source = await deps.resolvePath(fileId);
  const real = source && existsSync(source) ? realpathSync(pathResolve(source)) : null;
  return real && isInMediaRoot(await deps.mediaRoots(), real) ? real : null;
}

/** The longest wait for a sleeping disk. With the 12 seconds for FFmpeg it stays below the limit of the player's request. */
const DISK_WAKE_LIMIT_MS = 20_000;

/**
 * Wait until the disk of a media file answers. A hard disk that sleeps needs about 10 seconds to start, and the time
 * limits of FFmpeg must not count them. The system can hold the start of a file in memory while its disk sleeps, so
 * this reads at a random place. Returns true when storage answered before `limitMs`, false on timeout.
 */
async function wakeDiskWithStatus(filePath: string, limitMs = DISK_WAKE_LIMIT_MS, read = readSomewhere): Promise<boolean> {
  const limit = new AbortController();
  const outcome = await Promise.race([
    read(filePath).then(() => "ok" as const, () => "ok" as const),
    delay(limitMs, "timeout" as const, { signal: limit.signal }).catch(() => "ok" as const),
  ]);
  limit.abort();
  return outcome !== "timeout";
}

/**
 * Wait until the disk of a media file answers. Gives up after `limitMs` and leaves unreadable files to FFmpeg.
 */
export async function wakeDisk(filePath: string, limitMs = DISK_WAKE_LIMIT_MS, read = readSomewhere): Promise<void> {
  await wakeDiskWithStatus(filePath, limitMs, read);
}

/** Reads that the title pages may have open. Each one holds a file thread of the process, which has four, until its disk answers. */
const TITLE_WAKE_LIMIT = 2;

async function readSomewhere(filePath: string): Promise<void> {
  const file = await open(filePath, "r");
  try {
    const { size } = await file.stat();
    await file.read(Buffer.alloc(4096), 0, 4096, Math.floor(Math.random() * size));
  } finally {
    await file.close();
  }
}

/**
 * Start (or keep) the FFmpeg worker of an open HLS session and wait for its
 * first playlist. The source must resolve inside the media roots and the
 * output inside the HLS root.
 */
export async function startHlsTranscode(
  deps: HlsTranscodeDeps,
  sessionId: string,
  fileId: string,
  /** Start of the first segment, for a session that covers the full title. */
  startPositionMs?: number,
): Promise<{ ok: true; started: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  if (!deps.resolveSegmentPath || !deps.hlsRoot) {
    return { ok: false, status: 503, error: "HLS transcoding is not configured on this server" };
  }
  const realSource = await containedSource(deps, fileId);
  if (!realSource) return { ok: false, status: 404, error: "media source is not available" };
  const playlistPath = deps.resolveSegmentPath(sessionId, "playlist.m3u8");
  if (!playlistPath || !isInside(pathResolve(deps.hlsRoot), pathResolve(playlistPath))) {
    return { ok: false, status: 503, error: "HLS output path is not configured safely" };
  }
  const startedAt = Date.now();
  const diskAwoke = deps.wakeDisk
    ? (await deps.wakeDisk(realSource)) !== false
    : await wakeDiskWithStatus(realSource);
  const started = await deps.invoke("start-worker", {
    sessionId, inputPath: realSource, ...(startPositionMs !== undefined ? { startPositionMs } : {}),
  }) as Record<string, unknown>;
  // A player can seek only in what the playlist names. A stream that starts at a keyframe first reaches the asked position.
  const lead = typeof started.leadMs === "number" ? started.leadMs / 1000 + 1 : 0;
  if (!(await waitForHlsFile(playlistPath, undefined, lead))) {
    // A jump far into a large file can take longer. The caller waits for its segment, and the session continues.
    if (startPositionMs !== undefined) return { ok: true, started };
    await deps.invoke("cancel-session", { sessionId }).catch(() => undefined);
    const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    const storageLabel = storageLabelFor(await deps.mediaRoots(), realSource);
    const error = diskAwoke === false
      ? `Storage (${storageLabel}) did not respond within ${elapsedSeconds} seconds. Check that the disk or network share is connected and awake, then try again.`
      : `FFmpeg did not produce a playable HLS stream from ${storageLabel} within ${elapsedSeconds} seconds. Check that the storage is responding and try again.`;
    return { ok: false, status: 503, error };
  }
  const realPlaylist = realpathSync(pathResolve(playlistPath));
  if (!isInHlsRoot(deps.hlsRoot, realPlaylist)) {
    await deps.invoke("cancel-session", { sessionId }).catch(() => undefined);
    return { ok: false, status: 503, error: "FFmpeg produced output outside the configured HLS directory" };
  }
  // A GPU encoder can fail at start and restart in software. Report the encoder that produced the stream.
  const state = await deps.invoke("session-state", { sessionId }).catch(() => null) as Record<string, unknown> | null;
  if (typeof state?.videoEncoder === "string" && state.videoEncoder !== started.videoEncoder) {
    return { ok: true, started: { ...started, videoEncoder: state.videoEncoder } };
  }
  return { ok: true, started };
}

/** The names that the worker writes: seg%05d.ts, or seg%05d.m4s and init.mp4 for fMP4. */
const WORKER_SEGMENT_RE = /^(?:seg\d{5,9}\.(?:ts|m4s)|init\.mp4)$/;
const segmentContentType = (name: string) => WORKER_SEGMENT_RE.test(name) && !name.endsWith(".ts") ? "video/mp4" : "video/mp2t";

/** The playlist of a worker without the parts that the server deleted: they come before `firstSegment`. */
export function playlistFrom(playlist: string, firstSegment: number): string {
  const [head, ...parts] = playlist.split(/^(?=#EXTINF:)/m);
  return head!.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+$/m, `#EXT-X-MEDIA-SEQUENCE:${firstSegment}`) + parts.slice(firstSegment).join("");
}

export function isLocalAddress(value: unknown): boolean {
  const ip = String(value ?? "").replace(/^::ffff:/, "");
  // Tailscale visitors are away from home over IPv6 (fd7a:115c:a1e0::/48) as over IPv4 (100.64/10).
  if (ip.startsWith("fd7a:115c:a1e0:")) return false;
  if (ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10
    || (parts[0] === 172 && (parts[1] ?? 0) >= 16 && (parts[1] ?? 0) <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 127;
}

/** The visitors that one forwarding header names, without quotes, port and zone. */
function visitorsIn(header: unknown, pattern: RegExp): string[] {
  return [...String(header ?? "").matchAll(pattern)].map((match) => match[1]!.replaceAll('"', "").trim()
    .replace(/^\[(.*)\](?::\d+)?$/, "$1").replace(/^([\d.]+):\d+$/, "$1").replace(/%.*$/, ""));
}

/**
 * The bitrate limits that a viewer gets. A reverse proxy that is not registered looks like a device at home, but it
 * names its visitor in a header. Each entry must be a home address: the last one can be another proxy at home.
 * A header can only take the home limits away, because a client can invent one.
 */
export function viewerNetwork(request: Pick<FastifyRequest, "ip" | "headers">): "local" | "remote" {
  if (!isLocalAddress(request.ip)) return "remote";
  const list = /([^,\s][^,]*)/g;
  const hops = String(request.headers.forwarded ?? "").split(",").filter((hop) => hop.trim() !== "")
    .map((hop) => visitorsIn(hop, /(?:^|[;\s])for=("[^"]*"|[^;\s]+)/gi));
  // A hop without a visitor hides one when another hop names its visitor.
  if (hops.some((hop) => hop.length > 0) && hops.some((hop) => hop.length === 0)) return "remote";
  const visitors = [...visitorsIn(request.headers["x-forwarded-for"], list), ...visitorsIn(request.headers["x-real-ip"], list), ...hops.flat()];
  return visitors.every((visitor) => isLocalAddress(normalizeIpAddress(visitor))) ? "local" : "remote";
}

function playbackClient(request: any) {
  const userAgent = String(request.headers?.["user-agent"] ?? "Unknown web client")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 160);
  return { client: userAgent, network: viewerNetwork(request) } as const;
}

/** Files and saved titles that one library lookup may name. */
export const LOOKUP_LIMIT = 100;
/** Titles in one page of a person's results. Later pages follow with `page`. */
export const PERSON_PAGE_SIZE = 60;

/** The saved-title key of Media favourites: kind and show, stable across versions and episodes. */
function titleKey(item: { itemKey: string; kind: string }): string {
  const key = item.kind === "series" ? seriesOfItemKey(item.itemKey) : item.itemKey;
  return `${item.kind}:${key}`;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export function registerServingRoutes(app: FastifyInstance, deps: ServingDeps): void {
  /**
   * Authenticate + resolve the acting viewer. Session users act ONLY as
   * themselves — acting for an arbitrary named viewer is restricted to
   * admin-role session users and scoped API-key callers (who MUST name one).
   * Returns null only when a reply was already sent (401/403/400).
   */
  const actingViewer = async (
    request: any,
    reply: any,
    scope?: string,
  ): Promise<{ userId: string; browserSession?: string; revision?: string; libraryIds: readonly string[]; isAdmin: boolean } | null> => {
    const auth = await deps.requireAuth(request, reply, scope);
    if (!auth) return null;
    const explicit =
      (request.query ?? {})["viewerId"] ?? ((request.body as Record<string, unknown> | undefined) ?? {})["userId"];
    const namedExplicitly = typeof explicit === "string" && explicit.length > 0;
    const isPrivileged = auth.kind === "apiKey" || auth.role === "admin";
    if (namedExplicitly && !isPrivileged) {
      await reply.code(403).send({ error: "only admins and scoped API keys may act as a named viewer" });
      return null;
    }
    // Scoped API keys MUST name one; privileged sessions may act for a named
    // viewer; ordinary sessions always act as themselves.
    let userId: string | undefined;
    if (namedExplicitly) {
      userId = explicit as string;
    } else if (auth.kind === "apiKey") {
      userId = undefined;
    } else {
      userId = auth.userId;
    }
    if (!userId) {
      await reply.code(400).send({ error: "viewerId required for api-key access" });
      return null;
    }
    let revision: string | undefined;
    let libraryIds: readonly string[] = [];
    const isAdmin = auth.kind === "session" && auth.role === "admin" &&
      (!namedExplicitly || userId === auth.userId);
    if (deps.resolveLibraryAccess) {
      libraryIds = await deps.resolveLibraryAccess(userId, isAdmin);
      const granted = await deps.invoke("set-viewer", { userId, libraries: [...libraryIds] }) as { revision?: unknown } | null | undefined;
      if (typeof granted?.revision === "string") revision = granted.revision;
    }
    // Only a browser sign-in that acts as itself may ask for an AirPlay grant.
    const own = auth.kind === "session" && !namedExplicitly && userId === auth.userId && typeof auth.browserSession === "string";
    return { userId, libraryIds, isAdmin, ...(own ? { browserSession: auth.browserSession } : {}), ...(revision ? { revision } : {}) };
  };

  type Row = Record<string, unknown>;
  interface ExplorerRows { rows: readonly Row[]; fields: Record<string, (row: Row) => unknown>; facets: Record<string, string[]> }
  interface Viewer { userId: string; revision?: string }
  const keptLists = new KeptLists();
  /** Read every revision before the first input of a list. A later change then has another revision. */
  const listRevision = async (viewer: Viewer): Promise<string | null> => {
    const inputs = viewer.revision ? await deps.listRevision?.() : undefined;
    return inputs ? `${viewer.revision}|${inputs}` : null;
  };
  /** Every title of the viewer, and the cards of one kind. The person page and More like this compare all of them. */
  const viewerTitles = async (viewer: Viewer) => {
    const revision = await listRevision(viewer);
    const titles = await keptLists.get(viewer.userId, revision, "titles", async () => {
      const { items } = await deps.invoke("browse", { userId: viewer.userId }) as { items: Array<{ fileId: string; itemKey: string; kind: string; versionId?: string }> };
      return libraryTitles(items, deps.seriesFiles);
    });
    const cards = (kind: "movie" | "series") => keptLists.get(viewer.userId, revision, `titles ${kind}`, async (incomplete) => {
      const own = titles.filter(title => title.kind === kind);
      const lookups = own.map(representative);
      const versioned = new Set(own.flatMap(title => title.members).filter(row => (row.versionId ?? "default") !== "default").map(row => row.itemKey));
      const enriched = deps.enrichItems ? await deps.enrichItems(lookups, versioned, { includeEpisodes: false, incomplete }) : lookups;
      const files = own.flatMap(title => title.members.map(row => row.fileId));
      const [codecs, remuxes] = await Promise.all([deps.videoCodecs?.(files), deps.bluRayRemuxes?.(files)]);
      return own.map((title, index) => ({ title, card: titleCard(title, enriched[index]!, codecs, remuxes) }));
    });
    return { titles, cards };
  };
  /**
   * One explorer page of the list `name`. While nothing that shapes the list
   * changed, the pages, filters and sorts of a viewer share its enriched rows,
   * and the pages of one filter and sort share its order.
   */
  const explorerPage = async (viewer: Viewer, query: Row, name: string, read: (incomplete: () => void) => Promise<ExplorerRows>) => {
    const revision = await listRevision(viewer);
    const { page: _page, pageSize: _pageSize, ...selection } = query;
    const ordered = await keptLists.get(viewer.userId, revision, `${name} ${JSON.stringify(Object.entries(selection).sort())}`, async () => {
      const { rows, fields, facets } = await keptLists.get(viewer.userId, revision, name, read);
      const shown = filterByWatched(filterByInitial(rows, query.filter_initial), query.filter_watched);
      // No page of the library shows these codes, so a search does not match them.
      return { ...orderCollection(shown, query, fields, { index: true, filterOnly: ["kind", "libraryId", "videoCodec", "bluRayRemux"], fuzzy: true }), facets };
    });
    return { ...pageOf(ordered, query), collections: [], continueWatching: [] };
  };

  /**
   * Show rows with the names under which the viewer saved them in Favourites. A favourite keeps the file, and without
   * a match also the key, of the episode that played then. The row plays the next one. Rows can be kept, so copy them.
   */
  const withSaved = async (userId: string, rows: readonly Row[]): Promise<Row[]> => {
    const saved = await deps.savedFavourites?.(userId);
    if (!saved?.size) return [...rows];
    return rows.map(row => {
      const files = (row as { [SHOW_FILES]?: ReadonlyArray<{ fileId: string; itemKey: string; kind: string }> })[SHOW_FILES] ?? [];
      const savedAs = new Set(files.flatMap(file => [file.fileId, titleKey(file)]).filter(name => saved.has(name)));
      return savedAs.size ? { ...row, savedAs: [...savedAs] } : row;
    });
  };

  /**
   * The same for the episode rows at the top of Home. A key without a match names one file, so only a viewer
   * who saved such a key needs all files of the shows.
   */
  const withSavedShows = async (viewer: Viewer, rows: readonly Row[]): Promise<Row[]> => {
    const saved = rows.some(row => row.kind === "series") ? await deps.savedFavourites?.(viewer.userId) : undefined;
    if (![...saved ?? []].some(name => name.startsWith("series:existing:"))) return [...rows];
    const { titles } = await viewerTitles(viewer);
    const shows = new Map(titles.flatMap(title => title.kind === "series" ? title.members.map(member => [member.fileId, title.members] as const) : []));
    return withSaved(viewer.userId, rows.map(row => ({ ...row, [SHOW_FILES]: shows.get(String(row.fileId)) })));
  };

  const mediaRoots = async (): Promise<readonly string[]> =>
    typeof deps.mediaRoots === "function" ? await deps.mediaRoots() : deps.mediaRoots;

  const inMediaRoot = async (filePath: string): Promise<boolean> => isInMediaRoot(await mediaRoots(), filePath);
  const inHlsRoot = (filePath: string): boolean => isInHlsRoot(deps.hlsRoot, filePath);

  const errStatus = (err: unknown): number => {
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (typeof e?.statusCode === "number") return e.statusCode;
    // Plugin errors cross the control channel as plain Error messages, so
    // match stable ServingError codes out of the message text too.
    const msg = e?.message ?? "";
    if (/\bforbidden\b/.test(msg)) return 403;
    if (/\bnot_found\b|unknown session|unknown fileId|not active/.test(msg)) return 404;
    if (/\bsession_limit\b/.test(msg)) return 503;
    if (/\bno_worker\b/.test(msg)) return 503;
    switch (e?.code) {
      case "not_found":
        return 404;
      case "forbidden":
        return 403;
      case "invalid_request":
        return 400;
      case "unsupported_format":
        return 415;
      case "session_limit":
      case "no_worker":
        return 503;
      default:
        break;
    }
    if (/must be|required/.test(msg)) return 400;
    return 500;
  };

  /** The text for the viewer. The conversion limit has a code and a number that say nothing to a person. */
  const errText = (err: unknown): string => /\bsession_limit\b/.test(`${(err as { code?: string }).code} ${(err as Error).message}`)
    ? "The server is already converting as many videos as it can. Try again when another video stops."
    : (err as Error).message;

  /** Run a capability-backed handler; map ServingError codes onto HTTP. */
  const guard = async (fn: () => Promise<unknown>, reply: any) => {
    try {
      return await fn();
    } catch (err) {
      return reply.code(errStatus(err)).send({ error: errText(err) });
    }
  };

  // ---- Browsing / watch state ----

  app.get("/api/v1/library", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(async () => {
      if (request.query?.view === "home") {
        // Home shows one row of items and Continue watching. Enrich only those,
        // so a large library costs no per-file lookups or full-catalog payload.
        const { versionBadgeItemKeys, noAccess, ...rest } = await deps.invoke("browse", { userId: viewer.userId, view: "home", limit: 12 }) as {
          items: Array<{ fileId: string; itemKey: string; kind: string }>; versionBadgeItemKeys?: string[]; noAccess?: boolean;
        };
        // An administrator without a library must add one, not ask for access.
        const home = { ...rest, ...(noAccess && !viewer.isAdmin ? { noAccess } : {}) };
        const items = deps.enrichItems ? await deps.enrichItems(home.items, versionBadgeItemKeys ? new Set(versionBadgeItemKeys) : undefined) : home.items;
        return { ...home, items: await withSavedShows(viewer, items) };
      }
      if (request.query?.view === "discover") {
        // Home shelves after the hero: one card per title from a bounded, enriched sample.
        const revision = await listRevision(viewer);
        // The day and the titles in progress shape the shelves too, and neither moves the revision.
        const day = new Date().toISOString().slice(0, 10);
        const inProgress = revision === null ? undefined
          : (await deps.invoke("browse", { userId: viewer.userId, view: "home", limit: 1 }) as { continueWatching?: Array<{ fileId: string }> }).continueWatching ?? [];
        const home = await keptLists.get(viewer.userId, revision, `discover ${day} ${inProgress?.map(entry => entry.fileId).join(" ")}`, async (incomplete) => {
          const all = await deps.invoke("browse", { userId: viewer.userId }) as { items: Array<{ fileId: string; itemKey: string; kind: string }>; continueWatching?: Array<{ fileId: string }> };
          return homeDiscovery(all.items, inProgress ?? all.continueWatching ?? [], {
            userId: viewer.userId, day, seriesFiles: deps.seriesFiles, importedAt: deps.importedAt, videoCodecs: deps.videoCodecs, bluRayRemuxes: deps.bluRayRemuxes,
            enrichItems: deps.enrichItems && ((rows, versioned, options) => deps.enrichItems!(rows, versioned, { ...options, incomplete })),
          });
        });
        return { ...home, items: await withSaved(viewer.userId, home.items) };
      }
      if (typeof request.query?.person === "string") {
        // Every authorized film and show that credits this person, one card per title, newest first.
        const name = request.query.person.trim().slice(0, 160).toLocaleLowerCase();
        if (!name) return reply.code(400).send({ error: "person required" });
        const { cards } = await viewerTitles(viewer);
        const all = (await Promise.all([cards("movie"), cards("series")])).flat();
        const credited = (row: Record<string, unknown>) => {
          const snapshot = row.metadataSnapshot as { actors?: unknown; directors?: unknown } | undefined;
          return [snapshot?.actors, snapshot?.directors].some(list => Array.isArray(list)
            && list.some(entry => typeof entry === "string" && entry.toLocaleLowerCase() === name));
        };
        const year = (row: Record<string, unknown>) => typeof row.year === "number" ? row.year : 0;
        const items = all.map(entry => entry.card).filter(credited)
          .sort((a, b) => year(b) - year(a) || String(a.title ?? "").localeCompare(String(b.title ?? "")));
        const page = Math.max(1, Math.min(1_000_000, Math.trunc(Number(request.query.page)) || 1));
        return { items: await withSaved(viewer.userId, items.slice((page - 1) * PERSON_PAGE_SIZE, page * PERSON_PAGE_SIZE)), total: items.length, page, pageSize: PERSON_PAGE_SIZE, collections: [], continueWatching: [] };
      }
      if (typeof request.query?.find === "string") {
        // The Media search: authorized films and shows by title, and the people whom they credit.
        const search = request.query.find.trim().slice(0, 160);
        if (!search) return reply.code(400).send({ error: "search text required" });
        const { cards } = await viewerTitles(viewer);
        const all = (await Promise.all([cards("movie"), cards("series")])).flat();
        const found = searchLibrary(all.map(entry => entry.card), search);
        return { ...found, items: await withSaved(viewer.userId, found.items), collections: [], continueWatching: [] };
      }
      if (typeof request.query?.relatedTo === "string") {
        // Titles like the open one, ranked from this viewer's authorized titles only.
        const fileId = request.query.relatedTo;
        const { titles, cards } = await viewerTitles(viewer);
        const open = titles.find(title => title.members.some(row => row.fileId === fileId));
        if (!open) return reply.code(404).send({ error: "title not found" });
        // Movies and series use different provider genre lists, so only one kind is compared.
        const pool = await cards(open.kind);
        // By key: the titles and the cards are two kept lists, and one of them can be newer than the other.
        const source = pool.find(entry => entry.title.key === open.key)!;
        const related = relatedTitles(source.card, pool.filter(entry => entry !== source).map(entry => entry.card));
        return { items: await withSaved(viewer.userId, related), collections: [], continueWatching: [] };
      }
      if (request.query?.lookup === "1") {
        // Favourites and playlists ask only for the entries they show: files,
        // every file of an item (a playlist entry keeps its edition when the
        // file changes) and saved titles (kind:show).
        // Only files this viewer may see are returned.
        const list = (value: unknown) => (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 512);
        const files = new Set(list(request.query.file));
        const keys = new Set(list(request.query.key));
        const itemKeys = new Set(list(request.query.item));
        if (files.size > LOOKUP_LIMIT || keys.size > LOOKUP_LIMIT || itemKeys.size > LOOKUP_LIMIT) {
          return reply.code(400).send({ error: `lookup accepts at most ${LOOKUP_LIMIT} files, items and keys each` });
        }
        type LookupRow = { fileId: string; itemKey: string; kind: string; versionId?: string };
        // Null for custom/mock serving providers without `lookup`.
        const lookup = async (fileIds: string[], itemKeys: string[], titleKeys: string[]) => {
          const direct = await deps.invoke("lookup", { userId: viewer.userId, fileIds, itemKeys, titleKeys })
            .catch(() => null) as { items?: LookupRow[] } | null;
          return Array.isArray(direct?.items) ? direct.items : null;
        };
        let sourceItems = await lookup([...files], [...itemKeys], [...keys]);
        if (sourceItems === null) {
          const result = await deps.invoke("browse", { userId: viewer.userId }) as { items: Array<{ fileId: string; itemKey: string; kind: string; versionId?: string }> };
          sourceItems = result.items;
        }
        // Always apply local selection so legacy mocks that return their full catalog for unknown ops stay bounded.
        const picked = new Map<string, (typeof sourceItems)[number]>();
        const keyed = new Set<string>();
        for (const item of sourceItems) {
          const key = titleKey(item);
          if (files.has(item.fileId) || itemKeys.has(item.itemKey) || (keys.has(key) && !keyed.has(key))) {
            picked.set(item.fileId, item);
            if (keys.has(key)) keyed.add(key);
          }
        }
        // Only Favourites asks for saved titles. A saved show stands for the whole show, so the answer
        // also holds its card, and Play starts the same file as on the Series page.
        const savedShows = new Map(keys.size ? [...picked.values()].filter(item => item.kind === "series").map(item => [item.fileId, item]) : []);
        const episodes = new Map<string, LookupRow>();
        for (const fileId of savedShows.keys()) {
          // Serving returns one matched show, or every show when files without a match exist.
          if (episodes.has(fileId)) continue;
          const show = await deps.invoke("browse", { userId: viewer.userId, seriesOf: fileId }) as { items: LookupRow[] };
          for (const row of show.items) if (row.kind === "series") episodes.set(row.fileId, row);
        }
        // Only files without a match are grouped by their folder.
        const unmatched = [...episodes.values()].some(row => !row.itemKey.startsWith("series-"));
        const cards = (await libraryTitles([...episodes.values()], unmatched ? deps.seriesFiles : undefined)).flatMap(title => {
          const savedAs = title.members.flatMap(row => savedShows.has(row.fileId) ? [row.fileId, titleKey(savedShows.get(row.fileId)!)] : [])
            .filter(name => files.has(name) || keys.has(name));
          return savedAs.length ? [{ title, savedAs }] : [];
        });
        const items = [...new Map([...picked.values(), ...cards.map(card => representative(card.title))].map(item => [item.fileId, item])).values()];
        let rows: Array<Record<string, unknown>> = items;
        if (deps.enrichItems && items.length) {
          // A version badge depends on every visible file of the item, not only on the files this request names.
          const versions = await lookup([], [...new Set(items.map(item => item.itemKey))], []) ?? sourceItems;
          const versioned = new Set(versions.filter(item => (item.versionId ?? "default") !== "default").map(item => item.itemKey));
          rows = await deps.enrichItems(items, versioned);
        }
        const shown = new Map(rows.map(row => [row.fileId, row]));
        const answer = new Map([...picked.keys()].map(fileId => [fileId as unknown, shown.get(fileId)!]));
        const cardFiles = cards.flatMap(({ title }) => title.members.map(row => row.fileId));
        const [codecs, remuxes] = cardFiles.length
          ? await Promise.all([deps.videoCodecs?.(cardFiles), deps.bluRayRemuxes?.(cardFiles)])
          : [];
        for (const { title, savedAs } of cards) {
          const card = titleCard(title, shown.get(representative(title).fileId)!, codecs, remuxes);
          answer.set(card.fileId, { ...card, savedAs });
        }
        return { items: [...answer.values()], collections: [], continueWatching: [] };
      }
      const isSeriesItem = (item: { kind: string; itemKey: string }) => item.kind === "series" || item.itemKey.startsWith("series-");
      const seriesOf = request.query?.seriesOf;
      if (typeof seriesOf === "string") {
        // Ask serving only for candidate episodes of this show (falls back gracefully for mock providers).
        const scoped = await deps.invoke("browse", { userId: viewer.userId, seriesOf }) as { items: Array<Record<string, unknown> & { fileId: string; itemKey: string; kind: string }> };
        const candidates = scoped.items.filter(isSeriesItem);
        if (!candidates.some(item => item.fileId === seriesOf)) return reply.code(404).send({ error: "series not found" });
        const originalByFileId = new Map(candidates.map(item => [item.fileId, item]));
        const groupInputs = candidates.map(item => item.kind === "series" ? item : { ...item, kind: "series" });
        const files = deps.seriesFiles ? await deps.seriesFiles(groupInputs.map(item => item.fileId)) : new Map<string, SeriesFile>();
        const groups = groupSeries(groupInputs, files);
        const group = groups.find(candidate => candidate.members.some(member => member.item.fileId === seriesOf));
        if (!group) return reply.code(404).send({ error: "series not found" });
        const rawMembers = group.members.map(member => originalByFileId.get(member.item.fileId) ?? member.item);
        const enrichedMembers = deps.enrichItems
          ? await deps.enrichItems(rawMembers)
          : rawMembers;
        const sortedMembers = group.members
          .map((member, index) => ({ ...member, item: enrichedMembers[index]! as Record<string, unknown> & { fileId: string; itemKey: string; kind: string } }))
          .filter(member => member.item.kind === "series")
          .sort(compareMembers);
        if (!sortedMembers.some(member => member.item.fileId === seriesOf)) return reply.code(404).send({ error: "series not found" });
        const nonTrailerMembers = sortedMembers.filter(member => !member.isTrailer);
        const visibleMembers = nonTrailerMembers.length > 0 ? nonTrailerMembers : sortedMembers;
        return { items: visibleMembers.map(({ item, season, episode, episodeEnd, fileName }) => ({
          ...item,
          ...(season !== undefined ? { seasonNumber: season } : {}),
          ...(episode !== undefined ? { episodeNumber: episode } : {}),
          ...(episodeEnd !== undefined ? { episodeNumberEnd: episodeEnd } : {}),
          ...(fileName !== undefined ? { fileName } : {}),
        })) };
      }
      if (request.query?.group === "series") {
        const page = await explorerPage(viewer, request.query, "series", async (incomplete) => {
          // Request only series entries and skip non-still episode details (seriesRow drops episode details).
          const scoped = await deps.invoke("browse", { userId: viewer.userId, kind: "series" }) as { items: Array<Record<string, unknown> & { fileId: string; itemKey: string; kind: string }> };
          const rawSeries = scoped.items.filter(isSeriesItem);
          const [enrichedSeries, files] = await Promise.all([
            deps.enrichItems
              ? (deps.enrichItems(rawSeries, undefined, { includeEpisodes: false, incomplete }) as Promise<Array<Record<string, unknown> & { fileId: string; itemKey: string; kind: string }>>)
              : Promise.resolve(rawSeries),
            deps.seriesFiles ? deps.seriesFiles(rawSeries.map(item => item.fileId)) : Promise.resolve(new Map<string, SeriesFile>()),
          ]);
          const series = enrichedSeries.filter(item => item.kind === "series");
          const groups = groupSeries(series, files);
          const members = new Map<Record<string, unknown>, Array<Record<string, unknown>>>();
          const rows = groups.map(group => {
            const row = seriesRow(group);
            members.set(row, group.members.map(member => member.item));
            return row;
          });
          const fields = seriesFields({ ...mediaCollectionFields, libraryId: item => item.libraryId }, row => members.get(row) ?? [row]);
          return { rows, fields, facets: collectionFacets(series, mediaCollectionFields) };
        });
        return { ...page, items: await withSaved(viewer.userId, page.items) };
      }
      const browse = () => deps.invoke("browse", { userId: viewer.userId }) as Promise<{ items: Array<{ fileId: string; itemKey: string; kind: string; libraryId?: string; versionId?: string }>; continueWatching?: unknown }>;
      if (request.query?.explorer !== "1") {
        // To read, enrich and write every title takes much longer than to send it, so the text of the titles is kept.
        const revision = await listRevision(viewer);
        const { titles, ...first } = await keptLists.get(viewer.userId, revision, "library", async (incomplete) => {
          const { continueWatching, ...result } = await browse();
          const items = deps.enrichItems ? await deps.enrichItems(result.items, undefined, { incomplete }) : result.items;
          return { titles: JSON.stringify({ ...result, items }), continueWatching };
        });
        const { continueWatching } = revision === null ? first : await deps.invoke("browse", { userId: viewer.userId, view: "progress" }) as { continueWatching?: unknown };
        return reply.type("application/json; charset=utf-8").send(`${titles.slice(0, -1)},"continueWatching":${JSON.stringify(continueWatching ?? [])}}`);
      }
      // Limit: providers enumerate authorized records; push paging into browse when the provider contract supports it.
      // The alphabet index filters every authorised title before search, filters and paging.
      return explorerPage(viewer, request.query, "files", async (incomplete) => {
        // A second copy of a film has the same title and version as the first file. The player
        // chooses between such files itself, so one card stands for them. Each version keeps its card.
        const cards = new Map<string, string[]>();
        const copies = new Map<string, string[]>();
        const items = (await browse()).items.filter(item => {
          if (item.kind !== "movie") return true;
          const card = JSON.stringify([item.libraryId, item.itemKey, item.versionId ?? "default"]);
          const files = cards.get(card);
          if (files) { files.push(item.fileId); copies.set(files[0]!, files); return false; }
          cards.set(card, [item.fileId]);
          return true;
        });
        const [enriched, codecs, remuxes] = await Promise.all([
          (deps.enrichItems ? deps.enrichItems(items, undefined, { incomplete }) : items) as Promise<Row[]> | Row[],
          copies.size ? deps.videoCodecs?.([...copies.values()].flat()) : undefined,
          copies.size ? deps.bluRayRemuxes?.([...copies.values()].flat()) : undefined,
        ]);
        const rows = enriched.map(row => {
          const files = copies.get(String(row.fileId));
          if (!files) return row;
          const { videoCodec: _one, bluRayRemux: _source, ...card } = row;
          return { ...card, ...videoCodecsOf(files.map(fileId => codecs?.get(fileId))), ...remuxField(files.some(fileId => remuxes?.has(fileId))) };
        });
        return { rows, fields: { ...mediaCollectionFields, libraryId: item => item.libraryId }, facets: collectionFacets(rows, mediaCollectionFields) };
      });
    }, reply);
  });

  // The browser may keep an image, but it must ask before each use. So grants are
  // checked on every request, including after access is revoked.
  const sendImage = (reply: any, image: TaggedImage) => {
    reply.header("cache-control", "private, no-cache").header("etag", image.etag);
    return image.body ? reply.header("content-type", image.contentType).send(image.body) : reply.code(304).send();
  };

  app.get("/api/v1/library/:fileId/artwork/:variant", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const { fileId, variant } = request.params;
    if (variant !== "poster" && variant !== "backdrop") return reply.code(400).send({ error: "invalid artwork variant" });
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      try {
        if (!deps.artwork) throw new Error("artwork unavailable");
        return sendImage(reply, await deps.artwork(fileId, variant, request.headers["if-none-match"]));
      } catch {
        return reply.code(404).send({ error: "artwork unavailable" });
      }
    }, reply);
  });

  app.get("/api/v1/library/:fileId/headshot", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const { fileId } = request.params;
    const name = typeof request.query?.name === "string" ? request.query.name.trim() : "";
    if (!name || name.length > 160) return reply.code(400).send({ error: "name required" });
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      try {
        if (!deps.headshot) throw new Error("headshot unavailable");
        return sendImage(reply, await deps.headshot(fileId, name, request.headers["if-none-match"]));
      } catch {
        return reply.code(404).send({ error: "headshot unavailable" });
      }
    }, reply);
  });

  app.post("/api/v1/library/:fileId/resume", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    return guard(
      async () => {
        const result = await deps.invoke("set-resume", {
          userId: viewer.userId,
          fileId: request.params.fileId,
          positionMs: body.positionMs,
          durationMs: body.durationMs,
          allowRewind: body.allowRewind,
        }) as { resumePoint?: { positionMs?: number; durationMs?: number; dismissedAt?: string } };
        const pt = result?.resumePoint;
        const completed = Boolean(
          pt && typeof pt.durationMs === "number" && pt.durationMs > 0
          && typeof pt.positionMs === "number" && pt.positionMs / pt.durationMs >= 0.9,
        );
        if (completed || pt?.dismissedAt || (body.allowRewind === true && body.positionMs === 0)) {
          keptLists.invalidate(viewer.userId);
        }
        return result;
      },
      reply,
    );
  });

  // Watched state of one movie (every version) or one episode, for the acting viewer only.
  app.post("/api/v1/library/:fileId/watched", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    const watched = ((request.body ?? {}) as Record<string, unknown>).watched;
    if (typeof watched !== "boolean") return reply.code(400).send({ error: "watched must be a boolean" });
    return guard(async () => {
      const result = await deps.invoke("set-watched", { userId: viewer.userId, fileId: request.params.fileId, watched });
      keptLists.invalidate(viewer.userId);
      return result;
    }, reply);
  });

  app.get("/api/v1/library/:fileId/resume", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(
      () => deps.invoke("resume-point", { userId: viewer.userId, fileId: request.params.fileId }),
      reply,
    );
  });

  /** Add the video format and the Blu-ray remux source of each file. Files that still have the same name also get their folder, or else their file name. */
  const nameVersions = async <T extends Omit<PlaybackVersion, "directPlay">>(listed: readonly T[]): Promise<T[]> => {
    const fileIds = listed.map(version => version.fileId);
    const [codecs, remuxes] = await Promise.all([deps.videoCodecs?.(fileIds), deps.bluRayRemuxes?.(fileIds)]);
    const versions = listed.map(version => ({ ...version, ...(codecs?.has(version.fileId) ? { videoCodec: codecs.get(version.fileId) } : {}),
      ...remuxField(remuxes?.has(version.fileId)) }));
    const groups = new Map<string, T[]>();
    for (const version of versions) {
      const name = JSON.stringify([version.profileName, version.quality, version.detail]);
      groups.set(name, [...groups.get(name) ?? [], version]);
    }
    const twins = [...groups.values()].filter(group => group.length > 1);
    if (!twins.length) return versions;
    const files = await deps.seriesFiles?.(twins.flat().map(version => version.fileId));
    const details = new Map<string, string>();
    for (const group of twins) {
      const paths = group.map(version => files?.get(version.fileId)?.relativePath.split("/") ?? []);
      const differ = [-2, -1].map(part => paths.map(path => path.at(part) ?? ""))
        .find(parts => parts.every(Boolean) && new Set(parts).size === parts.length);
      const order = group.map(version => version.fileId).sort();
      group.forEach((version, index) => details.set(version.fileId,
        [version.detail, differ?.[index] ?? `File ${order.indexOf(version.fileId) + 1}`].filter(Boolean).join(" · ")));
    }
    return versions.map(version => details.has(version.fileId) ? { ...version, detail: details.get(version.fileId) } : version);
  };

  // The files that the title page of a film offers. Playback opens no session for this list.
  app.get("/api/v1/library/:fileId/versions", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(async () => ({ versions: await nameVersions(await deps.invoke("playback-versions", {
      userId: viewer.userId, fileId: request.params.fileId, versionNames: await deps.versionNames?.(),
    }) as Omit<PlaybackVersion, "directPlay">[]) }), reply);
  });

  app.get("/api/v1/upcoming", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    // The browser sends its local day. Another client gets the day of the server (`TZ`).
    const from: unknown = request.query?.from ?? usageDay(Date.now());
    const day = typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from) ? new Date(`${from}T00:00:00Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== from) return reply.code(400).send({ error: "from must be a date, YYYY-MM-DD" });
    try {
      if (!deps.upcoming) throw new Error("upcoming releases unavailable");
      return { upcoming: await deps.upcoming(viewer, from) };
    } catch {
      return reply.code(503).send({ error: "Upcoming releases are not available now." });
    }
  });

  app.get("/api/v1/history", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(async () => {
      const { history } = await deps.invoke("history", { userId: viewer.userId }) as {
        history: Array<{ fileId: string; itemKey?: string; title?: string; kind?: string; artworkUrl?: string | null }>;
      };
      // The plugin holds no metadata. Use the authorized poster proxy that Home cards use,
      // and enrich series entries with episode code + episode title so two episodes are distinct.
      const posters = new Map<string, string>();
      const episodeLabels = new Map<string, string>();
      const keyed = history.flatMap(({ fileId, itemKey, kind }) => typeof itemKey === "string" ? [{ fileId, itemKey, kind }] : []);
      if (deps.enrichItems && keyed.length > 0) {
        const enriched = await deps.enrichItems(keyed).catch(() => []) as Array<{
          fileId: string;
          kind?: string;
          title?: unknown;
          artworkUrl?: unknown;
          episode?: { episodeKey?: unknown; title?: unknown } | null;
        }>;
        for (const item of enriched) {
          const proxy = `/api/v1/library/${encodeURIComponent(item.fileId)}/artwork/poster`;
          // A custom poster adds `?v=` so browsers load the new image.
          if (typeof item.artworkUrl === "string" && item.artworkUrl.split("?")[0] === proxy) posters.set(item.fileId, item.artworkUrl);
          if (item.kind === "series" && item.episode && typeof item.episode === "object") {
            const show = typeof item.title === "string" && item.title.trim() ? item.title.trim() : null;
            const code = typeof item.episode.episodeKey === "string" && item.episode.episodeKey.trim()
              ? item.episode.episodeKey.trim().toUpperCase()
              : null;
            const epTitle = typeof item.episode.title === "string" && item.episode.title.trim()
              ? item.episode.title.trim()
              : null;
            const parts: string[] = [];
            if (show) parts.push(show);
            if (code) parts.push(code);
            if (epTitle && (!code || epTitle.toUpperCase() !== code)) parts.push(epTitle);
            if (parts.length > 0) episodeLabels.set(item.fileId, parts.join(" · "));
          }
        }
      }
      return {
        history: history.map(({ itemKey: _itemKey, ...entry }) => ({
          ...entry,
          ...(entry.kind === "series" && episodeLabels.has(entry.fileId) ? { title: episodeLabels.get(entry.fileId) } : {}),
          artworkUrl: posters.get(entry.fileId) ?? null,
        })),
      };
    }, reply);
  });

  // ---- AirPlay receiver grants ----

  const airplayGrants = new AirPlayGrants();

  /**
   * A receiver URL for an eligible Safari page: the page asked for one, the
   * caller is a browser sign-in acting as itself, and the session is open for
   * the decided file. The URL is relative; the browser resolves it.
   */
  const issueAirPlayGrant = async (
    request: any,
    viewer: { userId: string; browserSession?: string },
    negotiation: PlaybackNegotiation,
  ): Promise<string | null> => {
    if (request.headers?.[AIRPLAY_REQUEST_HEADER] !== "1" || !viewer.browserSession || !deps.browserSession) return null;
    const { decision } = negotiation;
    const state = await deps.invoke("session-state", { sessionId: decision.sessionId }).catch(() => null) as Record<string, unknown> | null;
    if (!state || state.closed || state.userId !== viewer.userId || typeof state.fileId !== "string") return null;
    const token = airplayGrants.issue({
      sessionId: decision.sessionId, userId: viewer.userId, fileId: state.fileId, mode: decision.mode, authSession: viewer.browserSession,
    });
    return `/api/v1/airplay/${token}/${decision.mode === "hls" ? "manifest.m3u8" : "stream"}`;
  };

  // ---- Capability negotiation ----

  app.post("/api/v1/negotiate/:fileId", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    return guard(async () => {
      const prepared: string[] = [];
      // Only core names a source path. Serving asks FFmpeg for the keyframe before the position, which needs the file.
      const inputPaths: Record<string, string> = {};
      // The stream then starts seconds before the position. A slow remote connection needs longer to load that than an encode takes.
      // A page that can send the video to an AirPlay receiver keeps the exact start for a stream that the receiver gets too:
      // the receiver does not know the position. Serving knows which streams those are.
      const forReceiver = request.headers?.[AIRPLAY_REQUEST_HEADER] === "1";
      const fromKeyframe = request.body?.seeksToStart === true && request.body.startPositionMs > 0 && viewerNetwork(request) === "local"
        && (!forReceiver || request.body.hlsFmp4 === true);
      if (deps.prepareProbe) {
        const ids = await deps.invoke("playback-candidates", {
          userId: viewer.userId, fileId: request.params.fileId,
        }) as string[];
        for (const id of ids) {
          if (!await deps.prepareProbe(id)) continue;
          prepared.push(id);
          const source = fromKeyframe ? await containedSource({ ...deps, mediaRoots }, id).catch(() => null) : null;
          if (!source) continue;
          inputPaths[id] = source;
        }
        // FFmpeg has 8 seconds to name the keyframe. Serving chooses the version later, so each disk must be awake.
        await Promise.all(Object.values(inputPaths).map((path) => (deps.wakeDisk ?? wakeDisk)(path)));
      }
      const { policySubtitleLanguage, ...out } = (await deps.invoke("negotiate", {
        ...(deps.prepareProbe ? { prepared, inputPaths } : {}),
        userId: viewer.userId,
        fileId: request.params.fileId,
        versionId: request.query?.versionId,
        anyVersion: request.body?.anyVersion,
        trackPreferences: request.body?.trackPreferences,
        startPositionMs: request.body?.startPositionMs,
        forReceiver,
        versionNames: await deps.versionNames?.(),
        capabilities: request.body,
        ...playbackClient(request),
      })) as PlaybackNegotiation & { policySubtitleLanguage?: string };
      // The plugin cannot see disk tracks. Match the chosen file, which may
      // differ from the requested file after a version switch.
      const preference = request.body?.trackPreferences?.subtitle;
      let result: PlaybackNegotiation = out.versions ? { ...out, versions: await nameVersions(out.versions) } : out;
      if (policySubtitleLanguage !== undefined && Array.isArray(request.body?.canDirectSubtitles) && request.body.canDirectSubtitles.includes("vtt")) {
        // A full subtitle comes before a forced one, which has only a few lines.
        const tracks = await diskTracks(viewer.userId, out.fileId ?? request.params.fileId);
        const match = trackInLanguage(tracks.filter(track => !track.forced), policySubtitleLanguage)
          ?? trackInLanguage(tracks, policySubtitleLanguage) ?? tracks.find(track => track.default);
        if (match) result = { ...result, decision: { ...out.decision, subtitleTrackId: match.trackId } };
      }
      if (preference?.format === "vtt" && Array.isArray(request.body.canDirectSubtitles)
        && request.body.canDirectSubtitles.includes("vtt") && (!out.decision.subtitleTrackId || out.trackFallbacks?.includes("subtitle"))) {
        const tracks = await diskTracks(viewer.userId, out.fileId ?? request.params.fileId);
        const match = trackInLanguage(tracks.filter(track => track.source === preference.source), String(preference.lang ?? ""));
        if (match) result = {
          ...result,
          decision: { ...out.decision, subtitleTrackId: match.trackId },
          trackFallbacks: out.trackFallbacks?.filter(type => type !== "subtitle"),
        };
      }
      const airplayUrl = await issueAirPlayGrant(request, viewer, result);
      if (airplayUrl) reply.header("Cache-Control", "no-store");
      return airplayUrl ? { ...result, decision: { ...result.decision, airplayUrl } } : result;
    }, reply);
  });

  // ---- Disk of an open title page ----

  const waking = new Set<string>();
  /**
   * Wake the disk of the file that Play would start. No synchronous file call may come here: it would stop the whole
   * server until the disk answers. The media facts stay as they are, because a check can read the disk of each version.
   */
  const wakeTitle = async (request: any, userId: string): Promise<void> => {
    const { fileId } = await deps.invoke("playback-choice", {
      userId, fileId: request.params.fileId, capabilities: request.body, ...playbackClient(request),
    }) as { fileId: string };
    // More titles start as before: playback itself waits for the disk.
    if (waking.has(fileId) || waking.size >= TITLE_WAKE_LIMIT) return;
    waking.add(fileId);
    try {
      const path = await deps.resolvePath(fileId);
      if (!path) return;
      const real = await realpath(path);
      // The library of the file first: the folder of another library can be on another disk that sleeps.
      const other = (root: string) => Number(![path, real].some(file => isInside(pathResolve(root), file)));
      for (const root of [...await mediaRoots()].sort((a, b) => other(a) - other(b))) {
        const realRoot = await realpath(root).catch(() => null);
        // The same read as `wakeDisk`, without its limit: a read that is still open must keep its place.
        if (realRoot && isInside(realRoot, real)) {
          await (deps.wakeDisk ?? readSomewhere)(real);
          return;
        }
      }
    } finally {
      waking.delete(fileId);
    }
  };

  // The answer comes before the work and is always the same, so it does not show if the viewer can see the file.
  app.post("/api/v1/library/:fileId/wake", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    void wakeTitle(request, viewer.userId).catch(() => undefined);
    return reply.code(204).send();
  });

  // ---- Direct-play bytes (ffmpeg bypassed entirely on this path) ----

  app.get("/api/v1/stream/:fileId", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    try {
      const sessionId = typeof request.query?.sessionId === "string" ? request.query.sessionId : null;
      if (sessionId) {
        const state = (await deps.invoke("session-state", { sessionId })) as Record<string, unknown>;
        if (state.closed || state.userId !== viewer.userId || state.fileId !== request.params.fileId) {
          return reply.code(403).send({ error: "playback session is not valid for this stream" });
        }
        await deps.invoke("session-touch", { sessionId });
      }
      // Authorization choke point BEFORE any byte is read.
      await deps.invoke("authorize", { userId: viewer.userId, fileId: request.params.fileId });
      const real = assertContained(await deps.resolvePath(String(request.params.fileId)));
      // Defense in depth: containment against declared roots, again.
      const contained = await inMediaRoot(real);
      if (!contained) return reply.code(403).send({ error: "path escapes declared media roots" });
      // The real type matters: a browser plays WebM only when the response names it.
      return await serveFileBytes(request, reply, real, contentTypeFor(real));
    } catch (err) {
      return reply.code(errStatus(err)).send({ error: (err as Error).message });
    }
  });

  // ---- Subtitles ----

  // Text subtitles found on disk (sidecar files and embedded text streams)
  // join the plugin inventory as WebVTT tracks. Their ids name the file, so
  // a content read authorizes the viewer for that file and finds the source
  // again from the core path. Ids stay under Fastify's 100-character
  // parameter limit for catalog ids (`existing:<64 hex>`) and UUIDs; a file
  // whose id cannot fit lists no disk tracks.
  //   disk.x<64 hex>.<local>     catalog id `existing:<64 hex>`
  //   disk.r<id>.<local>         id of [A-Za-z0-9_-] only
  //   disk.b<base64url id>.<local> any other id
  // <local> is `s<16 hex>` (sidecar) or `e<stream index>` (embedded).
  const DISK_TRACK = /^disk\.(x[0-9a-f]{64}|[rb][A-Za-z0-9_-]{1,76})\.(s[0-9a-f]{16}|e\d{1,5})$/;
  const diskFileKey = (fileId: string) => {
    const catalog = /^existing:([0-9a-f]{64})$/.exec(fileId);
    if (catalog) return `x${catalog[1]}`;
    return /^[A-Za-z0-9_-]+$/.test(fileId) ? `r${fileId}` : `b${Buffer.from(fileId).toString("base64url")}`;
  };
  const diskFileId = (key: string) => key[0] === "x" ? `existing:${key.slice(1)}`
    : key[0] === "r" ? key.slice(1) : Buffer.from(key.slice(1), "base64url").toString("utf8");
  const diskTrackId = (fileId: string, localId: string) =>
    `disk.${diskFileKey(fileId)}.${localId.startsWith("sidecar-") ? `s${localId.slice(8)}` : `e${localId.slice(9)}`}`;

  /** Authorized media path of a file inside the media roots; throws 403/404. */
  const subtitleLocation = async (userId: string, fileId: string): Promise<SubtitleLocation> => {
    await deps.invoke("authorize", { userId, fileId });
    const mediaPath = assertContained(await deps.resolvePath(fileId));
    const roots: string[] = [];
    for (const root of await mediaRoots()) {
      try { roots.push(realpathSync(pathResolve(root))); } catch { /* A missing root authorizes nothing. */ }
    }
    if (!isInMediaRoot(roots, mediaPath)) throw Object.assign(new Error("path escapes declared media roots"), { statusCode: 403 });
    if (!deps.probeDetail?.(fileId)?.streams.length) await deps.prepareProbe?.(fileId);
    return { mediaPath, roots, detail: deps.probeDetail?.(fileId) };
  };

  /** Disk tracks of a visible file; a file without a readable source has none. */
  const diskTracks = async (userId: string, fileId: string) => {
    let location: SubtitleLocation;
    try {
      location = await subtitleLocation(userId, fileId);
    } catch {
      return [];
    }
    // A longer id would exceed Fastify's parameter limit (414), so it is not listed.
    return (await listMediaSubtitles(location)).map((track) => ({
      trackId: diskTrackId(fileId, track.trackId),
      lang: track.lang,
      format: "vtt" as const,
      source: track.source === "sidecar" ? "external" as const : "embedded" as const,
      label: track.label,
      default: track.default,
      forced: track.forced,
      hearingImpaired: track.hearingImpaired,
    })).filter((track) => DISK_TRACK.test(track.trackId));
  };

  // NOTE: registered BEFORE /library/:fileId/subtitles so "subtitles" in the
  // second path segment is never swallowed as a :fileId parameter.
  app.get("/api/v1/library/subtitles/:trackId", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const trackId = String(request.params.trackId);
    if (trackId.startsWith("disk.")) {
      const match = DISK_TRACK.exec(trackId);
      if (!match) return reply.code(404).send({ error: "subtitle track not found" });
      const fileId = diskFileId(match[1]!);
      const localId = match[2]!.startsWith("s") ? `sidecar-${match[2]!.slice(1)}` : `embedded-${match[2]!.slice(1)}`;
      // A client that goes away ends its own wait. Other readers of the file keep theirs.
      const cancelled = new AbortController();
      const onClose = () => { if (!reply.raw.writableEnded) cancelled.abort(); };
      reply.raw.once("close", onClose);
      try {
        const vtt = await readSubtitleVtt(await subtitleLocation(viewer.userId, fileId), localId, { signal: cancelled.signal });
        reply.raw.off("close", onClose);
        return reply
          .header("Content-Type", "text/vtt; charset=utf-8")
          .header("Cache-Control", "private, no-store")
          .send(vtt);
      } catch (err) {
        reply.raw.off("close", onClose);
        if (cancelled.signal.aborted) return reply;
        return reply.code(errStatus(err)).send({ error: (err as Error).message });
      }
    }
    return guard(async () => {
      const out = (await deps.invoke("subtitle-content", {
        userId: viewer.userId,
        trackId,
      })) as { content?: string; format?: string };
      reply.header("Content-Type", "text/vtt; charset=utf-8");
      return out.content ?? "";
    }, reply);
  });

  app.get("/api/v1/library/:fileId/subtitles", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(async () => {
      const fileId = String(request.params.fileId);
      const inventory = (await deps.invoke("subtitle-inventory", { userId: viewer.userId, fileId })) as { tracks?: unknown[] };
      return { ...inventory, tracks: [...(inventory.tracks ?? []), ...await diskTracks(viewer.userId, fileId)] };
    }, reply);
  });

  app.post("/api/v1/library/:fileId/subtitles", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    return guard(
      () =>
        deps.invoke("add-external-subtitle", {
          userId: viewer.userId,
          fileId: request.params.fileId,
          lang: body.lang,
          format: body.format,
          content: body.content,
        }),
      reply,
    );
  });

  // ---- Transcode sessions ----

  app.post("/api/v1/transcode-session", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    return guard(
      async () => {
        if (deps.prepareProbe && typeof body.fileId === "string") {
          await deps.invoke("authorize", { userId: viewer.userId, fileId: body.fileId });
          if (!await deps.prepareProbe(body.fileId)) throw new Error("not_found");
        }
        return deps.invoke("open-session", {
          userId: viewer.userId,
          fileId: body.fileId,
          qualities: body.qualities,
          startPositionMs: body.startPositionMs,
          reason: body.reason,
          ...playbackClient(request),
        });
      },
      reply,
    );
  });

  /**
   * Viewer-bound session authorization: the requesting session user (or
   * explicitly named viewer for privileged callers) must match the userId
   * the session was opened with. Returns the session state, or null after
   * sending 403/404.
   */
  const authorizedSession = async (request: any, reply: any, allowClosed = false): Promise<Record<string, unknown> | null> => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return null;
    const state = (await deps.invoke("session-state", {
      sessionId: request.params.sessionId,
    })) as Record<string, unknown>;
    if (state.closed && !allowClosed) {
      return reply.code(404).send({ error: "session not active" });
    }
    if (state.userId !== viewer.userId) {
      return reply.code(403).send({ error: "session belongs to a different viewer" });
    }
    return { ...state, browserSession: viewer.browserSession };
  };

  const closeOwnedSession = async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply, true);
    if (!state) return;
    airplayGrants.revokeSession(String(request.params.sessionId));
    return guard(async () => {
      const result = await deps.invoke("close-session", {
        sessionId: request.params.sessionId,
        reason: "client_close",
      });
      if (typeof state.userId === "string") keptLists.invalidate(state.userId);
      return result;
    }, reply);
  };

  app.delete("/api/v1/transcode-session/:sessionId", closeOwnedSession);
  app.delete("/api/v1/playback-session/:sessionId", closeOwnedSession);

  // Media's activity panel: the acting viewer's open sessions only, without other viewers or file paths.
  app.get("/api/v1/playback-sessions", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    return guard(async () => {
      const { sessions } = await deps.invoke("playback-sessions", {}) as { sessions: Array<Record<string, unknown>> };
      return {
        sessions: sessions
          .filter((session) => session.userId === viewer.userId && session.state !== "ended")
          .map((session) => ({
            sessionId: String(session.sessionId),
            fileId: String(session.fileId),
            title: String(session.title ?? ""),
            mode: session.mode === "hls" ? "hls" : "direct",
            state: String(session.state),
            positionMs: Number(session.positionMs) || 0,
            durationMs: Number(session.durationMs) || 0,
            startedAt: String(session.startedAt),
          })),
      };
    }, reply);
  });

  app.post("/api/v1/playback-session/:sessionId/touch", async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply);
    if (!state) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    return guard(async () => {
      const sessionId = request.params.sessionId;
      const result = await deps.invoke("session-touch", {
        sessionId, positionMs: body.positionMs, durationMs: body.durationMs, paused: body.paused,
      });
      if (typeof state.browserSession === "string") airplayGrants.touch(sessionId, state.browserSession);
      const serverLoad = deps.systemLoad?.();
      if (serverLoad && result && typeof result === "object" && !Array.isArray(result)) {
        return { ...(result as Record<string, unknown>), serverLoad };
      }
      return result;
    }, reply);
  });

  app.post("/api/v1/hls/:sessionId/start", async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply);
    if (!state) return;
    return guard(async () => {
      const result = await startHlsTranscode({ ...deps, mediaRoots }, String(request.params.sessionId), String(state.fileId ?? ""));
      if (!result.ok) return reply.code(result.status).send({ error: result.error });
      return { ...result.started, ready: true };
    }, reply);
  });

  /** The master manifest of a session. One worker writes one rendition, so it names exactly one. */
  const masterManifest = (state: Record<string, unknown>, playlist: string): string => {
    const quality = ((state.qualities as string[] | undefined) ?? [])[0];
    const videoKbps = typeof state.maxBitrateKbps === "number" && state.maxBitrateKbps > 0 ? state.maxBitrateKbps : 4_000;
    const attributes = [`BANDWIDTH=${(videoKbps + 192) * 1000}`];
    if (quality && /^\d+x\d+$/.test(quality)) attributes.push(`RESOLUTION=${quality}`);
    return ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-STREAM-INF:${attributes.join(",")}`, playlist].join("\n") + "\n";
  };

  /**
   * Send the worker playlist of a session. A native player first waits for
   * the startup prebuffer. The caller handles a missing output path or an
   * unavailable AirPlay playlist.
   */
  const sendPlaylist = async (reply: any, sessionId: string, client: "managed" | "native" | "airplay", firstSegment = 0): Promise<boolean> => {
    const playlistPath = deps.resolveSegmentPath?.(sessionId, "playlist.m3u8") ?? null;
    if (!playlistPath) return false;
    if (client !== "managed") {
      if (reply.raw.destroyed) return true;
      const disconnected = new AbortController();
      const onClose = () => disconnected.abort();
      reply.raw.once("close", onClose);
      try {
        await waitForNativePlaylist(playlistPath, inHlsRoot, disconnected.signal);
      } finally {
        reply.raw.off("close", onClose);
      }
      if (disconnected.signal.aborted) return true;
    }
    const real = existsSync(playlistPath) ? realpathSync(pathResolve(playlistPath)) : null;
    if (real && inHlsRoot(real)) {
      // FFmpeg adds lines at any time. Read the text once, so that the announced size is the size of the answer.
      const text = readFileSync(real, "utf8");
      reply.code(200).header("Content-Type", "application/vnd.apple.mpegurl").send(firstSegment > 0 ? playlistFrom(text, firstSegment) : text);
      return true;
    }
    if (client === "airplay") return false;
    reply.code(503).send({ error: "HLS playlist is not ready; start the transcode session first" });
    return true;
  };

  /** Send a real, contained worker output file. Returns false when the session has no worker output path. */
  const sendSegment = async (reply: any, sessionId: string, segmentName: string): Promise<boolean> => {
    const filePath = deps.resolveSegmentPath?.(sessionId, segmentName) ?? null;
    if (!filePath) return false;
    const real = existsSync(filePath) ? realpathSync(pathResolve(filePath)) : null;
    if (real && inHlsRoot(real)) {
      reply
        .code(200)
        .header("Content-Type", segmentContentType(segmentName))
        .header("Content-Length", String(statSync(real).size));
      reply.send(createReadStream(real));
      return true;
    }
    reply.code(404).send({ error: "segment not yet available" });
    return true;
  };

  app.get("/api/v1/hls/:sessionId/manifest.m3u8", async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply);
    if (!state) return;
    return guard(async () => {
      await deps.invoke("session-touch", { sessionId: request.params.sessionId });
      // A native player marks its manifest; its playlist request then waits for a prebuffer.
      const playlist = request.query?.native === "1" ? "0/playlist.m3u8?native=1" : "0/playlist.m3u8";
      reply.header("Content-Type", "application/vnd.apple.mpegurl");
      return masterManifest(state, playlist);
    }, reply);
  });

  app.get("/api/v1/hls/:sessionId/:quality/playlist.m3u8", async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply);
    if (!state) return;
    return guard(async () => {
      await deps.invoke("session-touch", { sessionId: request.params.sessionId });
      const client = request.query?.native === "1" ? "native" : "managed";
      if (await sendPlaylist(reply, String(request.params.sessionId), client, Number(state.firstSegment ?? 0))) return reply;
      const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:4",
        "#EXTINF:4.0,",
        "seg0.ts",
        "#EXTINF:4.0,",
        "seg1.ts",
        "#EXT-X-ENDLIST",
      ];
      reply.header("Content-Type", "application/vnd.apple.mpegurl");
      return lines.join("\n") + "\n";
    }, reply);
  });

  app.get("/api/v1/hls/:sessionId/:quality/:segment", async (request: any, reply: any) => {
    const state = await authorizedSession(request, reply);
    if (!state) return;
    return guard(async () => {
      await deps.invoke("session-touch", { sessionId: request.params.sessionId, segment: request.params.segment });
      // Serve only a real worker output or an explicitly supplied valid test
      // payload. Never report filler bytes as playable MPEG-TS.
      const segmentName = String(request.params.segment);
      if (!/^[A-Za-z0-9._-]+$/.test(segmentName)) {
        return reply.code(400).send({ error: "invalid segment name" });
      }
      if (await sendSegment(reply, String(request.params.sessionId), segmentName)) return reply;
      if (deps.segmentPayload) {
        reply.header("Content-Type", "video/mp2t");
        return deps.segmentPayload();
      }
      return reply.code(503).send({ error: "HLS transcoding is not configured on this server" });
    }, reply);
  });

  // ---- AirPlay receiver routes ----
  //
  // A receiver has no cookie. The grant in the path names one session; each
  // request re-checks the browser sign-in, the live session, the viewer's
  // library access and file authorization. Every refusal is the same 404, and
  // no answer is cached. Only reads exist here: no start, touch or close.

  const airplayRefusal = (reply: any) => reply.code(404).send({ error: "not found" });

  /** Resolve and re-check a grant for one route kind. Returns null after it sent the refusal. */
  const airplayGrant = async (request: any, reply: any, mode: AirPlayGrant["mode"]): Promise<(AirPlayGrant & { state: Record<string, unknown> }) | null> => {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").header("X-Content-Type-Options", "nosniff");
    const grant = airplayGrants.resolve(String(request.params.grant ?? ""));
    if (!grant || grant.mode !== mode || !deps.browserSession) return airplayRefusal(reply);
    try {
      const signIn = await deps.browserSession(grant.authSession);
      if (!signIn || signIn.userId !== grant.userId) return airplayRefusal(reply);
      const state = (await deps.invoke("session-state", { sessionId: grant.sessionId })) as Record<string, unknown>;
      if (state.closed || state.userId !== grant.userId || state.fileId !== grant.fileId || state.mode !== grant.mode) {
        airplayGrants.revokeSession(grant.sessionId);
        return airplayRefusal(reply);
      }
      if (deps.resolveLibraryAccess) {
        const libraries = await deps.resolveLibraryAccess(grant.userId, signIn.role === "admin");
        await deps.invoke("set-viewer", { userId: grant.userId, libraries: [...libraries] });
      }
      await deps.invoke("authorize", { userId: grant.userId, fileId: grant.fileId });
      await deps.invoke("session-touch", { sessionId: grant.sessionId, segment: request.params.segment });
      airplayGrants.touch(grant.sessionId, grant.authSession);
      return { ...grant, state };
    } catch {
      return airplayRefusal(reply);
    }
  };

  /** Send a receiver answer; a failure after the checks is a generic refusal, never internal detail. */
  const airplayServe = async (reply: any, send: () => Promise<unknown>) => {
    try {
      return await send();
    } catch {
      if (reply.sent) return;
      return airplayRefusal(reply);
    }
  };

  app.get("/api/v1/airplay/:grant/manifest.m3u8", async (request: any, reply: any) => {
    const grant = await airplayGrant(request, reply, "hls");
    if (!grant) return;
    return airplayServe(reply, async () => {
      // Relative: the receiver resolves it against this URL, so the grant stays in one path.
      reply.header("Content-Type", "application/vnd.apple.mpegurl");
      return masterManifest(grant.state, "0/playlist.m3u8");
    });
  });

  app.get("/api/v1/airplay/:grant/0/playlist.m3u8", async (request: any, reply: any) => {
    const grant = await airplayGrant(request, reply, "hls");
    if (!grant) return;
    return airplayServe(reply, async () => {
      // A receiver is a native HLS player: it always gets the startup prebuffer.
      if (await sendPlaylist(reply, grant.sessionId, "airplay", Number(grant.state.firstSegment ?? 0))) return reply;
      return airplayRefusal(reply);
    });
  });

  app.get("/api/v1/airplay/:grant/0/:segment", async (request: any, reply: any) => {
    const segmentName = String(request.params.segment);
    if (!WORKER_SEGMENT_RE.test(segmentName)) {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      return airplayRefusal(reply);
    }
    const grant = await airplayGrant(request, reply, "hls");
    if (!grant) return;
    return airplayServe(reply, async () => {
      const filePath = deps.resolveSegmentPath?.(grant.sessionId, segmentName) ?? null;
      const real = filePath && existsSync(filePath) ? realpathSync(pathResolve(filePath)) : null;
      if (!real || !inHlsRoot(real) || !statSync(real).isFile() || statSync(real).size === 0) return airplayRefusal(reply);
      reply.code(200).header("Content-Type", segmentContentType(segmentName)).header("Content-Length", String(statSync(real).size));
      return reply.send(createReadStream(real));
    });
  });

  app.get("/api/v1/airplay/:grant/stream", async (request: any, reply: any) => {
    const grant = await airplayGrant(request, reply, "direct");
    if (!grant) return;
    return airplayServe(reply, async () => {
      const real = assertContained(await deps.resolvePath(grant.fileId));
      if (!(await inMediaRoot(real))) return airplayRefusal(reply);
      return await serveFileBytes(request, reply, real, contentTypeFor(real));
    });
  });

  if (deps.watchSync) {
    registerWatchSyncRoutes(app, {
      ...deps.watchSync,
      invoke: deps.invoke,
      requireAuth: deps.requireAuth,
      ...(deps.resolveLibraryAccess ? { resolveLibraryAccess: deps.resolveLibraryAccess } : {}),
      ...(deps.enrichItems ? { enrichItems: deps.enrichItems } : {}),
    });
  }

  // ---- Media segments (skip intro, recap, credits) ----

  app.get("/api/v1/media/:id/segments", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const fileId = String(request.params?.id ?? "");
    if (!fileId) return reply.code(400).send({ error: "media id required" });
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      if (!deps.mediaSegments) {
        return { mediaItemId: fileId, segments: [], durationSec: null, analyzedAt: null };
      }
      const probeRequested = request.query?.probe === "1" || request.query?.probe === "true";
      if (!probeRequested) {
        // Cache-only read so idle media disks stay asleep.
        const cached = await deps.mediaSegments.get(fileId);
        return cached
          ? { mediaItemId: fileId, segments: cached.segments, durationSec: cached.durationSec, analyzedAt: cached.analyzedAt }
          : { mediaItemId: fileId, segments: [], durationSec: null, analyzedAt: null };
      }
      const rawPath = await deps.resolvePath(fileId);
      if (!rawPath) return reply.code(404).send({ error: "media file not found" });
      const real = assertContained(rawPath);
      if (!(await inMediaRoot(real))) return reply.code(403).send({ error: "media path outside roots" });
      const info = await stat(real);
      const fingerprint = { sizeBytes: info.size, mtimeMs: info.mtimeMs };
      const cached = await deps.mediaSegments.get(fileId, fingerprint);
      if (cached) {
        return { mediaItemId: fileId, segments: cached.segments, durationSec: cached.durationSec, analyzedAt: cached.analyzedAt };
      }
      const durationMs = deps.probeDetail?.(fileId)?.durationMs;
      const durationSec = typeof durationMs === "number" && durationMs > 0 ? durationMs / 1000 : null;
      const record = await deps.mediaSegments.analyzeEpisodeChapters({
        mediaItemId: fileId,
        filePath: real,
        fingerprint,
        durationSec,
      });
      return { mediaItemId: fileId, segments: record.segments, durationSec: record.durationSec, analyzedAt: record.analyzedAt };
    }, reply);
  });

  app.post("/api/v1/media/:id/segments/analyze", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.write");
    if (!viewer) return;
    if (!viewer.isAdmin) return reply.code(403).send({ error: "administrator required" });
    const fileId = String(request.params?.id ?? "");
    if (!fileId) return reply.code(400).send({ error: "media id required" });
    if (!deps.mediaSegments) return reply.code(503).send({ error: "Media segment analysis is unavailable." });
    const body = (request.body ?? {}) as { force?: boolean; includeCredits?: boolean };
    return guard(async () => {
      const rawPath = await deps.resolvePath(fileId);
      if (!rawPath) return reply.code(404).send({ error: "media file not found" });
      const real = assertContained(rawPath);
      if (!(await inMediaRoot(real))) return reply.code(403).send({ error: "media path outside roots" });
      const siblingList = deps.resolveSeasonEpisodes
        ? await deps.resolveSeasonEpisodes(fileId)
        : [{ fileId, filePath: real, durationSec: (deps.probeDetail?.(fileId)?.durationMs ?? 0) / 1000 || null }];
      const episodes: MediaEpisodeInput[] = [];
      for (const sibling of siblingList) {
        try {
          const siblingReal = assertContained(sibling.filePath);
          if (!(await inMediaRoot(siblingReal))) continue;
          const info = await stat(siblingReal);
          const durationMs = deps.probeDetail?.(sibling.fileId)?.durationMs;
          const durationSec = sibling.durationSec
            ?? (typeof durationMs === "number" && durationMs > 0 ? durationMs / 1000 : null);
          episodes.push({
            mediaItemId: sibling.fileId,
            filePath: siblingReal,
            fingerprint: { sizeBytes: info.size, mtimeMs: info.mtimeMs },
            durationSec,
          });
        } catch {
          // Skip unavailable sibling files on disk.
        }
      }
      if (episodes.length === 0) return reply.code(404).send({ error: "media file not found on disk" });
      const records = await deps.mediaSegments!.analyzeSeason(episodes, {
        force: body.force === true,
        includeCredits: body.includeCredits !== false,
      });
      const current = records.find((entry) => entry.mediaItemId === fileId) ?? records[0] ?? null;
      return {
        mediaItemId: fileId,
        analyzedCount: records.length,
        record: current,
        records,
      };
    }, reply);
  });

  // ---- Seek-bar preview thumbnails (sprite sheets + WebVTT) ----

  app.get("/api/v1/media/:id/seek-previews", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const fileId = String(request.params?.id ?? "");
    if (!fileId) return reply.code(400).send({ error: "media id required" });
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      if (!deps.seekPreviews) {
        return { status: "idle", mediaItemId: fileId, manifest: null };
      }
      const cached = await deps.seekPreviews.readManifest(fileId);
      if (cached) {
        return {
          status: "ready",
          mediaItemId: fileId,
          manifest: cached,
          vttUrl: `/api/v1/media/${encodeURIComponent(fileId)}/seek-previews/thumbnails.vtt`,
          spriteUrlTemplate: `/api/v1/media/${encodeURIComponent(fileId)}/seek-previews/sprite/{index}`,
        };
      }
      const currentStatus = await deps.seekPreviews.getStatus(fileId);
      if (currentStatus === "generating") {
        return { status: "generating", mediaItemId: fileId, manifest: null };
      }
      const prepare = request.query?.prepare === "1" || request.query?.prepare === "true";
      if (prepare) {
        const rawPath = await deps.resolvePath(fileId);
        if (rawPath) {
          const real = assertContained(rawPath);
          if (await inMediaRoot(real)) {
            let durationMs = deps.probeDetail?.(fileId)?.durationMs;
            if (!durationMs && deps.prepareProbe) {
              await deps.prepareProbe(fileId).catch(() => undefined);
              durationMs = deps.probeDetail?.(fileId)?.durationMs;
            }
            const durationSeconds = typeof durationMs === "number" && durationMs > 0 ? durationMs / 1000 : 0;
            if (durationSeconds > 0) {
              // Fire-and-forget single-flight generation bound strictly to service shutdown.
              void deps.seekPreviews.ensureGenerated({
                mediaItemId: fileId,
                filePath: real,
                durationSeconds,
              }).catch(() => undefined);
              return { status: "generating", mediaItemId: fileId, manifest: null };
            }
          }
        }
      }
      return { status: "idle", mediaItemId: fileId, manifest: null };
    }, reply);
  });

  app.get("/api/v1/media/:id/seek-previews/thumbnails.vtt", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const fileId = String(request.params?.id ?? "");
    if (!fileId) return reply.code(400).send({ error: "media id required" });
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      if (!deps.seekPreviews) return reply.code(404).send({ error: "seek previews unavailable" });
      const manifest = await deps.seekPreviews.readManifest(fileId);
      if (!manifest) return reply.code(404).send({ error: "seek previews not ready" });
      const vtt = formatSeekPreviewVtt(
        manifest.cues,
        (idx) => `/api/v1/media/${encodeURIComponent(fileId)}/seek-previews/sprite/${idx}`,
      );
      return reply
        .code(200)
        .header("Content-Type", "text/vtt; charset=utf-8")
        .header("Cache-Control", "private, max-age=3600")
        .send(vtt);
    }, reply);
  });

  app.get("/api/v1/media/:id/seek-previews/sprite/:index", async (request: any, reply: any) => {
    const viewer = await actingViewer(request, reply, "serving.read");
    if (!viewer) return;
    const fileId = String(request.params?.id ?? "");
    const rawIndex = String(request.params?.index ?? "");
    if (!fileId) return reply.code(400).send({ error: "media id required" });
    if (!/^\d{1,6}$/.test(rawIndex)) return reply.code(400).send({ error: "invalid sprite index" });
    const index = Number(rawIndex);
    return guard(async () => {
      await deps.invoke("authorize", { userId: viewer.userId, fileId });
      if (!deps.seekPreviews) return reply.code(404).send({ error: "seek previews unavailable" });
      const spritePath = await deps.seekPreviews.resolveSpritePath(fileId, index);
      if (!spritePath) return reply.code(404).send({ error: "sprite sheet not found" });
      const size = statSync(spritePath).size;
      reply
        .code(200)
        .header("Content-Type", "image/jpeg")
        .header("Content-Length", String(size))
        .header("Cache-Control", "private, max-age=86400")
        .header("X-Content-Type-Options", "nosniff");
      return reply.send(createReadStream(spritePath));
    }, reply);
  });
}
