/**
 * Library import I/O: one-pass copy and hash, no redundant reads on retry,
 * strict verification, no-clobber publication and progress reporting.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import {
  HashCache,
  ProgressTracker,
  SETTLED_MS,
  copyWithHash,
  ensureFreeSpace,
  fileIdentity,
  hashWithCache,
  publishNoClobber,
  type ImportProgress,
} from "../plugins/library/src/import-io.js";

const LIBRARY_ID = "dev.tantalar.plugin.library";
const LIBRARY_CAP = "dev.tantalar.capability.importer";
const SIZE = 16 * 1024 * 1024;

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe("import I/O primitives", () => {
  let dir: string;
  beforeAll(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-io-"))); });

  it("copies and hashes in one pass with byte equality, and refuses an existing staging file", async () => {
    const data = randomBytes(3 * 1024 * 1024 + 17);
    const source = join(dir, "source.bin");
    writeFileSync(source, data);
    const tracker = new ProgressTracker();
    const copied = await copyWithHash(source, join(dir, "staging.bin"), tracker);
    expect(copied).toEqual({ hash: sha256(data), bytes: data.length });
    expect(readFileSync(join(dir, "staging.bin")).equals(data)).toBe(true);
    await expect(copyWithHash(source, join(dir, "staging.bin"))).rejects.toThrow(/EEXIST/);
    expect(readFileSync(join(dir, "staging.bin")).equals(data)).toBe(true);
  });

  it("publishes without replacing an occupied destination", () => {
    writeFileSync(join(dir, "occupied"), "keep");
    writeFileSync(join(dir, "staged"), "new");
    expect(() => publishNoClobber(join(dir, "staged"), join(dir, "occupied"))).toThrow(/appeared during import/);
    expect(readFileSync(join(dir, "occupied"), "utf8")).toBe("keep");
    publishNoClobber(join(dir, "staged"), join(dir, "free"));
    expect(readFileSync(join(dir, "free"), "utf8")).toBe("new");
    expect(existsSync(join(dir, "staged"))).toBe(false);
  });

  it("refuses a copy larger than the free space before writing", () => {
    expect(() => ensureFreeSpace(dir, Number.MAX_SAFE_INTEGER)).toThrow(/Not enough free space/);
    expect(() => ensureFreeSpace(dir, 1)).not.toThrow();
  });

  it("forgets a cached hash after a same-size rewrite or a timestamp reset", () => {
    // Timestamps advance once per kernel tick, so let a few ticks pass between changes.
    const waitTicks = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    const cache = new HashCache(2);
    const file = join(dir, "cached.bin");
    writeFileSync(file, "aaaa");
    // A read that started after the settle margin.
    cache.remember(file, "a".repeat(64), Date.now() + SETTLED_MS + 10);
    expect(cache.lookup(file)).toBe("a".repeat(64));
    waitTicks();
    writeFileSync(file, "bbbb");
    expect(cache.lookup(file)).toBeUndefined();
    const rewritten = statSync(file);
    cache.rememberPublished(file, "b".repeat(64));
    waitTicks();
    utimesSync(file, rewritten.atime, rewritten.mtime);
    expect(cache.lookup(file)).toBeUndefined();
    cache.set("v2:1:1:1:1:1", "b".repeat(64));
    cache.set("v2:1:2:1:1:1", "c".repeat(64));
    cache.set("v2:1:3:1:1:1", "d".repeat(64));
    expect(cache.entries().map(([key]) => key)).toEqual(["v2:1:2:1:1:1", "v2:1:3:1:1:1"]);
    // Entries from releases before the settled rule have no version prefix and are dropped.
    cache.set("1:4:1:1:1", "e".repeat(64));
    expect(cache.entries()).toHaveLength(2);
  });

  it("never reuses a hash after a same-size rewrite inside one timestamp tick", async () => {
    const file = join(dir, "racy.bin");
    const a = Buffer.alloc(4096, 0x41), b = Buffer.alloc(4096, 0x42);
    let collisions = 0;
    for (let attempt = 0; attempt < 200 && collisions < 20; attempt++) {
      const cache = new HashCache();
      writeFileSync(file, a);
      expect(await hashWithCache(file, cache)).toBe(sha256(a));
      const before = fileIdentity(file);
      const fd = openSync(file, "r+");
      try { writeSync(fd, b, 0, b.length, 0); } finally { closeSync(fd); }
      if (fileIdentity(file) !== before) continue; // the rewrite reached the next tick
      collisions++;
      // The identity cannot tell the two contents apart, so the first hash was never cached.
      expect(cache.lookup(file)).toBeUndefined();
      expect(await hashWithCache(file, cache)).toBe(sha256(b));
    }
    // Coarse ext4 and tmpfs timestamps make collisions common; fine-grained clocks may never collide.
    console.info(`same-tick rewrites observed: ${collisions}`);
  });

  it("caches a settled file and still notices a later rewrite", async () => {
    const file = join(dir, "settled.bin");
    writeFileSync(file, "settled!");
    const cache = new HashCache();
    const hash = sha256(Buffer.from("settled!"));
    cache.remember(file, hash, Date.now());
    expect(cache.lookup(file)).toBeUndefined();
    cache.remember(file, hash, statSync(file).ctimeMs + SETTLED_MS + 1);
    expect(cache.lookup(file)).toBe(hash);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); // past the tick of the faked read
    writeFileSync(file, "changed!");
    expect(cache.lookup(file)).toBeUndefined();
  });

  it("throttles progress, keeps phases forward-only with a fixed total, and ignores reporter errors", () => {
    let now = 0;
    const seen: ImportProgress[] = [];
    const tracker = new ProgressTracker(progress => { seen.push(progress); throw new Error("ignored"); }, 1000, () => now);
    tracker.start("hashing", 100);
    tracker.advance(10);
    now = 1500; tracker.advance(10);
    tracker.start("hashing", 50); // a repeated phase never resets or changes its total
    tracker.advance(130);
    tracker.start("copying", 40);
    now = 1600; tracker.advance(10);
    tracker.start("hashing", 5); // an earlier phase never moves progress back
    now = 3000; tracker.advance(35);
    tracker.start("verifying", 40);
    expect(seen).toEqual([
      { phase: "hashing", bytes: 0, totalBytes: 100 },
      { phase: "hashing", bytes: 20, totalBytes: 100 },
      { phase: "hashing", bytes: 100, totalBytes: 100 },
      { phase: "copying", bytes: 0, totalBytes: 40 },
      { phase: "copying", bytes: 40, totalBytes: 40 },
      { phase: "verifying", bytes: 0, totalBytes: 40 },
    ]);
  });
});

describe("library plugin import I/O", () => {
  let db: Kysely<Db>;
  let supervisor: Supervisor;
  let container: ServiceContainer;
  let dir: string;
  let library: string;
  let downloads: string;
  let otherDevice: string | null = null;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-import-io-")));
    library = join(dir, "library");
    downloads = join(dir, "downloads");
    mkdirSync(library);
    mkdirSync(downloads);
    if (existsSync("/dev/shm")) {
      const shm = realpathSync(mkdtempSync("/dev/shm/tantalar-import-io-"));
      if (statSync(shm).dev !== statSync(library).dev) otherDevice = shm;
    }
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    container = new ServiceContainer();
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });
    const config = { importRoots: [library], sourceRoots: [downloads, ...(otherDevice ? [otherDevice] : [])] };
    supervisor = new Supervisor({
      bus: new EventBus(db),
      container,
      scheduler: new Scheduler(db, 100_000),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
      healthIntervalMs: 500,
      documents: new PluginDocumentStore(db),
      resolveEntry: () => ({ command: "node", args: [resolve("plugins/library/dist/plugin.js")], env: { TANTALAR_PLUGIN_CONFIG: JSON.stringify(config) } }),
    });
    const runtime = await supervisor.mount({
      id: LIBRARY_ID, version: "0.1.0", protocolVersion: 1, provides: [LIBRARY_CAP],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [],
      entry: { command: "node dist/plugin.js" },
    }, config);
    expect(runtime.state).toBe("healthy");
  });

  afterAll(async () => {
    try {
      await supervisor.stopAll();
      await db.destroy();
    } finally { cleanupTempDirectories(); }
  });

  const importer = () => container.resolve(LIBRARY_CAP) as { invoke(op: string, payload?: Record<string, unknown>): Promise<unknown> };
  interface Outcome { destinationPath: string; method: string; sourceHash: string; deduplicated?: boolean; upgraded: boolean }

  /** Bytes the plugin process read through read(2), page cache included. Linux only. */
  function readBytes(): number | null {
    const pid = supervisor.testGetProc(LIBRARY_ID)?.pid;
    if (!pid || !existsSync(`/proc/${pid}/io`)) return null;
    return Number(/rchar:\s*(\d+)/.exec(readFileSync(`/proc/${pid}/io`, "utf8"))?.[1]);
  }
  async function measured<T>(work: () => Promise<T>): Promise<{ result: T; read: number | null }> {
    const before = readBytes();
    const result = await work();
    const after = readBytes();
    return { result, read: before === null || after === null ? null : after - before };
  }
  function fixture(folder: string, name: string): { path: string; data: Buffer } {
    const data = randomBytes(SIZE);
    const path = join(folder, name);
    writeFileSync(path, data);
    return { path, data };
  }
  const movie = (itemKey: string, sourcePath: string, extra: Record<string, unknown> = {}) => ({
    itemKey, sourcePath, destinationRoot: library, quality: "1080p", title: itemKey, year: 2026, kind: "movie", ...extra,
  });
  /** Let fixtures age past the settle margin, so their hashes can be cached. */
  const settle = () => new Promise(done => setTimeout(done, SETTLED_MS + 50));
  const leftovers = () => readdirSync(library, { recursive: true }).map(String).filter(name => /\.tantalar-|upgrade-staging/.test(name) && !name.startsWith(".tantalar-recycle"));

  it("copies a fresh download in one read with equal bytes, and a retry reads neither file", async () => {
    const source = fixture(downloads, "fresh.mkv");
    await settle();
    const first = await measured(() => importer().invoke("import", movie("movie-fresh", source.path, { mode: "copy", existingPath: null })) as Promise<Outcome>);
    expect(first.result).toMatchObject({ method: "copy", sourceHash: sha256(source.data), upgraded: false });
    expect(readFileSync(first.result.destinationPath).equals(source.data)).toBe(true);
    expect(statSync(first.result.destinationPath).ino).not.toBe(statSync(source.path).ino);
    if (first.read !== null) expect(first.read).toBeLessThan(SIZE * 1.25);

    // The kernel retries with existingPath null when the first call timed out before cataloguing.
    for (const retryPayload of [movie("movie-fresh", source.path, { mode: "copy", existingPath: null }), movie("movie-fresh", source.path, { mode: "copy" })]) {
      const retry = await measured(() => importer().invoke("import", retryPayload) as Promise<Outcome>);
      expect(retry.result).toMatchObject({ deduplicated: true, destinationPath: first.result.destinationPath, sourceHash: sha256(source.data) });
      if (retry.read !== null) expect(retry.read).toBeLessThan(1024 * 1024);
    }
    const registered = await measured(() => importer().invoke("register-existing", { itemKey: "movie-fresh-copy", path: first.result.destinationPath }));
    expect(registered.result).toEqual({ registered: true });
    if (registered.read !== null) expect(registered.read).toBeLessThan(1024 * 1024);
    expect(readFileSync(source.path).equals(source.data)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("reads an unsettled source again on retry, but not the copy it wrote", async () => {
    const source = fixture(downloads, "unsettled.mkv");
    const first = await importer().invoke("import", movie("movie-unsettled", source.path, { mode: "copy" })) as Outcome;
    expect(first.sourceHash).toBe(sha256(source.data));
    const retry = await measured(() => importer().invoke("import", movie("movie-unsettled", source.path, { mode: "copy" })) as Promise<Outcome>);
    expect(retry.result).toMatchObject({ deduplicated: true, sourceHash: sha256(source.data) });
    if (retry.read !== null) {
      expect(retry.read).toBeGreaterThanOrEqual(SIZE);
      expect(retry.read).toBeLessThan(SIZE * 1.25);
    }
  });

  it("hardlinks an automatic import without a read, and a retry reads nothing", async () => {
    const source = fixture(downloads, "linked.mkv");
    const out = await measured(() => importer().invoke("import", movie("movie-linked", source.path, { existingPath: null })) as Promise<Outcome>);
    expect(out.result).toMatchObject({ method: "hardlink", sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/), upgraded: false });
    expect(statSync(out.result.destinationPath).ino).toBe(statSync(source.path).ino);
    if (out.read !== null) expect(out.read).toBeLessThan(1024 * 1024);
    // The kernel names no file when it stopped before the catalog row, and names the file after it.
    for (const existing of [{ existingPath: null }, { existingPath: out.result.destinationPath }, {}]) {
      const retry = await measured(() => importer().invoke("import", movie("movie-linked", source.path, existing)) as Promise<Outcome>);
      expect(retry.result).toMatchObject({ deduplicated: true, destinationPath: out.result.destinationPath, sourceHash: out.result.sourceHash });
      if (retry.read !== null) expect(retry.read).toBeLessThan(1024 * 1024);
    }
  });

  it("finds its own hardlink again after the download got another time, or when an older version hashed it", async () => {
    // Strict verification records a SHA-256, as each import did before.
    for (const [itemKey, first] of [["movie-touched", {}], ["movie-touched-sha", { strictVerification: true }]] as const) {
      const source = fixture(downloads, `${itemKey}.mkv`);
      const out = await importer().invoke("import", movie(itemKey, source.path, first)) as Outcome;
      utimesSync(source.path, new Date(), new Date(Date.now() - 60_000));
      const retry = await measured(() => importer().invoke("import", movie(itemKey, source.path)) as Promise<Outcome>);
      expect(retry.result).toMatchObject({ deduplicated: true, destinationPath: out.destinationPath, sourceHash: out.sourceHash });
      if (retry.read !== null) expect(retry.read).toBeLessThan(1024 * 1024);
    }
  });

  it("compares the bytes when the file of a hardlink import is no longer the same inode", async () => {
    const source = fixture(downloads, "moved.mkv");
    const first = await importer().invoke("import", movie("movie-moved", source.path, { existingPath: null })) as Outcome;
    // Another program moved the library file to a different disk and back: equal bytes, new inode.
    rmSync(first.destinationPath);
    writeFileSync(first.destinationPath, source.data);
    const retry = await importer().invoke("import", movie("movie-moved", source.path, { existingPath: null })) as Outcome;
    expect(retry).toMatchObject({ deduplicated: true, destinationPath: first.destinationPath, sourceHash: sha256(source.data) });
    writeFileSync(first.destinationPath, randomBytes(SIZE));
    await expect(importer().invoke("import", movie("movie-moved", source.path, { existingPath: null }))).rejects.toThrow(/occupied by another file/);
  });

  it("replaces another installed file with a source that it hardlinked before", async () => {
    const source = fixture(downloads, "again.mkv");
    const worse = fixture(downloads, "again-720.mkv");
    const first = await importer().invoke("import", movie("movie-again", source.path, { existingPath: null })) as Outcome;
    rmSync(first.destinationPath);
    const installed = await importer().invoke("import", movie("movie-again", worse.path, { quality: "720p", existingPath: null })) as Outcome;
    const out = await importer().invoke("import", movie("movie-again", source.path, { existingPath: installed.destinationPath })) as Outcome;
    expect(out).toMatchObject({ method: "hardlink", upgraded: true, destinationPath: first.destinationPath, sourceHash: sha256(source.data) });
    expect(readFileSync(out.destinationPath).equals(source.data)).toBe(true);
    expect(existsSync(installed.destinationPath)).toBe(false);
  });

  it("reads a new hardlink when strict verification is on", async () => {
    const source = fixture(downloads, "strict-link.mkv");
    const out = await measured(() => importer().invoke("import", movie("movie-strict-link", source.path, { strictVerification: true })) as Promise<Outcome>);
    expect(out.result).toMatchObject({ method: "hardlink", sourceHash: sha256(source.data) });
    if (out.read !== null) expect(out.read).toBeGreaterThanOrEqual(SIZE);
  });

  it("does not publish a hardlink that it cannot read", async (context) => {
    if (process.getuid?.() === 0) return context.skip();
    const source = fixture(downloads, "unreadable.mkv");
    chmodSync(source.path, 0o200);
    await expect(importer().invoke("import", movie("movie-unreadable", source.path))).rejects.toThrow(/EACCES/);
    expect(existsSync(join(library, "movie-unreadable (2026)"))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("strict verification reads the staged copy back and rejects a corrupt copy without publishing", async () => {
    const source = fixture(downloads, "strict.mkv");
    await importer().invoke("inject-fault", { name: "corrupt-copy" });
    await expect(importer().invoke("import", movie("movie-strict", source.path, { mode: "copy", strictVerification: true })))
      .rejects.toThrow(/verification failed/);
    expect(existsSync(join(library, "movie-strict (2026)"))).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(readFileSync(source.path).equals(source.data)).toBe(true);

    const ok = await measured(() => importer().invoke("import", movie("movie-strict", source.path, { mode: "copy", strictVerification: true })) as Promise<Outcome>);
    expect(ok.result.method).toBe("copy");
    expect(readFileSync(ok.result.destinationPath).equals(source.data)).toBe(true);
    if (ok.read !== null) {
      expect(ok.read).toBeGreaterThanOrEqual(SIZE * 2);
      expect(ok.read).toBeLessThan(SIZE * 2.25);
    }
  });

  it("strict verification also covers the copy fallback when a hardlink is impossible", async (context) => {
    if (!otherDevice) return context.skip();
    const source = fixture(otherDevice, "cross.mkv");
    await importer().invoke("inject-fault", { name: "corrupt-copy" });
    await expect(importer().invoke("import", movie("movie-cross", source.path, { strictVerification: true })))
      .rejects.toThrow(/verification failed/);
    expect(leftovers()).toEqual([]);
    expect(readFileSync(source.path).equals(source.data)).toBe(true);

    const ok = await importer().invoke("import", movie("movie-cross", source.path, { strictVerification: true })) as Outcome;
    expect(ok.method).toBe("copy");
    expect(readFileSync(ok.destinationPath).equals(source.data)).toBe(true);
  });

  it("leaves no partial or staged file when publication fails", async () => {
    const source = fixture(downloads, "swap.mkv");
    await importer().invoke("inject-fault", { name: "swap-fail" });
    await expect(importer().invoke("import", movie("movie-swap", source.path, { mode: "copy" }))).rejects.toThrow(/swap failure/);
    expect(existsSync(join(library, "movie-swap (2026)"))).toBe(false);
    expect(leftovers()).toEqual([]);
    const library2 = await importer().invoke("library") as { items: Array<{ itemKey: string }> };
    expect(library2.items.some(item => item.itemKey === "movie-swap")).toBe(false);
  });

  it("never removes staging-like files that another import or person created", async () => {
    const old = fixture(downloads, "foreign-720.mkv");
    const next = fixture(downloads, "foreign-2160.mkv");
    const first = await importer().invoke("import", movie("movie-foreign", old.path, { mode: "copy", quality: "720p" })) as Outcome;
    const folder = join(library, "movie-foreign (2026)");
    const foreign = [
      first.destinationPath + ".upgrade-staging",
      join(folder, "movie-foreign (2026) 2160p.mkv.upgrade-staging"),
      join(folder, `.tantalar-movie-foreign (2026) 2160p.mkv.tmp-${supervisor.testGetProc(LIBRARY_ID)?.pid}`),
    ];
    for (const path of foreign) writeFileSync(path, "not ours");
    await importer().invoke("inject-fault", { name: "swap-fail" });
    await expect(importer().invoke("import", movie("movie-foreign", next.path, { mode: "copy", quality: "2160p" }))).rejects.toThrow(/swap failure/);
    expect(readFileSync(first.destinationPath).equals(old.data)).toBe(true);
    const upgraded = await importer().invoke("import", movie("movie-foreign", next.path, { mode: "copy", quality: "2160p" })) as Outcome;
    expect(readFileSync(upgraded.destinationPath).equals(next.data)).toBe(true);
    for (const path of foreign) expect(readFileSync(path, "utf8")).toBe("not ours");
    expect(readdirSync(folder).filter(name => name.startsWith(".tantalar-import-"))).toEqual([]);
    for (const path of foreign) unlinkSync(path);
  });

  it("detects a truncated fresh copy by size", async () => {
    const source = fixture(downloads, "short.mkv");
    await importer().invoke("inject-fault", { name: "short-copy" });
    await expect(importer().invoke("import", movie("movie-short", source.path, { mode: "copy" }))).rejects.toThrow(/size mismatch/);
    expect(leftovers()).toEqual([]);
  });

  it("rejects an occupied destination with different bytes without reading it", async () => {
    const source = fixture(downloads, "collide.mkv");
    const occupied = join(library, "movie-collide (2026)");
    mkdirSync(occupied);
    writeFileSync(join(occupied, "movie-collide (2026) 1080p.mkv"), "other bytes");
    const out = await measured(() => importer().invoke("import", movie("movie-collide", source.path, { mode: "copy" })).catch(error => error as Error));
    expect(String(out.result)).toMatch(/occupied by another file/);
    expect(readFileSync(join(occupied, "movie-collide (2026) 1080p.mkv"), "utf8")).toBe("other bytes");
    if (out.read !== null) expect(out.read).toBeLessThan(SIZE * 1.25);
  });

  it("upgrades with a staged read-back and keeps the replaced file in the recycle bin", async () => {
    const first = fixture(downloads, "up-720.mkv");
    const second = fixture(downloads, "up-1080.mkv");
    const a = await importer().invoke("import", movie("movie-up", first.path, { mode: "copy", quality: "720p" })) as Outcome;
    const b = await importer().invoke("import", movie("movie-up", second.path, { mode: "copy", quality: "2160p" })) as Outcome;
    expect(b).toMatchObject({ upgraded: true, method: "copy" });
    expect(readFileSync(b.destinationPath).equals(second.data)).toBe(true);
    expect(existsSync(a.destinationPath)).toBe(false);
    const recycled = readdirSync(join(library, ".tantalar-recycle"));
    expect(recycled.some(id => readFileSync(join(library, ".tantalar-recycle", id, "file")).equals(first.data))).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("keeps the staging file of an interrupted import, and a retry neither reuses nor removes it", async () => {
    const big = 256 * 1024 * 1024;
    const path = join(downloads, "interrupted.mkv");
    const chunk = randomBytes(1024 * 1024);
    const fd = openSync(path, "w");
    try { for (let at = 0; at < big; at += chunk.length) writeSync(fd, chunk, 0, chunk.length, at); } finally { closeSync(fd); }
    const folder = join(library, "movie-interrupted (2026)");
    const pid = supervisor.testGetProc(LIBRARY_ID)!.pid!;
    const call = importer().invoke("import", movie("movie-interrupted", path, { mode: "copy" })).then(() => null, error => error as Error);
    let partial: string | undefined;
    while (!partial) {
      partial = existsSync(folder) ? readdirSync(folder).find(name => /^\.tantalar-import-[0-9a-f-]{36}\.partial$/.test(name)) : undefined;
      if (!partial) await new Promise(done => setImmediate(done));
    }
    process.kill(pid, "SIGKILL"); // the plugin dies in the middle of the copy
    expect(await call).toBeInstanceOf(Error);
    const orphan = join(folder, partial);
    const orphanStat = statSync(orphan);
    expect(orphanStat.size).toBeLessThan(big);

    for (let waited = 0; supervisor.get(LIBRARY_ID)?.state !== "healthy" || supervisor.testGetProc(LIBRARY_ID)?.pid === pid; waited += 50) {
      expect(waited).toBeLessThan(15_000);
      await new Promise(done => setTimeout(done, 50));
    }
    const retry = await importer().invoke("import", movie("movie-interrupted", path, { mode: "copy" })) as Outcome;
    expect(retry.method).toBe("copy");
    expect(statSync(retry.destinationPath).size).toBe(big);
    expect(statSync(retry.destinationPath).ino).not.toBe(orphanStat.ino);
    // Nothing removes or rewrites a staging file that a live attempt does not own.
    const after = statSync(orphan);
    expect([after.ino, after.size, after.mtimeMs]).toEqual([orphanStat.ino, orphanStat.size, orphanStat.mtimeMs]);
    unlinkSync(orphan);
    unlinkSync(retry.destinationPath);
    unlinkSync(path);
  }, 60_000);
});
