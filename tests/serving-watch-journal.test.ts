/**
 * The serving plugin saves a changed position in a small second document
 * (`watch-journal`) that extends one exact revision of the full document
 * (`state`). These tests run the built plugin as a real process against a
 * document store that can lose, refuse or half-answer a write.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LibraryEntry } from "@tantalar/contracts";

const CAP = "dev.tantalar.capability.serving";
const DURATION = 1_000_000;
const JOURNAL_LIMIT = 128;

/** What happens to one storage request. "saved-error": the write is stored, but the plugin gets an error. */
type Fault = "kill-before" | "kill-after" | "lost" | "saved-error";
type Doc = Record<string, any>;

class Store {
  documents = new Map<string, string>();
  writes: Array<{ key: string; bytes: number }> = [];
  fault: ((action: string, key: string) => Fault | undefined) | undefined;
  doc(key: string): Doc | undefined {
    const text = this.documents.get(key);
    return text === undefined ? undefined : JSON.parse(text);
  }
  /** The next write of this document gets the fault, once. */
  failNext(fault: Fault, document?: string): void {
    this.fault = (action, key) => {
      if (action !== "put" || (document && key !== document)) return undefined;
      this.fault = undefined;
      return fault;
    };
  }
}

const running = new Set<{ kill(): Promise<void> }>();
const folders: string[] = [];
afterEach(async () => {
  for (const plugin of [...running]) await plugin.kill();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * One plugin process. `previous` acts as the release before the journal: it
 * reads and writes only `state`, always complete, and it knows no revision.
 * With a `stateFile` this release writes only full documents too. The file
 * `clock` holds the milliseconds that the clock of the process runs ahead.
 */
async function start(store: Store, { previous = false, config = {} as Doc, clock = "" } = {}) {
  if (previous) {
    const folder = mkdtempSync(join(tmpdir(), "tantalar-previous-serving-"));
    folders.push(folder);
    config = { ...config, stateFile: join(folder, "state.json") };
  }
  const ahead = `data:text/javascript,${encodeURIComponent(`import { readFileSync } from "node:fs";
    const now = performance.now.bind(performance);
    performance.now = () => now() + Number(readFileSync(${JSON.stringify(clock)}, "utf8"));`)}`;
  const child = spawn(process.execPath, [...(clock ? ["--import", ahead] : []), resolve("plugins/serving/dist/plugin.js")], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, TANTALAR_PLUGIN_CONFIG: JSON.stringify(config) },
  });
  let dead = false, sequence = 0, buffer = "";
  const pending = new Map<string, (result: Doc) => void>();
  const exited = new Promise<void>(done => child.once("exit", () => {
    dead = true;
    for (const reply of pending.values()) reply({ error: "process stopped" });
    pending.clear();
    running.delete(plugin);
    done();
  }));
  child.stdin.on("error", () => undefined);
  /** A stopped process gives no more answers, not even those already in the pipe. */
  let cut = false;
  const stop = () => { cut = true; child.kill("SIGKILL"); };
  const send = (message: Doc) => { if (!dead && !cut) child.stdin.write(`${JSON.stringify(message)}\n`); };
  const storage = ({ action, key, doc }: Doc): Doc | undefined => {
    if (previous && action === "put" && key !== "state") throw new Error("the previous release has one document");
    const fault = store.fault?.(action, key);
    if (fault === "kill-before") { stop(); return undefined; }
    if (fault === "lost") return { error: "disk full" };
    if (action === "get") {
      const saved = previous && key !== "state" ? undefined : store.doc(key);
      return { value: saved ? { doc: saved, updatedAt: "" } : null };
    }
    const { revision: _revision, ...plain } = doc;
    const text = JSON.stringify(previous ? plain : doc);
    store.documents.set(key, text);
    store.writes.push({ key, bytes: text.length });
    if (fault === "kill-after") { stop(); return undefined; }
    return fault === "saved-error" ? { error: "core request timed out (15000ms)" } : { value: { ok: true } };
  };
  child.stdout.on("data", chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end >= 0 && !cut; end = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const reply = pending.get(message.id);
      if (reply) { pending.delete(message.id); reply(message.result); continue; }
      if (message.op === "emit") send({ id: message.id, result: { ok: true } });
      else if (message.op === "storage") {
        const result = storage(message.payload);
        if (result) send({ id: message.id, result });
      }
    }
  });
  const request = (op: string, payload: Doc = {}) => new Promise<Doc>(done => {
    if (dead) return done({ error: "process stopped" });
    const id = `k${++sequence}`;
    pending.set(id, done);
    send({ id, op, payload });
  });
  const plugin = {
    async call(operation: string, payload: Doc = {}): Promise<any> {
      const result = await request("call", { capability: CAP, operation, payload });
      if (result.error) throw new Error(result.error);
      return result.value;
    },
    /** Waits until the plugin has nothing left to write. */
    async settled(): Promise<void> {
      for (let still = 0, writes = -1; still < 3 && !dead; writes = store.writes.length) {
        await request("ping");
        still = writes === store.writes.length ? still + 1 : 0;
      }
    },
    async kill(): Promise<void> { stop(); await exited; },
    /** A normal stop of the server: it asks for one full document, then it ends the process with a signal. */
    async stop(): Promise<void> { await plugin.call("flush-watch"); await plugin.kill(); },
    get dead() { return dead; },
  };
  running.add(plugin);
  const mounted = await request("mount");
  if (mounted.error) { await plugin.kill(); throw new Error(mounted.error); }
  return plugin;
}
type Plugin = Awaited<ReturnType<typeof start>>;

