import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryNntpEngine,
  MemoryPar2Repairer,
  MemoryUnpacker,
  crc32,
  type NntpArticle,
  type NntpServerConfig,
  type NntpTransport,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function server(name: string, maxConnections: number, priority = 0): NntpServerConfig {
  return { name, host: `${name}.fixture.invalid`, port: 563, tls: true, priority, maxConnections };
}

/** Synthetic movie split into small segments with per-part CRCs. */
function fixture(segments: number, segmentBytes = 4096) {
  const root = mkdtempSync(join(tmpdir(), "tantalar-nntp-concurrency-"));
  roots.push(root);
  const payload = randomBytes(segments * segmentBytes);
  const articles = new Map<string, string>();
  const ids: string[] = [];
  const xml = Array.from({ length: segments }, (_, n) => {
    const chunk = payload.subarray(n * segmentBytes, (n + 1) * segmentBytes);
    const id = `seg-${n + 1}@fixture.invalid`;
    ids.push(id);
    const tail = n === segments - 1 ? ` crc32=${crc32(payload)}` : "";
    articles.set(id, encodeYenc(chunk, "movie.mkv", n + 1, segments).replace(`crc32=${crc32(chunk)}`, `pcrc32=${crc32(chunk)}${tail}`));
    return `<segment number="${n + 1}" bytes="${chunk.length}">${id}</segment>`;
  }).join("");
  const nzbPath = join(root, "movie.nzb");
  writeFileSync(nzbPath, `<nzb><file subject="movie.mkv"><segments>${xml}</segments></file></nzb>`);
  return { root, payload, articles, ids, nzbPath, downloadPath: join(root, "download") };
}

/** Transport with per-article delay that records simultaneous requests. */
class TimedTransport implements NntpTransport {
  inFlight = 0;
  peak = 0;
  readonly requested: string[] = [];
  readonly failures = new Map<string, Error & { code?: string }>();
  readonly gates = new Map<string, Promise<void>>();

  constructor(private readonly articles: ReadonlyMap<string, string>, private readonly delayFor: (id: string) => number) {}

  async connect(): Promise<void> {}

  async article(messageId: string): Promise<NntpArticle> {
    this.requested.push(messageId);
    this.inFlight += 1;
    this.peak = Math.max(this.peak, this.inFlight);
    try {
      await this.gates.get(messageId);
      await new Promise(done => setTimeout(done, this.delayFor(messageId)));
      const failure = this.failures.get(messageId);
      if (failure) throw failure;
      const body = this.articles.get(messageId);
      if (body === undefined) throw Object.assign(new Error("missing"), { code: "ARTICLE_MISSING" });
      return { messageId, body };
    } finally {
      this.inFlight -= 1;
    }
  }

  async close(): Promise<void> {}
}

/** One group of articles for each call of `advance`. */
function engineFor(servers: NntpServerConfig[], transports: NntpTransport[], passMs?: number) {
  return new MemoryNntpEngine({
    passMs: passMs ?? 0,
    servers,
    transports,
    repairer: new MemoryPar2Repairer(new Map()),
    unpacker: new MemoryUnpacker(new Map()),
  });
}

it("fetches up to the primary connection count at once and writes segments in order", async () => {
  const f = fixture(10);
  // Later segments answer first, so out-of-order completion is exercised.
  const transport = new TimedTransport(f.articles, id => 40 - Number(id.match(/\d+/)![0]) * 3);
  const engine = engineFor([server("primary", 4)], [transport]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });

  await engine.advance(job.id);
  expect(transport.peak).toBe(4);
  expect(engine.snapshot(job.id)).toMatchObject({ cursor: 4, segmentsDone: 4, receivedBytes: 4 * 4096 });
  expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload.subarray(0, 4 * 4096));

  await engine.advance(job.id);
  await engine.advance(job.id);
  expect(transport.peak).toBe(4);
  expect(engine.get(job.id)?.state).toBe("completed");
  expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
  expect(transport.requested).toEqual(f.ids);
  await engine.close();
});

