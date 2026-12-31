/**
 * Real in-process BitTorrent transport.
 *
 * Supports three explicit network policies:
 *  - "disabled": no tracker, DHT, or peer discovery (default, fail-closed);
 *  - "loopback": loopback-only trackers with DHT and PEX off (test tracer);
 *  - "public": internet trackers (HTTP/HTTPS/UDP/WS), DHT, and PEX for public
 *    torrents. Private torrents (BEP 27 `info.private === 1`) always keep DHT
 *    and PEX disabled.
 *
 * In "public" mode an HTTP tracker, a web seed, also after a redirect, and a
 * peer that Tantalar contacts must have a public address. A torrent can name any
 * address.
 *
 * LSD, NAT traversal (UPnP/PMP), and uTP stay disabled. Web seeds stay disabled
 * outside "public" mode. No external daemon is started or contacted.
 *
 * WebTorrent and the quarantine store are MIT licensed. WebTorrent is pinned
 * to 1.9.7 because later releases require either obsolete JSON import syntax
 * on Node 22+ or a native WebRTC build blocked by this repository's dependency
 * policy. The upgrade remains explicit release debt, not hidden runtime magic.
 */
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  readFileSync,
} from "node:fs";
import { open, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isPrivateLiteral, isPublicAddress } from "@tantalar/plugin-sdk";
import type WebTorrent from "webtorrent";
import {
  DEFAULT_TORRENT_LIMITS,
  parseMagnet,
  parseTorrentFile,
  pieceCoverage,
  type EngineFile,
  type EngineTorrent,
  type TorrentEngine,
  type TorrentInputLimits,
} from "./engine.js";
import { attachWebSeedAgent, installTrackerSafety } from "./tracker-transport.js";

type NativeTorrent = WebTorrent.Torrent & {
  readonly torrentFile: Buffer;
  readonly pieces: Array<unknown | null>;
  readonly wires: Array<{ destroy(): void }>;
  readonly private?: boolean;
  readonly urlList?: readonly string[];
  readonly _peers?: Record<string, unknown>;
  readonly addWebSeed?: (url: string) => void;
  readonly discovery?: { tracker?: { update(): void } };
};

export type TrackerMode = "disabled" | "loopback" | "public";

type ParsedTorrent = ReturnType<typeof parseTorrentFile>;

interface LiveTorrent {
  /** WebTorrent destroys a torrent on an error. Resume then opens a new one. */
  native: NativeTorrent;
  readonly metadata: Buffer;
  readonly parsed: ParsedTorrent;
  readonly view: EngineTorrent;
  readonly storageBase: string;
  completedAt: number | null;
  /** The stamp is taken one time for each open torrent. */
  stamped: boolean;
  /** Verify found a fault. A stamp that is not on disk yet must not appear after it. */
  faulty?: boolean;
}

interface FileStamp {
  readonly id: string;
  readonly modtimes: number[];
}

export interface WebTorrentEngineOptions extends Partial<TorrentInputLimits> {
  readonly trackerMode?: TrackerMode;
  /** Public DHT discovery; effective only when trackerMode === "public" and torrent is not private. */
  readonly dht?: boolean;
  /** Peer Exchange (BEP 11); effective only when trackerMode === "public" and torrent is not private. */
  readonly pex?: boolean;
  /** Optional DHT bootstrap override (e.g. false in offline tests). */
  readonly dhtBootstrap?: boolean | readonly string[];
  readonly metadataTimeoutMs?: number;
  readonly maxConnections?: number;
  readonly downloadLimitBytesPerSecond?: number;
  readonly uploadLimitBytesPerSecond?: number;
  /** Called with all bytes each torrent receives from peers, before hash checks. */
  readonly onReceived?: (bytes: number) => void;
}