const USERS = ["u1", "u2"];
const entry = (fileId: string, itemKey: string, extra: Doc = {}) => ({
  fileId, itemKey, versionId: fileId, title: `Title ${itemKey}`, kind: itemKey.startsWith("series-") ? "series" : "movie", libraryId: "lib",
  container: "mkv", videoCodec: "h264", audioCodec: "aac", audioTracks: [], subtitles: [], sizeBytes: 5, durationMs: DURATION, ...extra,
}) as unknown as LibraryEntry;
/** Two versions of each of three movies, then four episodes. */
const catalog = () => Array.from({ length: 10 }, (_, i) => entry(`f${i}`, i < 6 ? `movie-m${i >> 1}` : `series-s:S01E0${i}`));

/** What the server does at each start: it replaces the catalog, and requests set the viewer grants. */
async function serverStart(plugin: Plugin, entries: LibraryEntry[] = catalog()): Promise<void> {
  await plugin.call("restore-entries", { reset: true, final: true, entries });
  for (const userId of USERS) await plugin.call("set-viewer", { userId, libraries: ["lib"] });
  await plugin.settled();
}
const save = (plugin: Plugin, userId: string, fileId: string, positionMs: number) =>
  plugin.call("set-resume", { userId, fileId, positionMs, durationMs: DURATION, allowRewind: true });
const position = async (plugin: Plugin, userId: string, fileId: string): Promise<number | undefined> =>
  (await plugin.call("resume-point", { userId, fileId })).resumePoint?.positionMs;
/** Everything that a viewer can see: positions, history and watched marks, with their dates. */
async function view(plugin: Plugin): Promise<Doc> {
  const seen: Doc = {};
  for (const userId of USERS) {
    const { items, continueWatching } = await plugin.call("browse", { userId });
    const resumes: Doc = {};
    for (const item of items) resumes[item.fileId] = (await plugin.call("resume-point", { userId, fileId: item.fileId })).resumePoint;
    seen[userId] = { items, continueWatching, resumes, history: (await plugin.call("history", { userId })).history };
  }
  return seen;
}
const keys = (store: Store) => store.writes.map(write => write.key);

/** A server that runs, with one saved position (u1, f7 at 100 s) and one mark in the journal. */
async function withSavedPosition(entries = catalog()) {
  const store = new Store();
  const plugin = await start(store);
  await serverStart(plugin, entries);
  await save(plugin, "u1", "f7", 100_000);
  await plugin.call("set-watched", { userId: "u1", fileId: "f8", watched: true });
  await plugin.settled();
  store.writes = [];
  return { store, plugin };
}