it("keeps one request per pass when the provider allows one connection", async () => {
  const f = fixture(3);
  const transport = new TimedTransport(f.articles, () => 1);
  const engine = engineFor([server("primary", 1)], [transport]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });
  await engine.advance(job.id);
  expect(transport.peak).toBe(1);
  expect(engine.snapshot(job.id).cursor).toBe(1);
  await engine.close();
});

it("writes only the segments before a provider failure and records the failure", async () => {
  const f = fixture(6);
  const transport = new TimedTransport(f.articles, id => (id === f.ids[2] ? 20 : 1));
  transport.failures.set(f.ids[2]!, Object.assign(new Error("authentication failed"), { code: "NNTP_AUTH_FAILED" }));
  const engine = engineFor([server("primary", 6)], [transport]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });

  await engine.advance(job.id);
  const state = engine.get(job.id)!;
  expect(state.state).toBe("failed");
  expect(state.failureReason).toMatch(/NNTP server primary failed: authentication failed/);
  expect(engine.snapshot(job.id)).toMatchObject({ cursor: 2, segmentsDone: 2, receivedBytes: 2 * 4096 });
  expect(statSync(join(f.downloadPath, "movie.mkv")).size).toBe(2 * 4096);
  // All fetches of the pass settled before advance returned.
  expect(transport.inFlight).toBe(0);
  await engine.close();
});

it("falls back per segment in order and keeps the fill-server warning", async () => {
  const f = fixture(4);
  const primaryArticles = new Map(f.articles);
  primaryArticles.delete(f.ids[1]!);
  const primary = new TimedTransport(primaryArticles, () => 1);
  const fill = new TimedTransport(f.articles, () => 5);
  const engine = engineFor([server("primary", 4), server("fill", 1, 1)], [primary, fill]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });
  await engine.advance(job.id);
  expect(engine.get(job.id)?.state).toBe("completed");
  expect(fill.requested).toEqual([f.ids[1]]);
  expect(engine.get(job.id)?.warnings).toContain('segment 2 of "movie.mkv" missing on server primary; falling back');
  expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
  await engine.close();
});

it("pauses mid-pass without writing later segments, then resumes after a restart with exact bytes", async () => {
  const f = fixture(8);
  const transport = new TimedTransport(f.articles, () => 1);
  let release!: () => void;
  transport.gates.set(f.ids[1]!, new Promise<void>(done => { release = done; }));
  const servers = [server("primary", 4)];
  const engine = engineFor(servers, [transport]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });

  const pass = engine.advance(job.id);
  await expect.poll(() => engine.snapshot(job.id).cursor).toBe(1);
  engine.pause(job.id);
  release();
  await pass;
  expect(transport.inFlight).toBe(0);
  const resume = engine.snapshot(job.id);
  expect(resume).toMatchObject({ paused: true, cursor: 1, segmentsDone: 1, receivedBytes: 4096 });
  expect(statSync(join(f.downloadPath, "movie.mkv")).size).toBe(4096);
  await engine.close();

  // Restart from the persisted checkpoint; extra bytes on disk are truncated.
  writeFileSync(join(f.downloadPath, "movie.mkv"), Buffer.concat([f.payload.subarray(0, 4096), Buffer.from("partial")]));
  const restarted = engineFor(servers, [new TimedTransport(f.articles, () => 1)]);
  const again = await restarted.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath, resume });
  expect(restarted.get(again.id)?.state).toBe("paused");
  restarted.resume(again.id);
  for (let i = 0; i < 3 && restarted.get(again.id)?.state !== "completed"; i++) await restarted.advance(again.id);
  expect(restarted.get(again.id)?.state).toBe("completed");
  expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
  await restarted.close();
});