function canonicalMagnetUri(parsed: { infoHash: string; displayNames: readonly string[]; trackers: readonly string[] }): string {
  // Rebuild magnet URI with only validated xt/dn/tr params so WebTorrent cannot
  // fetch untrusted xs/as metadata URLs, ws web seeds, or x.pe LAN peer hints.
  const parts = [`xt=urn:btih:${parsed.infoHash}`];
  if (parsed.displayNames[0]) parts.push(`dn=${encodeURIComponent(parsed.displayNames[0])}`);
  for (const tracker of parsed.trackers) parts.push(`tr=${encodeURIComponent(tracker)}`);
  return `magnet:?${parts.join("&")}`;
}

function errorOf(value: Error | string): Error {
  return value instanceof Error ? value : new Error(value);
}

/** WebTorrent 1.9.7 subtracts one full piece from `downloaded` when a file ends exactly on a piece boundary. */
function downloadedBytesOf(file: WebTorrent.TorrentFile): number {
  return (file as WebTorrent.TorrentFile & { readonly done: boolean }).done ? file.length : file.downloaded;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(?:\.[0-9]{1,3}){3}$/.test(host);
}

function expectedNativePaths(parsed: ParsedTorrent): string[] {
  return parsed.multiFile ? parsed.files.map((file) => `${parsed.name}/${file.path}`) : [parsed.name];
}

function assertNoSymlinkComponents(root: string, relativePath = ""): void {
  let cursor = resolve(root);
  if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
    throw new Error(`torrent: symlink path component rejected: ${cursor}`);
  }
  for (const segment of relativePath.split("/").filter(Boolean)) {
    cursor = join(cursor, segment);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`torrent: symlink path component rejected: ${cursor}`);
    }
  }
}

function assertTargetLayout(
  storageBase: string,
  parsed: ParsedTorrent,
  allowExisting: boolean,
): void {
  const root = resolve(storageBase);
  assertNoSymlinkComponents(root);
  for (const [index, relativePath] of expectedNativePaths(parsed).entries()) {
    const target = resolve(root, relativePath);
    if (target !== root && !target.startsWith(root + sep)) throw new Error("torrent: target escapes download root");
    assertNoSymlinkComponents(root, relativePath.split("/").slice(0, -1).join("/"));
    if (!existsSync(target)) continue;
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`torrent: unsafe existing target ${relativePath}`);
    if (!allowExisting) throw new Error(`torrent: target already exists ${relativePath}`);
    const expectedLength = parsed.files[index]?.lengthBytes ?? -1;
    if (stat.size > expectedLength) throw new Error(`torrent: existing target exceeds expected size ${relativePath}`);
  }
}

/**
 * Size and times of all files. Null when a file is missing, is not a regular file
 * or does not have its full size. A program can set the modify time back, but not
 * the change time. A hardlink import also sets the change time, so the next start
 * hashes one more time. The id is one hash and not a list, because the plugin
 * reads its saved document each second.
 */
function stampFiles(storageBase: string, parsed: ParsedTorrent): FileStamp | null {
  const hash = createHash("sha256");
  const modtimes: number[] = [];
  try {
    for (const [index, relativePath] of expectedNativePaths(parsed).entries()) {
      const stat = lstatSync(join(storageBase, relativePath));
      if (!stat.isFile() || stat.size !== parsed.files[index]?.lengthBytes) return null;
      hash.update(`${stat.size}:${Math.floor(stat.mtimeMs)}:${Math.floor(stat.ctimeMs)}\n`);
      modtimes.push(stat.mtime.getTime());
    }
  } catch {
    return null;
  }
  return { id: hash.digest("hex"), modtimes };
}

export class WebTorrentEngine implements TorrentEngine {
  /** Loaded and started by the first torrent, so an idle plugin has no DHT node, socket or WebTorrent modules. */
  #client: WebTorrent.Instance | null = null;
  #starting: Promise<WebTorrent.Instance> | null = null;
  readonly #clientOptions: WebTorrent.Options;
  #maxConns: number;
  /** Bytes per second for all peers together. -1 is no limit; WebTorrent reads 0 as a stop. */
  #downloadLimit: number;
  /** Upload bytes per second for all peers together. -1 is no limit; WebTorrent reads 0 as a stop. */
  #uploadLimit: number;
  #destroyed = false;
  #limits: TorrentInputLimits;
  readonly #trackerMode: TrackerMode;
  readonly #dhtEnabled: boolean;
  readonly #pexEnabled: boolean;
  readonly #metadataTimeoutMs: number;
  readonly #live = new Map<string, LiveTorrent>();
  #fatalError: Error | null = null;
  readonly #onReceived: WebTorrentEngineOptions["onReceived"];