describe("a position save", () => {
  it("writes only the changed watch records", async () => {
    const entries = Array.from({ length: 1500 }, (_, i) => entry(`f${i}`, `movie-m${i}`));
    const { store, plugin } = await withSavedPosition(entries);
    const full = store.documents.get("state")!;
    for (let i = 1; i <= 5; i++) { await save(plugin, "u1", "f20", i * 10_000); await plugin.settled(); }
    await plugin.call("set-watched", { userId: "u2", fileId: "f21", watched: true });
    await plugin.settled();
    expect(keys(store)).toEqual(Array(6).fill("watch-journal"));
    expect(store.documents.get("state")).toBe(full);
    expect(full.length).toBeGreaterThan(300_000);
    expect(Math.max(...store.writes.map(write => write.bytes))).toBeLessThan(2_500);
    const journal = store.doc("watch-journal")!;
    expect(journal.revision).toBe(JSON.parse(full).revision);
    expect(journal.resumes).toContainEqual(["u1:f20", expect.objectContaining({ userId: "u1", fileId: "f20", positionMs: 50_000 })]);
    expect(JSON.stringify(journal)).not.toContain("movie-m900");
  });

  it("is saved when its reply arrives, in the small and in the full document", async () => {
    const { store, plugin } = await withSavedPosition();
    // The order of the messages gives this: the write leaves the plugin before the reply.
    await save(plugin, "u1", "f7", 200_000);
    expect(store.documents.get("watch-journal")).toContain("200000");
    await plugin.call("register-scan-entry", entry("f11", "movie-m11") as unknown as Doc);
    await save(plugin, "u1", "f7", 300_000);
    expect(store.documents.get("state")).toContain("300000");
  });

  it("writes the full document when anything else changed", async () => {
    const { store, plugin } = await withSavedPosition();
    const saveAndList = async () => {
      store.writes = [];
      await save(plugin, "u1", "f7", 150_000);
      await plugin.settled();
      return keys(store);
    };
    // A scan row waits for its checkpoint. The next save of any kind stores it, as before.
    await plugin.call("register-scan-entry", entry("f11", "movie-m11") as unknown as Doc);
    await plugin.settled();
    expect(await saveAndList()).toEqual(["state"]);
    expect(store.doc("state")!.entries).toContainEqual(expect.objectContaining({ fileId: "f11" }));
    expect(await saveAndList()).toEqual(["watch-journal"]);

    const facts = entry("f7", "series-s:S01E07", { height: 2160 }) as unknown as Doc;
    await plugin.call("update-media-facts", facts);
    expect(await saveAndList()).toEqual(["state"]);
    expect(store.doc("state")!.entries).toContainEqual(expect.objectContaining({ fileId: "f7", height: 2160 }));
    // Each playback start sends the media facts again. The same facts change nothing.
    expect(await plugin.call("update-media-facts", facts)).toEqual({ updated: true });
    expect(await saveAndList()).toEqual(["watch-journal"]);

    const { policy } = await plugin.call("playback-policy");
    for (const [operation, payload] of [
      ["set-playback-policy", { ...policy, localBitrateKbps: 20_000 }],
      ["add-external-subtitle", { userId: "u1", fileId: "f7", lang: "eng", format: "srt", content: "text" }],
      ["set-viewer", { userId: "u2", libraries: ["lib", "more"] }],
      ["register-entry", entry("f12", "movie-m12")],
      ["remove-entry", { fileId: "f12" }],
    ] as Array<[string, Doc]>) {
      store.writes = [];
      await plugin.call(operation, payload);
      await plugin.settled();
      expect([operation, keys(store)]).toEqual([operation, ["state"]]);
      expect(await saveAndList()).toEqual(["watch-journal"]);
    }
  });

  it("saves the rows of a scan with the first position save, and a flush after it still has the later rows", async () => {
    const { store, plugin } = await withSavedPosition();
    for (let i = 20; i < 30; i++) await plugin.call("register-scan-entry", entry(`f${i}`, `movie-m${i}`) as unknown as Doc);
    await save(plugin, "u1", "f7", 150_000);
    await plugin.call("register-scan-entry", entry("f30", "movie-m30") as unknown as Doc);
    await plugin.settled();
    expect(keys(store)).toEqual(["state"]);
    await plugin.call("flush-scan");
    await plugin.settled();
    expect(keys(store)).toEqual(["state", "state"]);
    // A save that stored the last row leaves nothing for the flush at the end of the scan.
    await plugin.call("register-scan-entry", entry("f31", "movie-m31") as unknown as Doc);
    await save(plugin, "u1", "f7", 160_000);
    await plugin.call("flush-scan");
    await plugin.settled();
    expect(keys(store)).toEqual(["state", "state", "state"]);
    expect(store.doc("state")!.entries).toHaveLength(22);
  });

  it(`writes the full document when more than ${JOURNAL_LIMIT} records changed, and starts a new journal`, async () => {
    const entries = Array.from({ length: 200 }, (_, i) => entry(`f${i}`, `movie-m${i}`));
    const store = new Store();
    const plugin = await start(store);
    await serverStart(plugin, entries);
    store.writes = [];
    // Each title changes two records: its position and its history.
    for (let i = 0; i < JOURNAL_LIMIT / 2; i++) await save(plugin, "u1", `f${i}`, 1_000 + i);
    await plugin.settled();
    expect(new Set(keys(store))).toEqual(new Set(["watch-journal"]));
    store.writes = [];
    await save(plugin, "u1", "f150", 5_000);
    await save(plugin, "u1", "f151", 6_000);
    await plugin.settled();
    expect(keys(store)).toEqual(["state", "watch-journal"]);
    expect(store.doc("watch-journal")!.resumes.map((row: [string]) => row[0])).toEqual(["u1:f151"]);
    const before = await view(plugin);
    await plugin.kill();
    const next = await start(store);
    expect(await view(next)).toEqual(before);
  });
});

