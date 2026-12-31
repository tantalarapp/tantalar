/**
 * Legal loopback-only proof for the embedded WebTorrent transport.
 * No public tracker, DHT, external daemon, or copyrighted fixture is used.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import fs, { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import plugin, { currentEngine } from "../plugins/torrent-native/src/plugin.js";
import { WebTorrentEngine } from "../plugins/torrent-native/src/webtorrent-engine.js";
import {
  DEFAULT_TORRENT_LIMITS,
  parseMagnet,
  parseTorrentFile,
  type EngineTorrent,
} from "../plugins/torrent-native/src/engine.js";
import { makeSyntheticTorrent, type SyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";
import { migrate, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";

type RuntimeTorrent = {
  readonly infoHash: string;
  readonly magnetURI: string;
  readonly done: boolean;
  once(event: string, listener: (...args: unknown[]) => void): void;
};

type RuntimeClient = {
  add(source: Buffer, options: Record<string, unknown>): RuntimeTorrent;
  destroy(callback: () => void): void;
};

type RuntimeClientConstructor = new (options: Record<string, unknown>) => RuntimeClient;

type TrackerServer = {
  readonly http: { address(): { port: number } | string | null };
  listen(port: number, hostname: string, callback: () => void): void;
  close(callback: (error?: Error | null) => void): void;
  on(event: string, listener: (error: Error) => void): void;
};

type TrackerConstructor = new (options: Record<string, unknown>) => TrackerServer;

const requireFromPlugin = createRequire(resolve("plugins/torrent-native/package.json"));

async function runtimeConstructors(): Promise<{
  WebTorrent: RuntimeClientConstructor;
  Tracker: TrackerConstructor;
}> {
  const webTorrentPath = pathToFileURL(requireFromPlugin.resolve("webtorrent")).href;
  const trackerPath = pathToFileURL(resolve("plugins/torrent-native/node_modules/bittorrent-tracker/server.js")).href;
  const [webTorrentModule, trackerModule] = await Promise.all([
    import(webTorrentPath),
    import(trackerPath),
  ]);
  return {
    WebTorrent: webTorrentModule.default as RuntimeClientConstructor,
    Tracker: trackerModule.default as TrackerConstructor,
  };
}

function waitForTorrentEvent(torrent: RuntimeTorrent, event: string, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs);
    torrent.once(event, () => {
      clearTimeout(timer);
      resolvePromise();
    });
    torrent.once("error", (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
}

function materializeSeed(root: string, fixture: SyntheticTorrent): void {
  for (const [relativePath, payload] of Object.entries(fixture.payloads)) {
    const target = join(root, fixture.name, relativePath);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, payload);
  }
}

describe("torrent-native real WebTorrent loopback tracer", () => {
  let directory: string;
  let tracker: TrackerServer;
  let trackerUrl: string;
  let seedClient: RuntimeClient;
  let seedTorrent: RuntimeTorrent;
  let fixture: SyntheticTorrent;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "tantalar-webtorrent-"));
    const { WebTorrent, Tracker } = await runtimeConstructors();
    tracker = new Tracker({ http: true, udp: false, ws: false, stats: false });
    tracker.on("error", (error) => { throw error; });
    tracker.on("warning", () => undefined);
    await new Promise<void>((resolvePromise) => tracker.listen(0, "127.0.0.1", resolvePromise));
    const address = tracker.http.address();
    if (!address || typeof address === "string") throw new Error("tracker did not expose a TCP port");
    trackerUrl = `http://127.0.0.1:${address.port}/announce`;

    fixture = makeSyntheticTorrent(join(directory, "metainfo"), "LegalLoopback", {
      fileCount: 2,
      fileBytes: 128 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: [trackerUrl],
    });
    const seedRoot = join(directory, "seed");
    materializeSeed(seedRoot, fixture);
    seedClient = new WebTorrent({
      dht: false,
      tracker: {},
      lsd: false,
      utPex: false,
      utp: false,
      webSeeds: false,
      natUpnp: false,
      natPmp: false,
    });
    seedTorrent = seedClient.add(readFileSync(fixture.torrentPath), {
      path: seedRoot,
      private: true,
      skipVerify: false,
    });
    await waitForTorrentEvent(seedTorrent, "ready");
    expect(seedTorrent.done).toBe(true);
  }, 20_000);

  afterAll(async () => {
    if (seedClient) await new Promise<void>((resolvePromise) => seedClient.destroy(resolvePromise));
    if (tracker) {
      await new Promise<void>((resolvePromise, reject) => {
        tracker.close((error) => error ? reject(error) : resolvePromise());
      });
    }
  });

  it("downloads and verifies a .torrent through the real loopback tracker", async () => {
    const root = join(directory, "download-file");
    mkdirSync(root, { recursive: true });
    let metered = 0;
    const engine = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
      downloadLimitBytesPerSecond: 64 * 1024,
      onReceived: (bytes) => { metered += bytes; },
    });
    try {
      const added = await engine.add({
        source: fixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, fixture.name),
      });
      await waitUntil(() => engine.get(added.infoHash)!.receivedBytes >= fixture.pieceLength);
      engine.pause(added.infoHash);
      expect(engine.get(added.infoHash)?.paused).toBe(true);
      // Already-requested pieces may finish after deselection. Once those
      // bounded requests drain, no new piece may start while paused.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
      const settledBytes = engine.get(added.infoHash)!.receivedBytes;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      expect(engine.get(added.infoHash)!.receivedBytes).toBe(settledBytes);
      engine.resume(added.infoHash);
      expect(engine.get(added.infoHash)?.paused).toBe(false);
      await waitUntil(() => engine.get(added.infoHash)?.done === true);
      const completed = engine.get(added.infoHash)!;
      // Usage meters all bytes that peers sent, at least the whole payload.
      expect(metered).toBeGreaterThanOrEqual(completed.sizeBytes);
      for (const file of completed.files) {
        const relative = file.path.slice(`${fixture.name}/`.length);
        expect(readFileSync(join(completed.downloadPath, file.path))).toEqual(Buffer.from(fixture.payloads[relative]!));
      }
      expect(await engine.verify(added.infoHash)).toEqual({
        verifiedPieces: fixture.piecesTotal,
        totalPieces: fixture.piecesTotal,
        corruptedFiles: [],
      });
      await engine.remove(added.infoHash, { keepFiles: true });
      expect(engine.get(added.infoHash)).toBeUndefined();
      expect(existsSync(join(completed.downloadPath, completed.files[0]!.path))).toBe(true);
    } finally {
      await engine.destroy();
    }
  }, 20_000);

  it("changes the speed limit of a running download, and 0 is no limit, not a stop", async () => {
    const root = join(directory, "download-limit");
    mkdirSync(root, { recursive: true });
    let received = 0;
    const engine = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
      downloadLimitBytesPerSecond: 0,
      onReceived: (bytes) => { received += bytes; },
    });
    try {
      engine.updateLimits({ downloadLimitBytesPerSecond: 32 * 1024 });
      const added = await engine.add({ source: fixture.torrentPath, sourceKind: "file", downloadPath: join(root, fixture.name) });
      await waitUntil(() => received > 0);
      const before = received;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
      // 256 KB would take 8 s. One second of data may arrive ahead.
      expect(received - before).toBeLessThan(32 * 1024 * 3.5);
      expect(engine.get(added.infoHash)?.done).toBe(false);
      engine.updateLimits({ downloadLimitBytesPerSecond: 0 });
      await waitUntil(() => engine.get(added.infoHash)?.done === true, 3_000);
    } finally {
      await engine.destroy();
    }
  }, 20_000);

  it("throttles upload speed of a finished seeding torrent, and 0 removes the upload cap", async () => {
    const uploadFixture = makeSyntheticTorrent(join(directory, "metainfo"), "UploadLimitSeed", {
      fileCount: 2,
      fileBytes: 128 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: [trackerUrl],
    });
    const seederRoot = join(directory, "upload-seeder");
    const leecherRoot = join(directory, "upload-leecher");
    mkdirSync(leecherRoot, { recursive: true });
    materializeSeed(seederRoot, uploadFixture);

    const seeder = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
      uploadLimitBytesPerSecond: 32 * 1024,
    });
    const leecher = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
    });
    try {
      const seeded = await seeder.add({
        source: uploadFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(seederRoot, uploadFixture.name),
        allowExisting: true,
      });
      expect(seeded.done).toBe(true);
      expect(seeder.uploadLimitBytesPerSecond).toBe(32 * 1024);

      const added = await leecher.add({
        source: uploadFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(leecherRoot, uploadFixture.name),
      });
      await waitUntil(() => (seeder.get(seeded.infoHash)?.uploadedBytes ?? 0) > 0, 5_000);
      const before = seeder.get(seeded.infoHash)!.uploadedBytes;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_500));
      const sent = seeder.get(seeded.infoHash)!.uploadedBytes - before;
      // 256 KiB at 32 KiB/s takes ~8 s; allow burst headroom but prove it stays throttled.
      expect(sent).toBeLessThan(32 * 1024 * 3.5);
      expect(leecher.get(added.infoHash)?.done).toBe(false);

      seeder.updateLimits({ uploadLimitBytesPerSecond: 0 });
      expect(seeder.uploadLimitBytesPerSecond).toBe(0);
      await waitUntil(() => leecher.get(added.infoHash)?.done === true, 5_000);
    } finally {
      await leecher.destroy();
      await seeder.destroy();
    }
  }, 25_000);

  it("obtains magnet metadata and payload over the same loopback-only swarm", async () => {
    expect(seedTorrent.magnetURI).toContain(encodeURIComponent(trackerUrl));
    const root = join(directory, "download-magnet");
    mkdirSync(root, { recursive: true });
    const engine = new WebTorrentEngine({ trackerMode: "loopback", metadataTimeoutMs: 10_000 });
    try {
      const added = await engine.add({
        source: seedTorrent.magnetURI,
        sourceKind: "magnet",
        downloadPath: join(root, fixture.name),
      });
      await waitUntil(() => engine.get(added.infoHash)?.done === true);
      const completed = engine.get(added.infoHash)!;
      expect(completed.infoHash).toBe(fixture.infoHash);
      expect((await engine.verify(completed.infoHash)).corruptedFiles).toEqual([]);
    } finally {
      await engine.destroy();
    }
  }, 20_000);

  it("recovers verified partial pieces without returning progress to zero", async () => {
    const root = join(directory, "download-resume");
    mkdirSync(root, { recursive: true });
    const first = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
      downloadLimitBytesPerSecond: 16 * 1024,
    });
    const added = await first.add({
      source: fixture.torrentPath,
      sourceKind: "file",
      downloadPath: join(root, fixture.name),
    });
    await waitUntil(() => {
      const current = first.get(added.infoHash);
      return Boolean(current && current.receivedBytes >= fixture.pieceLength && !current.done);
    });
    const beforeRestart = first.get(added.infoHash)!.receivedBytes;
    await first.destroy();

    const recovered = new WebTorrentEngine({ trackerMode: "loopback", metadataTimeoutMs: 1_000 });
    try {
      const restored = await recovered.add({
        source: fixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, fixture.name),
        allowExisting: true,
      });
      expect(restored.infoHash).toBe(added.infoHash);
      expect(restored.receivedBytes).toBeGreaterThanOrEqual(fixture.pieceLength);
      expect(restored.receivedBytes).toBeLessThanOrEqual(beforeRestart + fixture.pieceLength);
      await waitUntil(() => recovered.get(restored.infoHash)?.done === true);
    } finally {
      await recovered.destroy();
    }
  }, 25_000);

  it("restarts a finished download without a hash check and still sends correct data to a peer", async () => {
    const download = async (root: string, torrent: SyntheticTorrent, seconds = 15) => {
      mkdirSync(root, { recursive: true });
      const engine = new WebTorrentEngine({ trackerMode: "loopback", metadataTimeoutMs: 10_000 });
      const { infoHash } = await engine.add({
        source: torrent.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, torrent.name),
      });
      await waitUntil(() => engine.get(infoHash)?.verifiedStamp !== undefined, seconds * 1_000);
      return engine;
    };
    const root = join(directory, "download-restart");
    const first = await download(root, fixture);
    const { verifiedStamp } = first.get(fixture.infoHash)!;
    await first.destroy();
    // Only the restarted engine has this torrent, so the peer cannot get data from the other seed.
    const alone = makeSyntheticTorrent(join(directory, "metainfo"), "OnlyRestarted", {
      fileCount: 3,
      fileBytes: 40 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: [trackerUrl],
    });
    materializeSeed(root, alone);
    const hashed = new WebTorrentEngine({ trackerMode: "loopback" });
    const source = { source: alone.torrentPath, sourceKind: "file" as const, downloadPath: join(root, alone.name), allowExisting: true };
    await hashed.add(source);
    await waitUntil(() => hashed.get(alone.infoHash)?.verifiedStamp !== undefined);
    const aloneStamp = hashed.get(alone.infoHash)!.verifiedStamp;
    await hashed.destroy();

    const read = vi.spyOn(fs, "read");
    const restarted = new WebTorrentEngine({ trackerMode: "loopback" });
    let peer: WebTorrentEngine | undefined;
    try {
      const own = await restarted.add({
        source: fixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, fixture.name),
        allowExisting: true,
        verifiedStamp,
      });
      expect(own).toMatchObject({ done: true, piecesVerified: fixture.piecesTotal });
      const seeding = await restarted.add({ ...source, verifiedStamp: aloneStamp });
      expect(seeding).toMatchObject({ done: true, piecesVerified: alone.piecesTotal });
      expect(read).not.toHaveBeenCalled();

      peer = await download(join(directory, "download-from-restarted"), alone);
      for (const [path, payload] of Object.entries(alone.payloads)) {
        expect(readFileSync(join(directory, "download-from-restarted", alone.name, path))).toEqual(Buffer.from(payload));
      }
      expect(restarted.get(alone.infoHash)!.uploadedBytes).toBeGreaterThanOrEqual(3 * 40 * 1024);
    } finally {
      read.mockRestore();
      await peer?.destroy();
      await restarted.destroy();
    }
  }, 40_000);

  it("does not abort local-file recovery verification with the short RPC metadata timeout", async () => {
    const root = join(directory, "download-large-verify");
    mkdirSync(root, { recursive: true });
    // Materialize a complete local payload so WebTorrent must hash every piece before ready.
    const bigFixture = makeSyntheticTorrent(join(directory, "big-verify"), "LargeVerify", {
      fileCount: 2,
      fileBytes: 8 * 1024 * 1024,
      pieceLength: 32 * 1024,
      announceUrls: [trackerUrl],
    });
    materializeSeed(root, bigFixture);

    // Even with a 1 s metadataTimeoutMs, allowExisting file recovery runs without the RPC timeout.
    const recovered = new WebTorrentEngine({ trackerMode: "loopback", metadataTimeoutMs: 1_000 });
    try {
      const restored = await recovered.add({
        source: bigFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, bigFixture.name),
        allowExisting: true,
      });
      expect(restored.done).toBe(true);
      expect(restored.piecesVerified).toBe(bigFixture.piecesTotal);
    } finally {
      await recovered.destroy();
    }
  }, 25_000);

  it("rejects hostile paths, oversized metadata, collisions, and public trackers", async () => {
    const safe = makeSyntheticTorrent(join(directory, "strict"), "Safe", {
      fileCount: 1,
      fileBytes: 32 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: [trackerUrl],
    });
    const malicious = Buffer.from(readFileSync(safe.torrentPath));
    const pathOffset = malicious.indexOf(Buffer.from("Safe.txt"));
    expect(pathOffset).toBeGreaterThanOrEqual(0);
    Buffer.from("../x.txt").copy(malicious, pathOffset);
    expect(() => parseTorrentFile(malicious)).toThrow(/unsafe path/);
    expect(() => parseTorrentFile(Buffer.alloc(DEFAULT_TORRENT_LIMITS.maxMetadataBytes + 1))).toThrow(/metadata exceeds/);

    const publicFixture = makeSyntheticTorrent(join(directory, "strict-public"), "PublicBlocked", {
      fileCount: 1,
      fileBytes: 32 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: ["https://tracker.example.invalid/announce"],
    });
    const root = join(directory, "strict-download");
    mkdirSync(join(root, publicFixture.name), { recursive: true });
    writeFileSync(join(root, publicFixture.name, `${publicFixture.name}.txt`), "collision");
    const engine = new WebTorrentEngine({ trackerMode: "loopback" });
    try {
      await expect(engine.add({
        source: publicFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, publicFixture.name),
      })).rejects.toThrow(/public tracker blocked|target already exists/);
    } finally {
      await engine.destroy();
    }
  });

  it("enables public trackers, DHT, and PEX for public torrents while keeping BEP 27 private torrents tracker-only", async () => {
    const publicFixture = makeSyntheticTorrent(join(directory, "public-ok"), "PublicAllowed", {
      fileCount: 1,
      fileBytes: 32 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: ["https://tracker.example.invalid/announce"],
    });
    const privateFixture = makeSyntheticTorrent(join(directory, "private-ok"), "PrivateBep27", {
      fileCount: 1,
      fileBytes: 32 * 1024,
      pieceLength: 16 * 1024,
      announceUrls: ["https://private.example.invalid/announce"],
      isPrivate: true,
    });
    expect(parseTorrentFile(readFileSync(publicFixture.torrentPath)).isPrivate).toBe(false);
    expect(parseTorrentFile(readFileSync(privateFixture.torrentPath)).isPrivate).toBe(true);

    const root = join(directory, "public-mode-downloads");
    mkdirSync(root, { recursive: true });
    const engine = new WebTorrentEngine({
      trackerMode: "public",
      dhtBootstrap: false,
      metadataTimeoutMs: 10_000,
    });
    try {
      expect(engine.trackerMode).toBe("public");
      expect(engine.dhtEnabled).toBe(true);
      expect(engine.pexEnabled).toBe(true);

      const pub = await engine.add({
        source: publicFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, publicFixture.name),
      });
      expect(engine.isTorrentPrivate(pub.infoHash)).toBe(false);

      const priv = await engine.add({
        source: privateFixture.torrentPath,
        sourceKind: "file",
        downloadPath: join(root, privateFixture.name),
      });
      expect(engine.isTorrentPrivate(priv.infoHash)).toBe(true);
    } finally {
      await engine.destroy();
    }
  }, 20_000);

  it("strips untrusted xs/ws/x.pe magnet parameters and parses real-world parameter ordering", async () => {
    const reordered = parseMagnet(
      `magnet:?dn=${encodeURIComponent("Ubuntu 24.04 / Desktop: LTS")}&xt=urn:btmh:1220${"0".repeat(64)}&xt=urn:btih:${fixture.infoHash.toUpperCase()}&tr=${encodeURIComponent(trackerUrl)}`,
    );
    expect(reordered.infoHash).toBe(fixture.infoHash);
    expect(reordered.displayNames).toEqual(["Ubuntu 24.04 _ Desktop: LTS"]);
    expect(reordered.trackers).toEqual([trackerUrl]);

    // Verify xs= HTTP metadata URL is stripped before WebTorrent sees the magnet.
    let probeHits = 0;
    const probe = createServer((_req, res) => {
      probeHits += 1;
      res.statusCode = 200;
      res.end("blocked");
    });
    await new Promise<void>((resolvePromise) => probe.listen(0, "127.0.0.1", resolvePromise));
    const probeAddr = probe.address();
    if (!probeAddr || typeof probeAddr === "string") throw new Error("probe server failed");

    const root = join(directory, "magnet-sanitized");
    mkdirSync(root, { recursive: true });
    const engine = new WebTorrentEngine({
      trackerMode: "loopback",
      metadataTimeoutMs: 10_000,
    });
    try {
      const hostileMagnet = `magnet:?dn=Sanitized&xt=urn:btih:${fixture.infoHash}&tr=${encodeURIComponent(trackerUrl)}&xs=${encodeURIComponent(`http://127.0.0.1:${probeAddr.port}/ssrf`)}&ws=${encodeURIComponent(`http://127.0.0.1:${probeAddr.port}/webseed`)}&x.pe=127.0.0.1:${probeAddr.port}`;
      const added = await engine.add({
        source: hostileMagnet,
        sourceKind: "magnet",
        downloadPath: join(root, fixture.name),
      });
      await waitUntil(() => engine.get(added.infoHash)?.done === true);
      expect(probeHits).toBe(0);
    } finally {
      await engine.destroy();
      await new Promise<void>((resolvePromise) => probe.close(() => resolvePromise()));
    }
  }, 20_000);

  it("mounts fast, preserves magnet jobs across toggle-off/restart, and times out slow magnets below the RPC limit", async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), "tantalar-tn-lifecycle-"));
    const root = join(pluginDir, "downloads");
    mkdirSync(root, { recursive: true });
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(pluginDir, "t.db") });
    await migrate(db);
    const documents = new PluginDocumentStore(db);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });
    container.register({
      pluginId: "core",
      capability: "dev.tantalar.capability.vpn-binding",
      invoke: async () => ({ allowDispatch: true, health: "healthy", profileId: null }),
    });

    const supervisor = new Supervisor({
      bus,
      container,
      scheduler: new Scheduler(db, 100_000),
      documents,
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 10 },
      healthIntervalMs: 60_000,
      resolveEntry: (m) => {
        const [cmd, ...rest] = m.entry.command.split(" ");
        const configJson = (m as unknown as { __config?: Record<string, unknown> }).__config;
        return {
          command: cmd ?? "node",
          args: rest.filter(Boolean),
          env: (configJson ? { TANTALAR_PLUGIN_CONFIG: JSON.stringify(configJson) } : {}) as Record<string, string>,
        };
      },
    });

    const manifest = {
      id: "dev.tantalar.plugin.torrent-native",
      version: "0.1.0",
      protocolVersion: 1,
      provides: [
        "dev.tantalar.capability.download-client",
        "dev.tantalar.capability.torrent.engine",
        "dev.tantalar.capability.torrent.tracker-rules",
      ],
      requires: [
        "dev.tantalar.capability.event.emit",
        "dev.tantalar.capability.log",
        "dev.tantalar.capability.vpn-binding",
      ],
      subscriptions: [],
      entry: { command: `node ${resolve("plugins/torrent-native/dist/plugin.js")}` },
    };

    try {
      await supervisor.mount(manifest, {
        engineMode: "webtorrent",
        trackerMode: "loopback",
        downloadRoots: [root],
        metadataTimeoutMs: 1_500,
      });
      const client = () => container.resolve("dev.tantalar.capability.download-client");
      const eng = () => container.resolve("dev.tantalar.capability.torrent.engine");

      // An unreachable magnet times out cleanly under the 10 s RPC limit with zero orphan jobs.
      const slowStart = Date.now();
      await expect(client().invoke("add", {
        itemKey: "slow-magnet",
        title: "Unreachable Magnet",
        kind: "torrent",
        sourceUrl: `magnet:?xt=urn:btih:${"f".repeat(40)}&tr=http%3A%2F%2F127.0.0.1%3A1%2Fannounce`,
      })).rejects.toThrow(/timed out/i);
      expect(Date.now() - slowStart).toBeLessThan(6_000);
      expect(((await client().invoke("list", {})) as { downloads: unknown[] }).downloads).toHaveLength(0);

      // Add a real magnet from the loopback seeder and confirm metainfo is cached on disk.
      const added = (await client().invoke("add", {
        itemKey: "live-magnet",
        title: "Live Magnet",
        kind: "torrent",
        sourceUrl: seedTorrent.magnetURI,
      })) as { downloadId: string; state: string };
      expect(existsSync(join(root, ".tantalar-sources", `${fixture.infoHash}.torrent`))).toBe(true);

      // Toggling internet downloads OFF finishes quickly and preserves the job as paused/completed (never unknown_download).
      const offStart = Date.now();
      const offStatus = (await eng().invoke("configure", { internetDownloadsEnabled: false })) as {
        trackerMode: string;
        internetDownloadsEnabled: boolean;
      };
      expect(Date.now() - offStart).toBeLessThan(4_000);
      expect(offStatus).toMatchObject({ trackerMode: "disabled", internetDownloadsEnabled: false });

      const afterOff = (await client().invoke("status", { downloadId: added.downloadId })) as {
        downloadId: string;
        state: string;
      };
      expect(afterOff.downloadId).toBe(added.downloadId);
      expect(["paused", "completed"]).toContain(afterOff.state);
      expect(((await client().invoke("list", {})) as { downloads: Array<{ downloadId: string }> }).downloads.map((d) => d.downloadId))
        .toContain(added.downloadId);

      // Seed an unreachable legacy magnet job (no cached .torrent) directly in resume-state to prove mount & configure stay fast.
      const savedDoc = (await documents.get("dev.tantalar.plugin.torrent-native", "resume-state"))?.doc as {
        jobs: Record<string, Record<string, unknown>>;
        seq: number;
      };
      savedDoc.jobs["tn-0099"] = {
        itemKey: "legacy-unreachable-magnet",
        versionId: "default",
        title: "Legacy Unreachable Magnet",
        infoHash: "e".repeat(40),
        sourceKind: "magnet",
        magnetUri: `magnet:?xt=urn:btih:${"e".repeat(40)}&tr=http%3A%2F%2F127.0.0.1%3A1%2Fannounce`,
        downloadId: "tn-0099",
        queuePosition: 99,
        downloadPath: join(root, "Legacy"),
      };
      await documents.put("dev.tantalar.plugin.torrent-native", "resume-state", savedDoc);

      // Toggling ON with an unreachable legacy magnet returns well under the 10 s RPC limit.
      const onStart = Date.now();
      const onStatus = (await eng().invoke("configure", { internetDownloadsEnabled: true })) as {
        trackerMode: string;
        internetDownloadsEnabled: boolean;
      };
      expect(Date.now() - onStart).toBeLessThan(4_000);
      expect(onStatus).toMatchObject({ trackerMode: "public", internetDownloadsEnabled: true });

      // Restarting the plugin with persisted magnet jobs mounts fast (< 4 s, well under 10 s supervisor limit).
      await supervisor.unmount("dev.tantalar.plugin.torrent-native");
      const mountStart = Date.now();
      await supervisor.mount(manifest, {
        engineMode: "webtorrent",
        trackerMode: "disabled",
        downloadRoots: [root],
        metadataTimeoutMs: 1_500,
      });
      expect(Date.now() - mountStart).toBeLessThan(4_000);
      const restored = (await client().invoke("status", { downloadId: added.downloadId })) as { downloadId: string };
      expect(restored.downloadId).toBe(added.downloadId);
    } finally {
      await supervisor.stopAll();
      await db.destroy();
    }
  }, 30_000);
});

describe("torrent-native restart of finished torrents", () => {
  type Stored = { jobs: Record<string, Record<string, unknown>>; seq: number };
  const CLIENT = "dev.tantalar.capability.download-client";
  const ENGINE = "dev.tantalar.capability.torrent.engine";
  const payloadBytes = 3 * 64 * 1024;
  let directory: string;
  let fixture: SyntheticTorrent;
  let files: string[];
  let docs: Map<string, unknown>;
  let allowDispatch: boolean;
  let readBytes: number;
  let onRead: (() => void) | null;
  let mounted = false;
  let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
  const job = () => (docs.get("resume-state") as Stored).jobs["tn-0001"]!;

  async function stop(): Promise<void> {
    if (mounted) await plugin.unmount!(ctx);
    mounted = false;
  }

  /** Start the plugin again. Resolves when the torrent is back, with the bytes that were read for it. */
  async function restart(): Promise<{ torrent: EngineTorrent; read: number }> {
    await stop();
    readBytes = 0;
    await plugin.mount!(ctx);
    mounted = true;
    const torrent = await vi.waitFor(() => {
      const live = currentEngine().get(fixture.infoHash);
      expect(live).toBeDefined();
      return live!;
    }, { timeout: 10_000 });
    return { torrent: { ...torrent }, read: readBytes };
  }

  const stampSaved = () => vi.waitFor(() => expect(job().verifiedStamp).toMatch(/^[0-9a-f]{64}$/), { timeout: 5_000 });

  function changeByte(path: string, keepTime: boolean): void {
    const { atime, mtimeMs } = statSync(path);
    const data = readFileSync(path);
    data[100]! ^= 0xff;
    writeFileSync(path, data);
    utimesSync(path, atime, (keepTime ? mtimeMs : mtimeMs + 5_000) / 1_000);
  }

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "tantalar-torrent-restart-"));
    const downloads = join(directory, "downloads");
    fixture = makeSyntheticTorrent(join(directory, "metainfo"), "Finished", {
      fileCount: 3,
      fileBytes: 64 * 1024,
      pieceLength: 32 * 1024,
      announceUrls: ["http://127.0.0.1:1/announce"],
    });
    materializeSeed(downloads, fixture);
    files = fixture.files.map((file) => join(downloads, fixture.name, file.path));
    // A time with a part below one millisecond. Half a millisecond keeps clear of rounding.
    for (const file of files) utimesSync(file, 1_700_000_001.2345, 1_700_000_001.2345);
    process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({
      downloadRoots: [downloads],
      engineMode: "webtorrent",
      trackerMode: "loopback",
      progressIntervalMs: 250,
    });
    // A job as the version before this change saved it.
    docs = new Map<string, unknown>([["resume-state", {
      seq: 1,
      jobs: {
        "tn-0001": {
          itemKey: "movie:finished",
          versionId: "default",
          title: "Finished",
          infoHash: fixture.infoHash,
          sourceKind: "file",
          sourcePath: fixture.torrentPath,
          downloadId: "tn-0001",
          queuePosition: 1,
          downloadPath: join(downloads, fixture.name),
          sizeBytes: payloadBytes,
          receivedBytes: payloadBytes,
          done: true,
          paused: false,
        },
      },
    }]]);
    allowDispatch = true;
    onRead = null;
    ctx = {
      pluginId: "dev.tantalar.plugin.torrent-native",
      config: {},
      emit: async () => undefined,
      log: () => undefined,
      invoke: async () => ({ allowDispatch, health: allowDispatch ? "healthy" : "down" }),
      storage: {
        get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)) } : null),
        put: async (key: string, doc: unknown) => void docs.set(key, JSON.parse(JSON.stringify(doc))),
        delete: async (key: string) => docs.delete(key),
      },
    } as unknown as typeof ctx;
    const read = fs.read as (...args: unknown[]) => void;
    vi.spyOn(fs, "read").mockImplementation(((...args: unknown[]) => {
      readBytes += args[3] as number;
      onRead?.();
      read(...args);
    }) as unknown as typeof fs.read);
  });

  afterEach(async () => {
    await stop();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    delete process.env.TANTALAR_PLUGIN_CONFIG;
  });

  it("hashes a finished torrent one last time after the update, then never again", async () => {
    const first = await restart();
    expect(first.read).toBe(payloadBytes);
    await stampSaved();
    const saved = structuredClone(job());
    for (let start = 0; start < 2; start++) {
      const next = await restart();
      expect(next.read).toBe(0);
      expect(next.torrent).toMatchObject({ done: true, piecesVerified: 6, receivedBytes: payloadBytes });
      expect(await plugin.handlers[CLIENT]!("status", { downloadId: "tn-0001" })).toMatchObject({ state: "completed", progressPercent: 100 });
      // Two polls must not remove or change the saved value.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
      expect(job()).toEqual(saved);
    }
  }, 20_000);

  it("does not hash again when the VPN comes back", async () => {
    await restart();
    await stampSaved();
    await stop();
    allowDispatch = false;
    await plugin.mount!(ctx);
    mounted = true;
    readBytes = 0;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(currentEngine().list()).toHaveLength(0);
    allowDispatch = true;
    await vi.waitFor(() => expect(currentEngine().get(fixture.infoHash)?.piecesVerified).toBe(6), { timeout: 5_000 });
    expect(readBytes).toBe(0);
  }, 20_000);

  it.each<[string, number, () => void]>([
    ["a changed byte with a new time", 5, () => changeByte(files[1]!, false)],
    ["a changed byte with the old time", 5, () => changeByte(files[1]!, true)],
    ["a shorter file with the old time", 5, () => {
      const { atime, mtimeMs } = statSync(files[2]!);
      truncateSync(files[2]!, 40 * 1024);
      utimesSync(files[2]!, atime, mtimeMs / 1_000);
    }],
    ["a missing file", 4, () => rmSync(files[0]!)],
    ["another file of the same size", 4, () => {
      writeFileSync(join(directory, "other"), Buffer.alloc(64 * 1024, 7));
      renameSync(join(directory, "other"), files[0]!);
    }],
    ["no saved value (stopped before the save)", 5, () => {
      changeByte(files[0]!, true);
      delete job().verifiedStamp;
    }],
    ["a partial selection", 5, () => {
      changeByte(files[2]!, true);
      job().selectedFiles = [`Finished/${fixture.files[0]!.path}`];
    }],
  ])("hashes all files again after %s", async (_name, piecesVerified, change) => {
    await restart();
    await stampSaved();
    await stop();
    change();
    const next = await restart();
    expect(next.read).toBeGreaterThanOrEqual(payloadBytes - 64 * 1024);
    expect(next.torrent.piecesVerified).toBe(piecesVerified);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(job().verifiedStamp).toBeUndefined();
  }, 20_000);

  it("refuses a link in place of a finished file", async () => {
    await restart();
    await stampSaved();
    await stop();
    renameSync(files[0]!, join(directory, "moved"));
    symlinkSync(join(directory, "moved"), files[0]!);
    await plugin.mount!(ctx);
    mounted = true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(currentEngine().list()).toHaveLength(0);
  }, 20_000);

  it.each<[string, () => void]>([
    ["a hardlink import", () => linkSync(files[0]!, join(directory, "library.mkv"))],
    ["a new time", () => utimesSync(files[0]!, 1_700_000_001, 1_700_000_001)],
  ])("hashes one more time after %s, then never again", async (_name, change) => {
    await restart();
    await stampSaved();
    await stop();
    const before = job().verifiedStamp;
    change();
    const next = await restart();
    expect(next).toMatchObject({ read: payloadBytes, torrent: { piecesVerified: 6 } });
    await vi.waitFor(() => expect(job().verifiedStamp).not.toBe(before), { timeout: 5_000 });
    await stampSaved();
    expect((await restart()).read).toBe(0);
  }, 20_000);

  it("does not trust a file that changed while the other files were hashed", async () => {
    onRead = () => {
      if (readBytes < payloadBytes) return;
      onRead = null;
      changeByte(files[0]!, false);
    };
    expect((await restart()).torrent.piecesVerified).toBe(6);
    expect(onRead).toBeNull();
    await stampSaved();
    expect((await restart()).torrent.piecesVerified).toBe(5);
  }, 20_000);

  it("saves nothing while the data cannot be written to the disk", async () => {
    vi.spyOn(fsPromises, "open").mockRejectedValue(new Error("EIO"));
    syncBuiltinESMExports();
    expect((await restart()).torrent.piecesVerified).toBe(6);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(job().verifiedStamp).toBeUndefined();
  }, 20_000);

  it("reads all data in a check that a person starts, and removes the saved value at once after a fault", async () => {
    await restart();
    await stampSaved();
    changeByte(files[1]!, true);
    readBytes = 0;
    const result = await plugin.handlers[ENGINE]!("verify", { downloadId: "tn-0001" });
    expect(result).toMatchObject({ verifiedPieces: 5, totalPieces: 6, corruptedFiles: [`Finished/${fixture.files[1]!.path}`] });
    expect(readBytes).toBeGreaterThanOrEqual(payloadBytes);
    expect(job().verifiedStamp).toBeUndefined();
    expect((await restart()).torrent.piecesVerified).toBe(5);
  }, 20_000);

  it("saves nothing when a check finds a fault before the data is on the disk", async () => {
    let flush!: () => void;
    const flushed = new Promise<void>((resolvePromise) => { flush = resolvePromise; });
    const open = fsPromises.open;
    vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
      await flushed;
      return open(...args);
    });
    syncBuiltinESMExports();
    await restart();
    changeByte(files[1]!, true);
    expect(await plugin.handlers[ENGINE]!("verify", { downloadId: "tn-0001" })).toMatchObject({ verifiedPieces: 5 });
    flush();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 600));
    expect(job().verifiedStamp).toBeUndefined();
  }, 20_000);

  it("finds the changed pieces when files and pieces do not have the same limits", async () => {
    const torrent = makeSyntheticTorrent(join(directory, "metainfo"), "Limits", {
      fileCount: 5,
      fileBytes: 100_000,
      pieceLength: 160 * 1024,
      announceUrls: ["http://127.0.0.1:1/announce"],
    });
    const root = join(directory, "limits");
    materializeSeed(root, torrent);
    const engine = new WebTorrentEngine({ trackerMode: "loopback" });
    try {
      await engine.add({ source: torrent.torrentPath, sourceKind: "file", downloadPath: join(root, torrent.name), allowExisting: true });
      expect(await engine.verify(torrent.infoHash)).toEqual({ verifiedPieces: 4, totalPieces: 4, corruptedFiles: [] });
      const path = (index: number) => torrent.files[index]!.path;
      changeByte(join(root, torrent.name, path(4)), true);
      // Byte 100 of the last file is in the third piece, which also has the end of the fourth file.
      expect(await engine.verify(torrent.infoHash)).toEqual({ verifiedPieces: 3, totalPieces: 4, corruptedFiles: [`Limits/${path(3)}`, `Limits/${path(4)}`] });
      rmSync(join(root, torrent.name, path(0)));
      expect(await engine.verify(torrent.infoHash)).toMatchObject({ verifiedPieces: 0, totalPieces: 4 });
    } finally {
      await engine.destroy();
    }
  }, 20_000);
});

afterAll(() => cleanupTempDirectories());