  constructor(options: WebTorrentEngineOptions = {}) {
    this.#trackerMode = options.trackerMode ?? "disabled";
    this.#onReceived = options.onReceived;
    const allowPublic = this.#trackerMode === "public";
    this.#dhtEnabled = allowPublic && options.dht !== false;
    this.#pexEnabled = allowPublic && options.pex !== false;
    this.#metadataTimeoutMs = Math.min(120_000, Math.max(1_000, options.metadataTimeoutMs ?? 30_000));
    this.#limits = {
      maxMetadataBytes: options.maxMetadataBytes ?? DEFAULT_TORRENT_LIMITS.maxMetadataBytes,
      maxFiles: options.maxFiles ?? DEFAULT_TORRENT_LIMITS.maxFiles,
      maxPathBytes: options.maxPathBytes ?? DEFAULT_TORRENT_LIMITS.maxPathBytes,
      maxPathDepth: options.maxPathDepth ?? DEFAULT_TORRENT_LIMITS.maxPathDepth,
      maxPayloadBytes: options.maxPayloadBytes ?? DEFAULT_TORRENT_LIMITS.maxPayloadBytes,
      maxPieces: options.maxPieces ?? DEFAULT_TORRENT_LIMITS.maxPieces,
    };
    const dhtOption = this.#dhtEnabled
      ? (options.dhtBootstrap !== undefined ? { bootstrap: options.dhtBootstrap } : true)
      : false;
    this.#maxConns = WebTorrentEngine.#connectionLimit(options.maxConnections);
    this.#downloadLimit = options.downloadLimitBytesPerSecond || -1;
    this.#uploadLimit = options.uploadLimitBytesPerSecond || -1;
    this.#clientOptions = {
      tracker: this.#trackerMode === "disabled" ? false : {},
      dht: dhtOption,
      lsd: false,
      webSeeds: allowPublic,
      utp: false,
      // WebTorrent 1.9.7 controls PEX per-torrent via the `private` option
      // (passed in #fetchMagnetMetadata and #waitForReady) and does not run
      // UPnP/NAT-PMP port mapping.
      uploadLimit: this.#uploadLimit,
    } as WebTorrent.Options;
  }

  /** Start the WebTorrent client on first use. */
  #start(): Promise<WebTorrent.Instance> {
    this.#starting ??= Promise.all([import("webtorrent"), import("@tantalar/plugin-sdk/public-agent")]).then(([{ default: Client }, { PublicAgent }]) => {
      if (this.#destroyed) throw new Error("torrent: engine is destroyed");
      installTrackerSafety();
      const agent = this.#trackerMode === "public" ? new PublicAgent() : undefined;
      const tracker = agent ? { tracker: { proxyOpts: { httpAgent: agent, httpsAgent: agent } } } : {};
      const client = new Client({
        ...this.#clientOptions,
        ...tracker,
        maxConns: this.#maxConns,
        downloadLimit: this.#downloadLimit,
        uploadLimit: this.#uploadLimit,
      });
      if (agent) attachWebSeedAgent(client, agent);
      client.on("error", (error) => {
        this.#fatalError = errorOf(error);
      });
      if (this.#trackerMode === "public") {
        // WebTorrent asks this only before it contacts a peer. A peer that contacts Tantalar stays allowed.
        (client as WebTorrent.Instance & { blocked: { contains(host: string): boolean } }).blocked = { contains: (host) => !isPublicAddress(host) };
      }
      this.#client = client;
      return client;
    }).catch((error: unknown) => {
      this.#starting = null; // The next torrent can try again.
      throw error;
    });
    return this.#starting;
  }

  static #connectionLimit(value: number | undefined): number {
    return Math.min(200, Math.max(1, value ?? 40));
  }

  /**
   * Apply changed download settings to live torrents. WebTorrent reads the
   * per-torrent connection cap on every peer drain, so no torrent restarts.
   */
  updateLimits(options: {
    readonly maxConnections?: number;
    readonly maxPayloadBytes?: number;
    readonly downloadLimitBytesPerSecond?: number;
    readonly uploadLimitBytesPerSecond?: number;
  }): void {
    if (options.maxConnections !== undefined) {
      this.#maxConns = WebTorrentEngine.#connectionLimit(options.maxConnections);
      if (this.#client) (this.#client as WebTorrent.Instance & { maxConns: number }).maxConns = this.#maxConns;
    }
    if (options.maxPayloadBytes !== undefined) {
      this.#limits = { ...this.#limits, maxPayloadBytes: options.maxPayloadBytes };
    }
    if (options.downloadLimitBytesPerSecond !== undefined) {
      this.#downloadLimit = options.downloadLimitBytesPerSecond || -1;
      this.#client?.throttleDownload(this.#downloadLimit);
    }
    if (options.uploadLimitBytesPerSecond !== undefined) {
      this.#uploadLimit = options.uploadLimitBytesPerSecond || -1;
      this.#client?.throttleUpload(this.#uploadLimit);
    }
  }

  get uploadLimitBytesPerSecond(): number {
    return this.#uploadLimit > 0 ? this.#uploadLimit : 0;
  }

  get connectionLimit(): number {
    return this.#maxConns;
  }

  get trackerMode(): TrackerMode {
    return this.#trackerMode;
  }

  get dhtEnabled(): boolean {
    return this.#dhtEnabled;
  }

  get pexEnabled(): boolean {
    return this.#pexEnabled;
  }

  isTorrentPrivate(infoHash: string): boolean | undefined {
    const live = this.#live.get(infoHash.toLowerCase());
    return live ? Boolean(live.native.private) : undefined;
  }

  getMetainfo(infoHash: string): Uint8Array | undefined {
    const live = this.#live.get(infoHash.toLowerCase());
    return live?.native.torrentFile ? Buffer.from(live.native.torrentFile) : undefined;
  }

  async add(input: {
    source: string;
    sourceKind: "file" | "magnet";
    downloadPath: string;
    fileSelection?: string[];
    allowExisting?: boolean;
    verifiedStamp?: string;
  }): Promise<EngineTorrent> {
    if (this.#fatalError) throw this.#fatalError;
    const deadline = Date.now() + this.#metadataTimeoutMs;
    if (input.sourceKind === "magnet") {
      const magnet = parseMagnet(input.source);
      const existing = this.#live.get(magnet.infoHash);
      if (existing) return this.#sync(existing);
      if (this.#trackerMode === "disabled") {
        throw new Error("torrent: magnet metadata requires internet downloads or loopback tracker mode");
      }
      this.#assertTrackerPolicy(magnet.trackers);
      const safeMagnet = canonicalMagnetUri(magnet);
      const metadata = await this.#fetchMagnetMetadata(safeMagnet, magnet.infoHash, Math.max(1, deadline - Date.now()));
      const parsed = parseTorrentFile(metadata, this.#limits);
      if (parsed.infoHash !== magnet.infoHash) throw new Error("torrent: magnet metadata hash mismatch");
      return this.#addValidated(metadata, parsed, input, safeMagnet, Math.max(1, deadline - Date.now()));
    }

    const stat = lstatSync(input.source);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("torrent: metainfo must be a regular file");
    if (stat.size > this.#limits.maxMetadataBytes) throw new Error("torrent: metadata exceeds limit");
    const metadata = readFileSync(input.source);
    const parsed = parseTorrentFile(metadata, this.#limits);
    const existing = this.#live.get(parsed.infoHash);
    if (existing) return this.#sync(existing);
    // Recovery of existing local payloads hashes on disk in the background and
    // must not be aborted by the short add-RPC metadata timeout.
    const readinessTimeout = input.allowExisting === true ? null : Math.max(1, deadline - Date.now());
    return this.#addValidated(metadata, parsed, input, undefined, readinessTimeout);
  }

  get(infoHash: string): EngineTorrent | undefined {
    const live = this.#live.get(infoHash.toLowerCase());
    return live ? this.#sync(live) : undefined;
  }

  list(): EngineTorrent[] {
    return [...this.#live.values()].map((live) => this.#sync(live));
  }

  pause(infoHash: string): void {
    const live = this.#require(infoHash);
    live.native.pause();
    for (const [index, file] of live.native.files.entries()) {
      if (live.view.files[index]?.selected) file.deselect();
    }
    // WebTorrent's pause() only stops new connections. Drop existing peer
    // wires so already-pipelined requests cannot continue indefinitely.
    for (const wire of [...live.native.wires]) wire.destroy();
    live.view.paused = true;
  }

  resume(infoHash: string): void {
    const live = this.#require(infoHash);
    if (live.view.error) return this.#reopen(live);
    for (const [index, file] of live.native.files.entries()) {
      if (live.view.files[index]?.selected) file.select();
    }
    live.native.resume();
    if (this.#trackerMode === "public" && !live.native.done && Array.isArray(live.native.urlList)) {
      for (const url of live.native.urlList) {
        if (!live.native._peers?.[url]) live.native.addWebSeed?.(url);
      }
    }
    live.native.discovery?.tracker?.update();
    live.view.paused = false;
  }

  selectFiles(infoHash: string, paths: readonly string[]): void {
    const live = this.#require(infoHash);
    const wanted = new Set(paths);
    for (const [index, file] of live.native.files.entries()) {
      const view = live.view.files[index];
      if (!view) continue;
      view.selected = wanted.has(view.path);
      if (view.selected) file.select();
      else file.deselect();
    }
  }

  async remove(infoHash: string, opts: { keepFiles?: boolean } = {}): Promise<void> {
    const live = this.#require(infoHash);
    // After an error the client no longer has the torrent, so its files are deleted here.
    if (!(live.native as NativeTorrent & { destroyed: boolean }).destroyed) {
      await this.#removeNative(live.view.infoHash, opts.keepFiles === false);
    } else if (opts.keepFiles === false) {
      await this.#deleteFiles(live);
    }
    this.#live.delete(live.view.infoHash);
  }

  async verify(infoHash: string): Promise<{
    verifiedPieces: number;
    totalPieces: number;
    corruptedFiles: string[];
  }> {
    const live = this.#require(infoHash);
    const coverage = pieceCoverage(live.view);
    const corrupted = new Set<string>();
    const { pieceLength } = live.parsed;
    let hash = createHash("sha1");
    let hashedBytes = 0;
    let pieceIndex = 0;
    let verifiedPieces = 0;

    const endPiece = (): void => {
      if (live.parsed.pieceHashes[pieceIndex] === hash.digest("hex")) verifiedPieces += 1;
      else for (const fileIndex of coverage[pieceIndex] ?? []) corrupted.add(live.view.files[fileIndex]!.path);
      pieceIndex += 1;
      hash = createHash("sha1");
      hashedBytes = 0;
    };

    try {
      for (const file of live.view.files) {
        const stream = createReadStream(join(live.view.downloadPath, file.path));
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          for (let offset = 0; offset < chunk.length;) {
            const part = chunk.subarray(offset, offset + pieceLength - hashedBytes);
            hash.update(part);
            offset += part.length;
            hashedBytes += part.length;
            if (hashedBytes === pieceLength) endPiece();
          }
        }
      }
      if (hashedBytes > 0) endPiece();
    } catch {
      for (const file of live.view.files) corrupted.add(file.path);
      verifiedPieces = 0;
    }

    if (pieceIndex !== live.parsed.piecesTotal) {
      for (const file of live.view.files) corrupted.add(file.path);
      verifiedPieces = 0;
    }
    // The next start must hash these files, also when their size and times are the same.
    if (corrupted.size > 0) {
      live.faulty = true;
      delete live.view.verifiedStamp;
    }
    return {
      verifiedPieces,
      totalPieces: live.parsed.piecesTotal,
      corruptedFiles: [...corrupted].sort(),
    };
  }

  async destroy(): Promise<void> {
    this.#destroyed = true;
    const client = this.#client as (WebTorrent.Instance & { destroyed?: boolean }) | null;
    if (!client || client.destroyed) return;
    await new Promise<void>((resolvePromise) => {
      client.destroy(() => resolvePromise());
    });
    this.#live.clear();
  }

  async #addValidated(
    metadata: Buffer,
    parsed: ParsedTorrent,
    input: {
      downloadPath: string;
      fileSelection?: string[];
      allowExisting?: boolean;
      verifiedStamp?: string;
    },
    originalMagnet?: string,
    timeoutMs: number | null = this.#metadataTimeoutMs,
  ): Promise<EngineTorrent> {
    this.#assertTrackerPolicy(parsed.announceUrls);
    const client = await this.#start();
    const storageBase = dirname(resolve(input.downloadPath));
    assertTargetLayout(storageBase, parsed, input.allowExisting === true);
    // Taken before the hash check: a file that changes during the check then has another stamp.
    const found = input.allowExisting === true ? stampFiles(storageBase, parsed) : null;
    const allSelected = !input.fileSelection || new Set(input.fileSelection).size === parsed.files.length;
    const unchanged = found !== null && allSelected && input.verifiedStamp === found.id;
    const native = await this.#waitForReady(
      client,
      metadata,
      storageBase,
      parsed.isPrivate,
      timeoutMs,
      unchanged ? found.modtimes : undefined,
    );
    if (native.infoHash.toLowerCase() !== parsed.infoHash) throw new Error("torrent: engine metadata identity mismatch");

    const expected = expectedNativePaths(parsed);
    const actual = native.files.map((file) => file.path);
    if (expected.length !== actual.length || expected.some((path, index) => path !== actual[index])) {
      await this.#removeNative(native.infoHash, true);
      throw new Error("torrent: engine produced an unexpected file layout");
    }

    const wanted = input.fileSelection ? new Set(input.fileSelection) : null;
    const files: EngineFile[] = native.files.map((file) => ({
      path: file.path,
      lengthBytes: file.length,
      selected: wanted ? wanted.has(file.path) : true,
      downloadedBytes: downloadedBytesOf(file),
    }));
    const unknownSelections = wanted ? [...wanted].filter((path) => !files.some((file) => file.path === path)) : [];
    if (unknownSelections.length > 0) {
      await this.#removeNative(native.infoHash, true);
      throw new Error(`torrent: unknown selected file ${unknownSelections[0]}`);
    }

    const view: EngineTorrent = {
      infoHash: native.infoHash.toLowerCase(),
      name: parsed.name,
      sizeBytes: parsed.files.reduce((total, file) => total + file.lengthBytes, 0),
      pieceLength: parsed.pieceLength,
      piecesTotal: parsed.piecesTotal,
      announceUrls: parsed.announceUrls,
      magnetUri: originalMagnet ?? native.magnetURI,
      files,
      downloadPath: storageBase,
      paused: false,
      receivedBytes: native.downloaded,
      done: native.done,
      piecesVerified: 0,
      seedingSeconds: 0,
      uploadedBytes: native.uploaded,
    };
    const live: LiveTorrent = {
      native,
      metadata,
      parsed,
      view,
      storageBase,
      completedAt: native.done ? Date.now() : null,
      stamped: false,
    };
    this.#listen(live, native);
    if (native.pieces.every((piece) => piece === null)) {
      if (unchanged) {
        live.stamped = true;
        view.verifiedStamp = found.id;
      } else {
        void this.#keepStamp(live, found);
      }
    }
    this.#live.set(view.infoHash, live);
    this.selectFiles(view.infoHash, wanted ? [...wanted] : files.map((file) => file.path));
    return this.#sync(live);
  }

  #listen(live: LiveTorrent, native: NativeTorrent): void {
    native.on("done", () => {
      live.completedAt ??= Date.now();
      this.#sync(live);
    });
    native.on("warning", () => undefined);
    native.on("download", (bytes: number) => this.#onReceived?.(bytes));
    native.on("error", (error) => {
      live.view.error = errorOf(error).message;
      live.view.paused = true;
    });
  }

  /**
   * Open a torrent again after WebTorrent destroyed it on an error. The files on
   * disk are hashed again in the background, as in a recovery after a restart.
   */
  #reopen(live: LiveTorrent): void {
    const { view } = live;
    try {
      assertTargetLayout(live.storageBase, live.parsed, true);
      live.native = this.#open(this.#client!, live.metadata, live.storageBase, live.parsed.isPrivate);
    } catch (error) {
      view.error = errorOf(error as Error).message;
      return;
    }
    delete view.error;
    view.paused = false;
    live.completedAt = null;
    // The hash check decides again. A stop before the repair must not leave the old stamp.
    live.stamped = false;
    delete view.verifiedStamp;
    this.#listen(live, live.native);
    // A pause can arrive while the files are hashed. Then nothing is selected here.
    live.native.once("ready", () => {
      if (!view.paused) this.resume(view.infoHash);
    });
  }

  /** Delete the files of a torrent that the client dropped. Folders and files of other torrents stay. */
  async #deleteFiles(live: LiveTorrent): Promise<void> {
    const pathsOf = (torrent: LiveTorrent) => torrent.view.files.map((file) => resolve(torrent.storageBase, file.path));
    const used = new Set([...this.#live.values()].filter((other) => other !== live).flatMap(pathsOf));
    for (const file of live.view.files) {
      assertNoSymlinkComponents(live.storageBase, file.path.split("/").slice(0, -1).join("/"));
    }
    for (const path of pathsOf(live)) {
      if (!used.has(path)) await rm(path, { force: true });
    }
  }

  async #fetchMagnetMetadata(magnetUri: string, expectedInfoHash: string, timeoutMs = this.#metadataTimeoutMs): Promise<Buffer> {
    const forcePrivate = !(this.#dhtEnabled || this.#pexEnabled);
    const client = await this.#start();
    const { default: MemoryChunkStore } = await import("memory-chunk-store");
    const torrent = client.add(magnetUri, {
      store: MemoryChunkStore as unknown as WebTorrent.TorrentOptions["store"],
      private: forcePrivate,
      skipVerify: true,
      storeCacheSlots: 0,
    }) as NativeTorrent;
    this.#dropPrivateTrackers(torrent);
    torrent.on("warning", () => undefined);
    let timer: NodeJS.Timeout | null = null;
    try {
      const metadata = await new Promise<Buffer>((resolvePromise, reject) => {
        timer = setTimeout(() => reject(new Error("torrent: magnet metadata timed out")), timeoutMs);
        torrent.once("metadata", () => resolvePromise(Buffer.from(torrent.torrentFile)));
        torrent.on("error", (error) => reject(errorOf(error)));
      });
      if (metadata.length > this.#limits.maxMetadataBytes) throw new Error("torrent: metadata exceeds limit");
      return metadata;
    } finally {
      if (timer) clearTimeout(timer);
      const nativeClient = client as unknown as { get(id: string): NativeTorrent | undefined };
      if (nativeClient.get(expectedInfoHash)) await this.#removeNative(expectedInfoHash, true);
    }
  }

  #open(client: WebTorrent.Instance, metadata: Buffer, storageBase: string, isPrivate: boolean, fileModtimes?: number[]): NativeTorrent {
    // BEP 27: private torrents ALWAYS force private=true (DHT and PEX off).
    // Public torrents use DHT/PEX only when public discovery is enabled.
    const forcePrivate = isPrivate || !(this.#dhtEnabled || this.#pexEnabled);
    const torrent = client.add(metadata, {
      path: storageBase,
      private: forcePrivate,
      skipVerify: false,
      // WebTorrent hashes all files when one time differs.
      fileModtimes,
      storeCacheSlots: 0,
      // WebTorrent 1.x supports BEP53's `so` option. Starting with no
      // selected files keeps network writes stopped until all Tantalar
      // path, collision and quota checks have passed.
      so: [],
    } as WebTorrent.TorrentOptions) as NativeTorrent;
    this.#dropPrivateTrackers(torrent);
    return torrent;
  }

  /** A UDP tracker does not use the agent. Its packets have a fixed form, so only an address in numbers is checked. */
  #dropPrivateTrackers(torrent: NativeTorrent): void {
    if (this.#trackerMode !== "public") return;
    // WebTorrent has read the trackers, and contacts them after this event.
    torrent.once("infoHash", () => {
      const native = torrent as NativeTorrent & { announce: string[] };
      native.announce = native.announce.filter((tracker) => {
        // Only an http address turns forms such as 0x7f000001 into the usual numbers.
        const address = tracker.replace(/^udp:/i, "http:");
        return URL.canParse(address) && !isPrivateLiteral(new URL(address).hostname);
      });
    });
  }

  #waitForReady(
    client: WebTorrent.Instance,
    metadata: Buffer,
    storageBase: string,
    isPrivate: boolean,
    timeoutMs: number | null = this.#metadataTimeoutMs,
    fileModtimes?: number[],
  ): Promise<NativeTorrent> {
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = timeoutMs !== null
        ? setTimeout(
            () => {
              settle(() => {
                void this.#removeNative(torrent.infoHash, false).catch(() => undefined);
                reject(new Error("torrent: engine readiness timed out"));
              });
            },
            timeoutMs,
          )
        : null;
      const torrent = this.#open(client, metadata, storageBase, isPrivate, fileModtimes);
      torrent.on("warning", () => undefined);
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        fn();
      };
      torrent.once("ready", () => settle(() => resolvePromise(torrent)));
      torrent.once("error", (error) => settle(() => reject(errorOf(error))));
    });
  }

  #assertTrackerPolicy(urls: readonly string[]): void {
    if (this.#trackerMode === "disabled" || this.#trackerMode === "public") return;
    if (urls.length === 0) throw new Error("torrent: loopback tracker mode requires an announce URL");
    for (const value of urls) {
      const url = new URL(value);
      if (!isLoopbackHost(url.hostname)) throw new Error("torrent: public tracker blocked by loopback-only policy");
    }
  }

  #require(infoHash: string): LiveTorrent {
    const live = this.#live.get(infoHash.toLowerCase());
    if (!live) throw new Error(`unknown torrent ${infoHash}`);
    return live;
  }

  #sync(live: LiveTorrent): EngineTorrent {
    const { native, view } = live;
    view.paused = native.paused || view.paused;
    view.receivedBytes = native.downloaded;
    view.done = native.done;
    view.piecesVerified = native.pieces.reduce((count, piece) => count + (piece === null ? 1 : 0), 0);
    view.uploadedBytes = native.uploaded;
    // `done` is also true when only the selected files are complete.
    if (!live.stamped && view.piecesVerified === view.piecesTotal) {
      void this.#keepStamp(live, stampFiles(live.storageBase, live.parsed));
    }
    if (native.done) live.completedAt ??= Date.now();
    view.seedingSeconds = live.completedAt ? Math.max(0, Math.floor((Date.now() - live.completedAt) / 1000)) : 0;
    for (const [index, file] of native.files.entries()) {
      const target = view.files[index];
      if (target) target.downloadedBytes = downloadedBytesOf(file);
    }
    return view;
  }

  /**
   * Publish the stamp only after the data is on disk. After a power loss a file
   * can have its last size and time, but not all of its data.
   */
  async #keepStamp(live: LiveTorrent, stamp: FileStamp | null): Promise<void> {
    live.stamped = true;
    if (!stamp) return;
    try {
      for (const file of live.view.files) {
        const handle = await open(join(live.storageBase, file.path), "r");
        await handle.sync().finally(() => handle.close());
      }
      if (!live.faulty) live.view.verifiedStamp = stamp.id;
    } catch {
      // Without a stamp the next start hashes the files.
    }
  }

  #removeNative(infoHash: string, destroyStore: boolean): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      try {
        this.#client!.remove(infoHash, { destroyStore }, (error) => {
          if (error) reject(errorOf(error));
          else resolvePromise();
        });
      } catch (error) {
        reject(error as Error);
      }
    });
  }
}