describe("a sudden stop", () => {
  it("costs a release without the journal at most the positions of one hour", async () => {
    const folder = mkdtempSync(join(tmpdir(), "tantalar-journal-clock-")), clock = join(folder, "ahead");
    folders.push(folder);
    writeFileSync(clock, "0");
    const store = new Store();
    const plugin = await start(store, { clock });
    await serverStart(plugin);
    const saveAt = async (minutes: number) => {
      writeFileSync(clock, String(minutes * 60_000));
      store.writes = [];
      await save(plugin, "u1", "f7", minutes * 1000);
      await plugin.settled();
      return keys(store);
    };
    expect(await saveAt(1)).toEqual(["watch-journal"]);
    expect(await saveAt(59)).toEqual(["watch-journal"]);
    expect(await saveAt(61)).toEqual(["state"]);
    expect(await saveAt(119)).toEqual(["watch-journal"]);
    await plugin.kill();
    const older = await start(store, { previous: true });
    expect(await position(older, "u1", "f7")).toBe(61_000);
  });

  it.each((["state", "watch-journal"] as const).flatMap(document =>
    (["kill-before", "kill-after"] as const).map(fault => ({ document, fault }))))(
    "keeps each earlier position: $fault the store has the $document document", async ({ document, fault }) => {
      const { store, plugin } = await withSavedPosition();
      const before = await view(plugin);
      // A scan row makes the next position save a full one.
      if (document === "state") await plugin.call("register-scan-entry", entry("f9", "series-s:S01E09") as unknown as Doc);
      if (document === "state") await plugin.call("register-scan-entry", entry("f11", "movie-m11") as unknown as Doc);
      store.failNext(fault, document);
      await expect(save(plugin, "u1", "f7", 200_000)).rejects.toThrow("process stopped");
      expect(plugin.dead).toBe(true);
      expect(store.fault).toBeUndefined();

      // First the plugin alone, as after a crash. Then a complete start of the server.
      for (const restart of ["plugin", "server"]) {
        const next = await start(store);
        if (restart === "server") await serverStart(next);
        expect(await position(next, "u1", "f7")).toBe(fault === "kill-after" ? 200_000 : 100_000);
        const after = await view(next);
        expect(after.u1.items.find((item: Doc) => item.fileId === "f8")).toEqual(before.u1.items.find((item: Doc) => item.fileId === "f8"));
        expect(after.u2).toMatchObject({ resumes: before.u2.resumes, history: before.u2.history });
        await next.kill();
      }
    });

  it("keeps the journal through repeated starts until a full document has its records", async () => {
    const { store, plugin } = await withSavedPosition();
    await plugin.kill();
    for (let i = 0; i < 3; i++) {
      const next = await start(store);
      expect(await position(next, "u1", "f7")).toBe(100_000);
      await next.kill();
    }
    expect(store.writes).toEqual([]);
    const next = await start(store);
    await save(next, "u1", "f6", 400_000);
    await next.settled();
    // A new process never extends the full document of another process.
    expect(keys(store)).toEqual(["state"]);
    expect(store.doc("state")!.resumes).toHaveLength(2);
    await next.kill();
  });

  it("restores a deleted position, a movie position with its new key, and a trimmed history", async () => {
    const { store, plugin } = await withSavedPosition([...catalog(), entry("solo", "movie-solo")]);
    await save(plugin, "u1", "solo", 300_000);
    for (let i = 0; i < 105; i++) await save(plugin, "u2", "f6", 1_000 * (i + 1));
    await plugin.settled();
    expect(store.doc("watch-journal")!.history.find((row: [string]) => row[0] === "u2:f6")[1]).toHaveLength(100);
    // One full document holds these records. The journal must then hold the removals.
    await plugin.call("register-entry", entry("solo-4k", "movie-solo") as unknown as Doc);
    await plugin.settled();
    store.writes = [];
    await save(plugin, "u1", "solo-4k", 310_000);
    await plugin.call("set-watched", { userId: "u1", fileId: "f7", watched: true });
    await plugin.settled();
    expect(keys(store)).toEqual(["watch-journal", "watch-journal"]);
    const journal = store.doc("watch-journal")!;
    expect(journal.resumes).toContainEqual(["u1:solo", null]);
    expect(journal.resumes).toContainEqual(["u1:f7", null]);
    expect(journal.history).toContainEqual(["u1:solo", null]);
    expect(store.doc("state")!.resumes).toContainEqual(expect.objectContaining({ fileId: "solo", positionMs: 300_000 }));
    const before = await view(plugin);
    await plugin.kill();
    const next = await start(store);
    expect(await view(next)).toEqual(before);
    // The next full document has no old key either.
    await next.stop();
    expect(store.doc("state")!.resumes.map((point: Doc) => point.itemKey ?? point.fileId).sort()).toEqual(["f6", "movie-solo"]);
    expect(store.doc("state")!.history.map((row: Doc) => row.key).sort()).toEqual(["u1:f7", "u1:movie:movie-solo", "u2:f6"]);
  });

  it("restores a mark that a renamed title moved, and an unwatched mark from the journal", async () => {
    const { store, plugin } = await withSavedPosition([entry("f7", "movie-old"), entry("f8", "movie-eight")]);
    await plugin.call("set-watched", { userId: "u1", fileId: "f7", watched: true });
    await plugin.call("register-entry", entry("f7", "movie-new") as unknown as Doc);
    await plugin.settled();
    expect(store.doc("state")!.watched.map((mark: Doc) => mark.identity).sort()).toEqual(["movie:movie-eight", "movie:movie-new"]);
    // The rename moves the mark in the same step as the catalog, so this waits for the scan checkpoint.
    await plugin.call("register-scan-entry", entry("f7", "movie-newest") as unknown as Doc);
    await save(plugin, "u2", "f8", 5_000);
    await plugin.settled();
    await plugin.call("set-watched", { userId: "u1", fileId: "f8", watched: false });
    await plugin.settled();
    expect(keys(store).at(-1)).toBe("watch-journal");
    const before = await view(plugin);
    await plugin.kill();
    const next = await start(store);
    expect(await view(next)).toEqual(before);
    expect(before.u1.items.map((item: Doc) => [item.itemKey, item.watched])).toEqual([["movie-newest", true], ["movie-eight", false]]);
  });

  it("keeps positions when the recorded video worker of the stopped plugin is cleaned up", async () => {
    const store = new Store();
    const config = { ffmpegCommand: process.execPath, ffmpegArgs: ["-e", "setInterval(() => {}, 1000)"], hangTimeoutMs: 60_000 };
    const plugin = await start(store, { config });
    await serverStart(plugin);
    const { sessionId } = await plugin.call("open-session", { userId: "u1", fileId: "f7" });
    await plugin.call("start-worker", { sessionId });
    await plugin.settled();
    expect(store.doc("state")!.workers).toHaveLength(1);
    await save(plugin, "u1", "f7", 250_000);
    await plugin.settled();
    expect(keys(store).at(-1)).toBe("watch-journal");
    await plugin.kill();
    const next = await start(store, { config });
    expect(store.doc("state")).toMatchObject({ workers: [], resumes: [expect.objectContaining({ positionMs: 250_000 })] });
    expect(await position(next, "u1", "f7")).toBe(250_000);
  });
});