it("cancels a pass on removal and deletes the partial output after fetches settle", async () => {
  const f = fixture(4);
  const transport = new TimedTransport(f.articles, () => 1);
  let release!: () => void;
  transport.gates.set(f.ids[1]!, new Promise<void>(done => { release = done; }));
  const engine = engineFor([server("primary", 4)], [transport]);
  const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });
  const pass = engine.advance(job.id);
  await expect.poll(() => engine.snapshot(job.id).cursor).toBe(1);
  expect(statSync(join(f.downloadPath, "movie.mkv")).size).toBe(4096);
  writeFileSync(join(f.downloadPath, "notes.txt"), "a file of the person");
  const removal = engine.remove(job.id, { keepFiles: false });
  release();
  await removal;
  await pass;
  expect(transport.inFlight).toBe(0);
  expect(engine.get(job.id)).toBeUndefined();
  expect(existsSync(join(f.downloadPath, "movie.mkv"))).toBe(false);
  expect(existsSync(join(f.downloadPath, "notes.txt"))).toBe(true);
  await engine.close();
});

describe("a pass of a longer download", () => {
  const gate = () => { let open!: () => void; const wait = new Promise<void>(done => { open = done; }); return { wait, open }; };
  const settle = () => new Promise(done => setTimeout(done, 60));
  const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(done => setTimeout(done, 10)); expect(check()).toBe(true); };
  const start = async (f: ReturnType<typeof fixture>, transport: TimedTransport, connections: number, passMs = 5_000) => {
    const engine = engineFor([server("primary", connections)], [transport], passMs);
    return { engine, job: await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath }) };
  };

  it("keeps the other connections busy while one article is slow, and writes in order", async () => {
    const f = fixture(40);
    const slow = gate();
    const transport = new TimedTransport(f.articles, () => 1);
    transport.gates.set(f.ids[2]!, slow.wait);
    const { engine, job } = await start(f, transport, 4);
    const pass = engine.advance(job.id);
    await settle();
    expect(transport.requested.slice(0, 40)).toEqual(f.ids);
    expect(engine.snapshot(job.id)).toMatchObject({ cursor: 2, receivedBytes: 2 * 4096 });
    slow.open();
    await pass;
    expect(transport.peak).toBe(4);
    expect(engine.get(job.id)?.state).toBe("completed");
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    await engine.close();
  });

  it("asks a free connection for the article that holds up the others, and takes the first answer", async () => {
    const f = fixture(40);
    const never = gate();
    const transport = new TimedTransport(f.articles, () => 1);
    transport.gates.set(f.ids[2]!, never.wait);
    const { engine, job } = await start(f, transport, 4, 1_000);
    const pass = engine.advance(job.id);
    await settle();
    // Only the first request hangs, as on a dead connection.
    transport.gates.delete(f.ids[2]!);
    await pass;
    expect(transport.requested).toEqual([...f.ids, f.ids[2]]);
    expect(engine.get(job.id)).toMatchObject({ state: "completed", warnings: [] });
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    expect(transport.inFlight).toBe(1);
    never.open();
    await settle();
    expect(transport.inFlight).toBe(0);
    expect(engine.snapshot(job.id)).toMatchObject({ cursor: 40, receivedBytes: 40 * 4096 });
    await engine.close();
  });

  it("waits for the slow article when the second request does not find it", async () => {
    const f = fixture(12);
    const slow = gate();
    const transport = new TimedTransport(f.articles, () => 1);
    transport.gates.set(f.ids[2]!, slow.wait);
    const { engine, job } = await start(f, transport, 4, 1_000);
    const pass = engine.advance(job.id);
    await settle();
    transport.gates.delete(f.ids[2]!);
    transport.failures.set(f.ids[2]!, Object.assign(new Error("no such article"), { code: "ARTICLE_MISSING" }));
    await until(() => transport.requested.length === 13 && transport.inFlight === 1);
    // There is no third request.
    await new Promise(done => setTimeout(done, 250));
    expect(transport.requested).toHaveLength(13);
    expect(engine.snapshot(job.id).cursor).toBe(2);
    transport.failures.clear();
    slow.open();
    await pass;
    expect(engine.get(job.id)?.state).toBe("completed");
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    await engine.close();
  });

  it("holds at most 64 MiB of articles that wait for a slow one", async () => {
    const f = fixture(20);
    writeFileSync(f.nzbPath, readFileSync(f.nzbPath, "utf8").replaceAll('bytes="4096"', `bytes="${16 * 1024 * 1024}"`));
    const slow = gate();
    const transport = new TimedTransport(f.articles, () => 1);
    transport.gates.set(f.ids[0]!, slow.wait);
    const { engine, job } = await start(f, transport, 8);
    const pass = engine.advance(job.id);
    await settle();
    expect(transport.requested.slice(0, 4)).toEqual(f.ids.slice(0, 4));
    expect(transport.requested.slice(4)).toEqual(f.ids.slice(0, transport.requested.length - 4)); // At most the second request.
    transport.peak = 0;
    slow.open();
    await pass;
    // Each written article makes place for the next one.
    expect(transport.peak).toBe(4);
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    await engine.close();
  });

  it("ends after its time with all requests answered, so the progress can be saved", async () => {
    const f = fixture(40);
    const transport = new TimedTransport(f.articles, () => 20);
    const { engine, job } = await start(f, transport, 2, 100);
    await engine.advance(job.id);
    const { cursor, receivedBytes } = engine.snapshot(job.id);
    expect(cursor).toBeGreaterThan(2);
    expect(cursor).toBeLessThan(40);
    expect(transport.inFlight).toBe(0);
    expect(transport.requested).toHaveLength(cursor);
    expect(statSync(join(f.downloadPath, "movie.mkv")).size).toBe(receivedBytes);
    await engine.close();
  });

  it("stops at once on pause, and continues with the same file", async () => {
    const f = fixture(40);
    const transport = new TimedTransport(f.articles, () => 10);
    const { engine, job } = await start(f, transport, 2);
    const pass = engine.advance(job.id);
    await settle();
    engine.pause(job.id);
    const asked = transport.requested.length;
    await pass;
    expect(asked).toBeLessThan(40);
    expect(transport.requested).toHaveLength(asked);
    expect(statSync(join(f.downloadPath, "movie.mkv")).size).toBe(engine.snapshot(job.id).receivedBytes);
    engine.resume(job.id);
    await engine.advance(job.id);
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    await engine.close();
  });

  it("asks for nothing more after a server error", async () => {
    const f = fixture(40);
    const transport = new TimedTransport(f.articles, id => (id === f.ids[1] ? 5 : id === f.ids[3] ? 60 : 30));
    transport.failures.set(f.ids[1]!, Object.assign(new Error("authentication failed"), { code: "NNTP_AUTH_FAILED" }));
    const { engine, job } = await start(f, transport, 4);
    await engine.advance(job.id);
    expect(engine.get(job.id)?.state).toBe("failed");
    expect(transport.requested).toEqual(f.ids.slice(0, 4));
    expect(transport.inFlight).toBe(0);
    expect(engine.snapshot(job.id).cursor).toBe(1);
    await engine.close();
  });

  it("does not ask again for the articles after an optional file that is missing", async () => {
    const f = fixture(10);
    writeFileSync(f.nzbPath, readFileSync(f.nzbPath, "utf8").replace("<nzb>",
      `<nzb><file subject="notes.nfo"><segments>${Array.from({ length: 40 }, (_, n) => `<segment number="${n + 1}" bytes="100">gone-${n + 1}@fixture.invalid</segment>`).join("")}</segments></file>`));
    const transport = new TimedTransport(f.articles, () => 5);
    const { engine, job } = await start(f, transport, 4);
    await engine.advance(job.id);
    expect(engine.get(job.id)).toMatchObject({ state: "completed", warnings: expect.arrayContaining([expect.stringMatching(/Optional file is unavailable.*notes\.nfo/)]) });
    expect(engine.snapshot(job.id)).toMatchObject({ cursor: 50, segmentsDone: 50 });
    expect(transport.requested.filter(id => id.startsWith("seg-"))).toEqual(f.ids);
    expect(transport.requested.length).toBeLessThan(30);
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    expect(existsSync(join(f.downloadPath, "notes.nfo"))).toBe(false);
    await engine.close();
  });

  it("does not leave the main server when the slower of two requests fails later", async () => {
    const f = fixture(40);
    const dead = gate(), rest = gate();
    const primary = new TimedTransport(f.articles, () => 1), fill = new TimedTransport(f.articles, () => 1);
    primary.gates.set(f.ids[2]!, dead.wait);
    primary.gates.set(f.ids[30]!, rest.wait);
    const engine = engineFor([server("primary", 4), server("fill", 4, 1)], [primary, fill], 5_000);
    const job = await engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath });
    const pass = engine.advance(job.id);
    await settle();
    primary.gates.delete(f.ids[2]!);
    await until(() => engine.snapshot(job.id).cursor === 30);
    // The first request ends now, as on a dead connection after its time limit.
    primary.failures.set(f.ids[2]!, Object.assign(new Error("timed out"), { code: "NNTP_RESPONSE_TIMEOUT" }));
    dead.open();
    await settle();
    rest.open();
    await pass;
    expect(engine.get(job.id)).toMatchObject({ state: "completed", warnings: [] });
    expect(fill.requested).toEqual([]);
    expect(readFileSync(join(f.downloadPath, "movie.mkv"))).toEqual(f.payload);
    await engine.close();
  });

  it("keeps an optional file that it leaves out until the end of the pass, for a restart", async () => {
    const f = fixture(10);
    const cover = randomBytes(200);
    writeFileSync(f.nzbPath, readFileSync(f.nzbPath, "utf8").replace("<nzb>",
      `<nzb><file subject="notes.nfo"><segments>${[1, 2, 3].map(n => `<segment number="${n}" bytes="100">note-${n}@fixture.invalid</segment>`).join("")}</segments></file>`));
    for (const n of [1, 2]) {
      const part = cover.subarray((n - 1) * 100, n * 100);
      f.articles.set(`note-${n}@fixture.invalid`, encodeYenc(part, "notes.nfo", n, 3).replace(`crc32=${crc32(part)}`, `pcrc32=${crc32(part)}`));
    }
    const transport = new TimedTransport(f.articles, () => 1);
    const { engine, job } = await start(f, transport, 2, 0);
    await engine.advance(job.id);
    const saved = engine.snapshot(job.id);
    expect(saved).toMatchObject({ cursor: 2, receivedBytes: 200 });
    await engine.close();
    const next = new TimedTransport(f.articles, () => 1), film = gate();
    next.gates.set(f.ids[4]!, film.wait);
    const second = engineFor([server("primary", 2)], [next], 5_000);
    const add = (engine: MemoryNntpEngine) => engine.add({ sourceKind: "nzb-path", sourcePath: f.nzbPath, downloadPath: f.downloadPath, resume: saved });
    const resumed = await add(second);
    const pass = second.advance(resumed.id);
    await until(() => second.snapshot(resumed.id).cursor === 7);
    // A server that stops now starts again from the saved state.
    const third = engineFor([server("primary", 2)], [new TimedTransport(f.articles, () => 1)]);
    await expect(add(third)).resolves.toMatchObject({ id: expect.any(String) });
    film.open();
    await pass;
    expect(second.get(resumed.id)?.state).toBe("completed");
    expect(existsSync(join(f.downloadPath, "notes.nfo"))).toBe(false);
    await second.close();
    await third.close();
  });

  it.runIf(process.platform === "linux")("keeps only the current file open", async () => {
    const f = fixture(1);
    const files = Array.from({ length: 60 }, (_, n) => ({ name: `disc.r${String(n).padStart(2, "0")}`, data: randomBytes(100) }));
    writeFileSync(f.nzbPath, `<nzb>${files.map(({ name }, n) => `<file subject="${name}"><segments><segment number="1" bytes="100">part-${n}@fixture.invalid</segment></segments></file>`).join("")}</nzb>`);
    files.forEach(({ name, data }, n) => f.articles.set(`part-${n}@fixture.invalid`, encodeYenc(data, name)));
    const transport = new TimedTransport(f.articles, () => 1), last = gate();
    transport.gates.set("part-59@fixture.invalid", last.wait);
    const { engine, job } = await start(f, transport, 4);
    const pass = engine.advance(job.id);
    await until(() => engine.snapshot(job.id).cursor === 59);
    const open = readdirSync("/proc/self/fd").filter(fd => {
      try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(f.downloadPath); } catch { return false; }
    });
    expect(open.length).toBeLessThanOrEqual(1);
    last.open();
    await pass;
    await engine.close();
  });
});