describe("a failed write", () => {
  it.each((["state", "watch-journal"] as const).flatMap(document =>
    (["lost", "saved-error"] as const).map(fault => ({ document, fault }))))(
    "of the $document document ($fault) makes the next save a full one", async ({ document, fault }) => {
      const { store, plugin } = await withSavedPosition();
      if (document === "state") await plugin.call("register-scan-entry", entry("f11", "movie-m11") as unknown as Doc);
      store.failNext(fault, document);
      expect(await save(plugin, "u1", "f7", 200_000)).toMatchObject({ accepted: true });
      await plugin.settled();
      expect(store.fault).toBeUndefined();

      // A stop now: the position is the old or the new one, and nothing else is missing.
      const interrupted = new Store();
      interrupted.documents = new Map(store.documents);
      const other = await start(interrupted);
      expect(await position(other, "u1", "f7")).toBe(fault === "lost" ? 100_000 : 200_000);
      expect((await view(other)).u1.items.find((item: Doc) => item.fileId === "f8")).toMatchObject({ watched: true });
      await other.kill();

      store.writes = [];
      await save(plugin, "u2", "f6", 400_000);
      await save(plugin, "u2", "f6", 410_000);
      await plugin.settled();
      expect(keys(store)).toEqual(["state", "watch-journal"]);
      const before = await view(plugin);
      expect(before.u1.resumes.f7.positionMs).toBe(200_000);
      await plugin.kill();
      const next = await start(store);
      expect(await view(next)).toEqual(before);
    });

  it("is repeated at a clean stop", async () => {
    const { store, plugin } = await withSavedPosition();
    store.failNext("lost");
    await save(plugin, "u1", "f7", 200_000);
    await plugin.stop();
    expect(store.doc("state")!.resumes).toContainEqual(expect.objectContaining({ positionMs: 200_000 }));
  });

  it("does not hide a change that arrives during a full write", async () => {
    const { store, plugin } = await withSavedPosition();
    // The scan row starts a full write. The policy and the second position change before its answer.
    await plugin.call("register-scan-entry", entry("f11", "movie-m11") as unknown as Doc);
    const { policy } = await plugin.call("playback-policy");
    await Promise.all([
      save(plugin, "u1", "f7", 200_000),
      save(plugin, "u2", "f7", 300_000),
      plugin.call("register-scan-entry", entry("f12", "movie-m12") as unknown as Doc),
      save(plugin, "u2", "f6", 310_000),
      plugin.call("set-playback-policy", { ...policy, localBitrateKbps: 20_000 }),
      save(plugin, "u1", "f6", 210_000),
    ]);
    await plugin.settled();
    const before = await view(plugin);
    await plugin.kill();
    const next = await start(store);
    expect(await view(next)).toEqual(before);
    expect(before.u1.resumes).toMatchObject({ f7: { positionMs: 200_000 }, f6: { positionMs: 210_000 } });
    expect(before.u2.resumes).toMatchObject({ f7: { positionMs: 300_000 }, f6: { positionMs: 310_000 } });
    expect(store.doc("state")).toMatchObject({ playbackPolicy: { localBitrateKbps: 20_000 } });
    expect(store.doc("state")!.entries).toHaveLength(12);
  });
});

describe("a start", () => {
  it.each(["state", "watch-journal"])("stops when the first read of the %s document fails", async document => {
    const { store, plugin } = await withSavedPosition();
    await plugin.kill();
    const saved = new Map(store.documents);
    store.fault = (action, key) => action === "get" && key === document ? "lost" : undefined;
    await expect(start(store)).rejects.toThrow("disk full");
    expect(store.documents).toEqual(saved);
    store.fault = undefined;
    expect(await position(await start(store), "u1", "f7")).toBe(100_000);
  });

  it("uses the journal when the saved playback policy is no longer valid", async () => {
    const { store, plugin } = await withSavedPosition();
    await plugin.kill();
    store.documents.set("state", JSON.stringify({ ...store.doc("state"), playbackPolicy: { maxConcurrentTranscodes: -1 } }));
    const next = await start(store);
    expect(await position(next, "u1", "f7")).toBe(100_000);
    expect((await next.call("playback-policy")).policy.maxConcurrentTranscodes).toBe(2);
  });

  it("ignores a journal of another full document", async () => {
    const { store, plugin } = await withSavedPosition();
    const oldJournal = store.documents.get("watch-journal")!;
    await save(plugin, "u1", "f7", 500_000);
    await plugin.stop();
    // A journal from an older run beside a newer full document.
    store.documents.set("watch-journal", oldJournal);
    const next = await start(store);
    expect(await position(next, "u1", "f7")).toBe(500_000);
    await next.kill();
    // A journal without a full document, and a full document without a revision.
    const alone = new Store();
    alone.documents.set("watch-journal", oldJournal);
    expect((await (await start(alone)).call("history", { userId: "u1" })).history).toEqual([]);
    const { revision: _revision, ...plain } = store.doc("state")!;
    const { revision: _other, ...unnamed } = JSON.parse(oldJournal);
    alone.documents = new Map([["state", JSON.stringify(plain)], ["watch-journal", JSON.stringify(unnamed)]]);
    expect(await position(await start(alone), "u1", "f7")).toBe(500_000);
  });

  it("continues from a restored backup, and never adds a later journal to it", async () => {
    const { store, plugin } = await withSavedPosition();
    // A backup copies the complete database, so it has both documents of one moment.
    const backup = new Map(store.documents);
    await save(plugin, "u1", "f7", 500_000);
    await plugin.call("register-entry", entry("f12", "movie-m12") as unknown as Doc);
    await save(plugin, "u1", "f7", 600_000);
    await plugin.settled();
    await plugin.kill();
    store.documents = backup;
    const next = await start(store);
    expect(await position(next, "u1", "f7")).toBe(100_000);
    await serverStart(next);
    await save(next, "u1", "f7", 110_000);
    await next.settled();
    await next.kill();
    expect(await position(await start(store), "u1", "f7")).toBe(110_000);
  });

  it("reads and writes only full documents with a legacy state file", async () => {
    const { store, plugin } = await withSavedPosition();
    await plugin.kill();
    const folder = mkdtempSync(join(tmpdir(), "tantalar-state-file-"));
    folders.push(folder);
    const config = { stateFile: join(folder, "state.json") };
    const next = await start(store, { config });
    expect(await position(next, "u1", "f7")).toBe(100_000);
    await save(next, "u1", "f7", 200_000);
    await save(next, "u1", "f7", 210_000);
    await next.settled();
    expect(keys(store)).toEqual(["state", "state"]);
    await next.kill();
    // Without the database, the file still has the newest position.
    expect(await position(await start(new Store(), { config }), "u1", "f7")).toBe(210_000);
  });
});

describe("an update of the plugin", () => {
  it("keeps the later positions when the old process still writes after the start of the new one", async () => {
    const { store, plugin: old } = await withSavedPosition();
    // The record of a transcode worker: the new process removes it at its start and writes a full document.
    store.documents.set("state", JSON.stringify({ ...store.doc("state"), workers: [{ sessionId: "s1", pid: 0 }] }));
    store.writes.length = 0;
    const next = await start(store);
    await old.call("register-entry", entry("f12", "movie-m12") as unknown as Doc);
    await old.settled();
    expect(keys(store)).toEqual(["state", "state"]);
    await old.kill();
    await save(next, "u1", "f7", 500_000);
    await save(next, "u1", "f7", 510_000);
    await next.settled();
    expect(keys(store).at(-1)).toBe("watch-journal");
    await next.kill();
    expect(await position(await start(store), "u1", "f7")).toBe(510_000);
  });
});

describe("the previous release", () => {
  it("finds one full document after a normal stop, also when this process saved nothing itself", async () => {
    const { store, plugin } = await withSavedPosition();
    await plugin.kill();
    await (await start(store)).stop();
    expect(keys(store)).toEqual(["state"]);
    expect(await position(await start(store, { previous: true }), "u1", "f7")).toBe(100_000);
    // Nothing changed after that document, so the next stop writes nothing.
    await (await start(store)).stop();
    expect(keys(store)).toEqual(["state"]);
  });

  it("finds one full document after the server asks for it, also when the last write failed", async () => {
    const { store, plugin } = await withSavedPosition();
    store.writes.length = 0;
    expect(await plugin.call("flush-watch")).toEqual({ flushed: true });
    expect(keys(store)).toEqual(["state"]);
    // Everything is saved, so a second request writes nothing.
    expect(await plugin.call("flush-watch")).toEqual({ flushed: true });
    expect(keys(store)).toEqual(["state"]);
    store.failNext("lost");
    await save(plugin, "u1", "f7", 222_000);
    await plugin.settled();
    store.failNext("lost");
    expect(await plugin.call("flush-watch")).toEqual({ flushed: false });
    expect(keys(store)).toEqual(["state"]);
    expect(await plugin.call("flush-watch")).toEqual({ flushed: true });
    await plugin.kill();
    expect(await position(await start(store, { previous: true }), "u1", "f7")).toBe(222_000);
  });

  it("reads everything after a normal stop, and its own writes make the old journal invalid", async () => {
    const { store, plugin } = await withSavedPosition();
    await save(plugin, "u1", "f6", 600_000);
    const before = await view(plugin);
    await plugin.stop();
    expect(keys(store).at(-1)).toBe("state");

    const old = await start(store, { previous: true });
    await serverStart(old);
    expect(await view(old)).toEqual(before);
    await save(old, "u1", "f6", 650_000);
    await old.call("set-watched", { userId: "u1", fileId: "f8", watched: false });
    await old.settled();
    const changed = await view(old);
    await old.kill();
    expect(store.doc("state")).not.toHaveProperty("revision");
    expect(store.documents.has("watch-journal")).toBe(true);

    const next = await start(store);
    expect(await view(next)).toEqual(changed);
    await serverStart(next);
    expect(await view(next)).toEqual(changed);
    expect(await position(next, "u1", "f6")).toBe(650_000);
  });

  it("misses the positions in the journal after a stop without a full document, and its first write drops them", async () => {
    const { store, plugin } = await withSavedPosition();
    await plugin.call("register-entry", entry("f12", "movie-m12") as unknown as Doc);
    await save(plugin, "u1", "f7", 200_000);
    await save(plugin, "u1", "f6", 600_000);
    await plugin.settled();
    await plugin.kill();

    const old = await start(store, { previous: true });
    // It has everything up to the last full document, and nothing after it.
    expect(await position(old, "u1", "f7")).toBe(100_000);
    expect(await position(old, "u1", "f6")).toBeUndefined();
    await old.kill();
    // It wrote nothing yet, so this release still has both positions.
    let next = await start(store);
    expect(await position(next, "u1", "f7")).toBe(200_000);
    expect(await position(next, "u1", "f6")).toBe(600_000);
    await next.kill();

    const again = await start(store, { previous: true });
    await serverStart(again);
    await again.kill();
    next = await start(store);
    expect(await position(next, "u1", "f7")).toBe(100_000);
    expect(await position(next, "u1", "f6")).toBeUndefined();
  });
});

describe("random steps", () => {
  it("never lose a saved step through failed writes, sudden stops and version changes", async () => {
    let seed = Number(process.env["WATCH_JOURNAL_SEED"] ?? 20261225);
    const steps = Number(process.env["WATCH_JOURNAL_STEPS"] ?? 300);
    const random = (limit: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % limit;
    };
    const store = new Store();
    let entries = catalog();
    let previous = false;
    let plugin = await start(store);
    await serverStart(plugin, entries);
    const seen = { kills: 0, changes: 0, faults: 0, journalAtKill: 0 };
    /** The views that a stop can leave: the last saved one, and each later one whose write failed or has no answer. */
    let allowed = [await view(plugin)];
    let writes = store.writes.length;
    const record = async () => {
      await plugin.settled();
      const now = await view(plugin);
      allowed = store.fault === undefined && store.writes.length > writes && !failed ? [now] : [...allowed, now];
      writes = store.writes.length;
    };
    let failed = false;
    const restart = async (label: string) => {
      const expected = allowed;
      plugin = await start(store, { previous });
      const alone = await view(plugin);
      expect(expected, label).toContainEqual(alone);
      await serverStart(plugin, entries);
      expect(await view(plugin), label).toEqual(alone);
      allowed = [alone];
      writes = store.writes.length;
    };
    for (let step = 0; step < steps; step++) {
      const userId = USERS[random(2)]!, index = random(entries.length), { fileId } = entries[index]!;
      const kind = random(24);
      failed = false;
      if (kind >= 21) {
        // One of the two answers of a failed write, for the next write of either document.
        const fault: Fault = random(2) ? "lost" : "saved-error";
        store.fault = action => {
          if (action !== "put") return undefined;
          store.fault = undefined;
          failed = true;
          seen.faults++;
          return fault;
        };
        await save(plugin, userId, fileId, 1_000 + step);
      } else if (kind < 11) {
        await save(plugin, userId, fileId, random(5) === 0 ? 990_000 : random(9) === 0 ? 0 : random(900_000));
      } else if (kind < 15) {
        await plugin.call("set-watched", { userId, fileId, watched: random(2) === 0 });
      } else if (kind < 17) {
        // A rename, sometimes as an unfinished scan. The save after it must store the row too.
        const renamed = entry(fileId, random(2) ? `movie-m${random(5)}` : `series-s:S01E0${random(9)}`);
        entries[index] = renamed;
        await plugin.call(random(2) ? "register-entry" : "register-scan-entry", renamed as unknown as Doc);
        await save(plugin, userId, fileId, 2_000 + step);
      } else if (kind === 17) {
        await plugin.call("remove-entry", { fileId });
        const [moved] = entries.splice(index, 1);
        entries = [...entries, moved!];
        await plugin.call("register-entry", moved as unknown as Doc);
      } else if (kind === 18) {
        // Two saves at the same time, then a clean stop and a change of the version.
        await Promise.all([save(plugin, "u1", fileId, 3_000 + step), save(plugin, "u2", fileId, 4_000 + step)]);
        await record();
        const last = await view(plugin);
        await plugin.stop();
        allowed = [last];
        previous = !previous;
        seen.changes++;
        await restart(`clean stop at step ${step}`);
        continue;
      } else {
        if (!previous && store.doc("watch-journal")?.revision === store.doc("state")!.revision) seen.journalAtKill++;
        await plugin.kill();
        seen.kills++;
        await restart(`kill at step ${step}`);
        continue;
      }
      await record();
    }
    expect(seen.kills).toBeGreaterThan(steps / 30);
    expect(seen.changes).toBeGreaterThan(steps / 60);
    expect(seen.faults).toBeGreaterThan(steps / 30);
    expect(seen.journalAtKill).toBeGreaterThan(steps / 60);
  }, 60_000);
});
