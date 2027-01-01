/**
 * The scheduled search from the wanted list to the download queue, while an indexer allows few requests.
 * The scheduler, the search, the saved allowance, the queue and the movie and series plugins are the real code.
 * Only the clock, the answers of the indexer and the download client are fakes.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadJobStore, PluginDocumentStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { autoSearchManaged, runAutomaticAcquisition, searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { CONFIGURED_INDEXERS, IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void>; unmount(ctx: unknown): unknown; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));

const MOVIES = "dev.tantalar.capability.automation.movies";
const SERIES = "dev.tantalar.capability.automation.series";
const CLIENT = "dev.tantalar.plugin.usenet-native";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 5, 1, 12);
const PER_HOUR = 20;

const day = (days: number) => new Date(Date.now() + days * 24 * HOUR).toISOString().slice(0, 10);
const count = (length: number) => Array.from({ length }, (_, index) => index + 1);
const two = (value: number) => String(value).padStart(2, "0");
const aired = (season: number, episodes: number) => count(episodes).map(episode => ({ season, episode, airDate: "2015-03-01" }));

describe("the scheduled search with an indexer that allows few requests", () => {
  let path: string, db: Kysely<Db>, container: ServiceContainer, scheduler: Scheduler, indexers: IndexerSettingsService;
  let jobs: DownloadJobStore, decisions: ReleaseDecisionStore, bus: EventBus, documents: PluginDocumentStore;
  let mounted: Array<{ plugin: Plugin; ctx: unknown }> = [], indexerId: string;
  /**
   * The title of each request that the indexer got, and the release that it has for a title.
   * Each answer takes a second, so the requests leave the hourly allowance one at a time.
   */
  let asked: string[], released: Map<string, string>, answerMs: number;
  /** The operations that the download client got, and the downloads that it holds. */
  let client: string[], held: Set<string>, sequence: number;

  /** Starts the server parts on the saved database, as a new process does. */
  async function start() {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: path });
    await migrate(db);
    jobs = new DownloadJobStore(db);
    decisions = new ReleaseDecisionStore(db);
    bus = new EventBus(db);
    documents = new PluginDocumentStore(db);
    container = new ServiceContainer();

    vi.resetModules();
    captured.plugins.length = 0;
    await import("../plugins/movies/src/plugin.js");
    await import("../plugins/series/src/plugin.js");
    for (const [index, capability] of [MOVIES, SERIES].entries()) {
      const plugin = captured.plugins[index] as Plugin;
      const ctx = { config: {}, emit: async () => {}, log: () => {}, storage: {
        get: (key: string) => documents.get(capability, key),
        put: (key: string, doc: unknown) => documents.put(capability, key, doc),
      } };
      await plugin.mount(ctx);
      mounted.push({ plugin, ctx });
      container.register({ pluginId: capability, capability, invoke: (operation, payload) => plugin.handlers[capability]!(operation, payload) });
    }

    indexers = new IndexerSettingsService(db);
    indexers.setTransport(async url => {
      if (new URL(url).hostname === "busy.invalid") return { status: 429, body: "", retryAfter: "7200" };
      const title = new URL(url).searchParams.get("q")!;
      asked.push(title);
      vi.setSystemTime(Date.now() + answerMs);
      return { status: 200, body: `<rss><channel>${released.has(title)
        ? `<item><title>${released.get(title)}</title><guid>${released.get(title)}</guid><enclosure url="https://indexer.invalid/${encodeURIComponent(released.get(title)!)}.nzb" length="4000000000"/></item>`
        : ""}</channel></rss>` };
    });
    container.register({ pluginId: CONFIGURED_INDEXERS, capability: "dev.tantalar.capability.indexer", invoke: async (operation, payload) => {
      if (operation === "search") return indexers.search(payload);
      if (operation === "waiting") return { repeatKeys: await indexers.waiting(payload.items as Array<{ repeatKey: string; categories: number[] }>) };
      if (operation === "status") return { enabled: true, automatic: true };
      if (operation === "unsuccessful") { await indexers.unsuccessful(String(payload.repeatKey), payload.indexerIds as string[]); return {}; }
      throw new Error(`unexpected operation ${operation}`);
    } });
    container.register({ pluginId: CLIENT, capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
      const downloadId = operation === "add" ? `download-${++sequence}` : String(payload.downloadId);
      client.push(`${operation} ${String(payload.itemKey ?? downloadId)}`);
      if (operation === "add") held.add(downloadId); else if (operation === "remove") held.delete(downloadId);
      return operation === "add" ? { downloadId, itemKey: payload.itemKey, state: "queued", progressPercent: 0, sizeBytes: 4_000_000_000 } : { removed: true };
    } });

    scheduler = new Scheduler(db, undefined, bus);
    await scheduler.declareJob("core", "wanted-search", "every 15m", async ({ runId }) => {
      const { deferred: _, ...counts } = await runAutomaticAcquisition(container, decisions, jobs, bus, 20, runId, undefined, documents);
      return { state: counts.failed ? "partial" : "succeeded", outcome: "Done", counts };
    }, { resource: "acquisition-search" });
  }
  async function stop() {
    for (const { plugin, ctx } of mounted.splice(0)) await plugin.unmount(ctx);
    await db?.destroy();
  }
  const restart = async () => { await stop(); await start(); };

  /** Moves the clock and runs the job if it is due. Gives the titles that the run asked for. */
  async function tick(at: number): Promise<string[]> {
    vi.setSystemTime(at);
    asked = [];
    expect(await scheduler.tick()).toBe(1);
    return [...asked];
  }
  const addShow = async (name: string, episodes: unknown[]) => (await container.resolve(SERIES).invoke("add-series", { name, provider: "example", externalId: name,
    monitorMode: "missing", minimumAvailability: "released", episodes }) as { seriesId: string }).seriesId;
  const addFilm = async (title: string, availableAt: string) => (await container.resolve(MOVIES).invoke("add-movie", { title, year: Number(availableAt.slice(0, 4)),
    provider: "example", externalId: title, availableAt, minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] } }) as { movieId: string }).movieId;
  const allowance = async () => (await indexers.get(indexerId)).allowance;
  const queue = async () => (await jobs.list()).map(job => `${job.itemKey} ${job.state}`);
  const searchNow = (kind: "movie" | "series", id: string) =>
    autoSearchManaged(container, decisions, jobs, bus, undefined, kind, id, {}, { manual: true, progress: documents });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    path = join(mkdtempSync(join(tmpdir(), "tantalar-allowance-")), "test.db");
    asked = []; released = new Map(); answerMs = 1_000; client = []; held = new Set(); sequence = 0;
    await start();
    indexerId = (await indexers.add({ name: "Example", protocol: "newznab", baseUrl: "https://indexer.invalid", apiKey: "fixture",
      limits: { spacingSeconds: 0, automaticPerHour: PER_HOUR } })).id;
    expect((await indexers.get(indexerId)).limits).toMatchObject({ automaticPerHour: PER_HOUR });
  });
  afterEach(async () => { try { await stop(); } finally { vi.useRealTimers(); cleanupTempDirectories(); } });

  it("spends no request on the missing specials of two shows, and still finds them for a person", async () => {
    const amber = await addShow("Amber Coast", aired(0, 13));
    await addShow("Birch Road", aired(0, 7));
    await addShow("Cedar Point", aired(1, 2));
    // The 20 specials sort first, so they would use the allowance of the full hour.
    expect(await tick(START + 15 * MINUTE)).toEqual(["Cedar Point S01E01", "Cedar Point S01E02"]);
    expect(await allowance()).toMatchObject({ remainingHour: PER_HOUR - 2, reason: null });

    released.set("Amber Coast S00E03", "Amber Coast S00E03 1080p WEB-DL");
    const result = await searchManagedReleases(container, decisions, "series", amber, "interactive", "S00E03", bus);
    expect(result.candidates.map(candidate => candidate.release.title)).toEqual(["Amber Coast S00E03 1080p WEB-DL"]);
  });

  it("recovers automatically from an hour spent on specials before the restart", async () => {
    // Recreate the requests of an older scheduler, using the real saved allowance.
    for (const [title, total] of [["Amber Coast", 13], ["Birch Road", 7]] as const) {
      await addShow(title, [...aired(0, total), ...aired(1, 200)]);
      for (const number of count(total)) {
        await indexers.search({ mode: "automatic", query: `${title} S00E${two(number)}`, categories: [2000] });
      }
    }
    expect(asked.filter(name => name.includes("S00E"))).toHaveLength(PER_HOUR);
    expect(await allowance()).toMatchObject({ remainingHour: 0, reason: "hour" });
    expect(await tick(START + 15 * MINUTE)).toEqual([]);
    const film = await addFilm("Paper Lantern", "2019-05-01");
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL");
    expect(await tick(START + 31 * MINUTE)).toEqual([]);
    await restart();
    answerMs = 0;
    expect(await tick(START + HOUR)).toEqual(["Paper Lantern"]);
    expect(await queue()).toEqual([`${film} queued`]);
    expect(client).toEqual([`add ${film}`]);
  });

  it("lets a person search and download while the scheduled search waits for its allowance", async () => {
    await addShow("Amber Coast", aired(1, 30));
    expect(await tick(START + 15 * MINUTE)).toHaveLength(PER_HOUR);
    const paused = await allowance();
    expect(paused).toMatchObject({ remainingHour: 0, reason: "hour" });
    const film = await addFilm("Paper Lantern", "2019-05-01");
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL");
    expect(await tick(START + 31 * MINUTE)).toEqual([]);
    expect(await queue()).toEqual([]);

    const list = await searchManagedReleases(container, decisions, "movie", film, "interactive", undefined, bus);
    expect(list).toMatchObject({ deferred: false, failures: [], verdict: { winnerGuid: "Paper Lantern 2019 1080p WEB-DL" } });
    expect((await searchNow("movie", film)).attempts).toMatchObject([{ outcome: "grabbed", searched: true }]);
    expect(asked).toEqual(["Paper Lantern", "Paper Lantern"]);
    expect(await queue()).toEqual([`${film} queued`]);
    expect(client).toEqual([`add ${film}`]);
    // The person used no request of the scheduled search, and did not end its pause.
    expect(await allowance()).toEqual(paused);

    // A second click and the next run leave the film alone.
    expect((await searchNow("movie", film)).attempts).toMatchObject([{ outcome: "active", searched: false }]);
    const resumed = await tick(START + 80 * MINUTE);
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed).not.toContain("Paper Lantern");
    expect(client).toEqual([`add ${film}`]);
  });

  it.each([
    ["a film that came out yesterday", -1],
    ["an older film that was added last", -4000],
  ])("downloads %s with the first request after the pause, before a long backlog and across a restart", async (_, age) => {
    for (const name of ["Amber Coast", "Birch Road"]) await addShow(name, aired(1, 200));
    // These names sort before the added film. The first run searches the 8 recent ones.
    for (const number of count(60)) await addFilm(`Backlog ${two(number)}`, day(number <= 8 ? -2 : -4000));
    expect(await tick(START + 15 * MINUTE)).toHaveLength(PER_HOUR);
    const availableAt = day(age);
    const film = await addFilm("Paper Lantern", availableAt);
    released.set("Paper Lantern", `Paper Lantern ${availableAt.slice(0, 4)} 1080p WEB-DL`);
    expect(await tick(START + 31 * MINUTE)).toEqual([]);

    await restart();
    expect(await tick(START + 47 * MINUTE)).toEqual([]);
    expect(await queue()).toEqual([]);
    const { recoverAt, reason } = await allowance();
    expect(reason).toBe("hour");

    // Exactly one request leaves the window at this time.
    answerMs = 0;
    expect(await tick(Date.parse(recoverAt!))).toEqual(["Paper Lantern"]);
    expect(await queue()).toEqual([`${film} queued`]);
    expect(client).toEqual([`add ${film}`]);

    // The backlog continues, and the film gets no second request or download.
    const next = await tick(Date.parse(recoverAt!) + HOUR);
    expect(next).toHaveLength(PER_HOUR);
    expect(next).not.toContain("Paper Lantern");
    expect(client).toEqual([`add ${film}`]);
  });

  it("keeps one download when a person and the scheduled search ask for the same film together", async () => {
    const film = await addFilm("Paper Lantern", "2019-05-01");
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL");
    vi.setSystemTime(START + 15 * MINUTE);
    const [fired, person] = await Promise.all([scheduler.tick(), searchNow("movie", film)]);
    expect(fired).toBe(1);
    expect(person.attempts).toHaveLength(1);
    expect(["grabbed", "active"]).toContain(person.attempts[0]!.outcome);
    expect(await queue()).toEqual([`${film} queued`]);
    expect(client).toEqual([`add ${film}`]);
    expect(asked).toEqual(["Paper Lantern"]);
    expect(held).toEqual(new Set([(await jobs.list())[0]!.providerJobId]));
    expect(await tick(START + 31 * MINUTE)).toEqual([]);
  });

  it.each([false, true])("shares the manual fallback when an overlapping automatic search pauses (partial answer %s)", async partial => {
    const film = await addFilm("Paper Lantern", "2019-05-01");
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL");
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const provider = vi.spyOn(indexers, "search").mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return { releases: [], hasMore: false, remainingInWindow: null, deferred: true, answered: partial };
    });
    const automatic = tick(START + 15 * MINUTE);
    await started.promise;
    // Both actions have read the queue before the automatic answer arrives.
    const list = jobs.list.bind(jobs);
    let reads = 0;
    vi.spyOn(jobs, "list").mockImplementation(async () => {
      const current = await list();
      if (++reads === 2) setImmediate(() => finish.resolve());
      return current;
    });
    const people = await Promise.all([searchNow("movie", film), searchNow("movie", film)]);
    await automatic;
    expect(people.map(person => person.attempts[0]?.outcome)).toEqual(["grabbed", "grabbed"]);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(client).toEqual([`add ${film}`]);
  });

  it("follows an advertised next page only if the first page missed the title, within the allowance", async () => {
    const offsets: string[] = [];
    const film = await addFilm("Paper Lantern", "2019-05-01");
    indexers.setTransport(async url => {
      const offset = new URL(url).searchParams.get("offset") ?? "0";
      offsets.push(offset);
      const title = offset === "0" ? "Other Film" : "Paper Lantern";
      const items = count(50).map(i => `<item><title>${title} 2019 1080p WEB-DL</title><guid>${offset}-${i}</guid><enclosure url="https://indexer.invalid/${offset}-${i}.nzb" length="4000000000"/></item>`).join("");
      return { status: 200, body: `<rss><channel><newznab:response offset="${offset}" total="150"/>${items}</channel></rss>` };
    });
    await tick(START + 15 * MINUTE);
    expect(offsets).toEqual(["0", "50"]);
    expect((await allowance()).remainingHour).toBe(PER_HOUR - 2);
    expect(await queue()).toEqual([`${film} queued`]);
  });

  it.each([
    ["a matching first page", true, 0, 100, 20, 1],
    ["an incorrect offset", false, 50, 100, 20, 1],
    ["a final page", false, 0, 50, 20, 1],
    ["a second miss", false, 0, 150, 20, 2],
    ["one available request", false, 0, 150, 1, 1],
  ] as const)("stops after the permitted pages for %s", async (_, matches, offset, total, cap, calls) => {
    await indexers.update(indexerId, { limits: { automaticPerHour: cap } });
    const film = await addFilm("Paper Lantern", "2019-05-01");
    const title = matches ? "Paper Lantern" : "Other Film";
    const items = count(50).map(i => `<item><title>${title} 2019 1080p WEB-DL</title><guid>${i}</guid><enclosure url="https://indexer.invalid/${i}.nzb" length="4000000000"/></item>`).join("");
    const send = vi.fn(async () => ({ status: 200, body: `<rss><channel><torznab:response offset="${offset}" total="${total}"/>${items}</channel></rss>` }));
    indexers.setTransport(send);
    const result = await searchManagedReleases(container, decisions, "movie", film, "automatic", undefined, bus);
    expect(send).toHaveBeenCalledTimes(calls);
    expect(result.deferred).toBe(false);
    expect((await allowance()).remainingHour).toBe(cap - calls);
  });

  it("rotates series across restarts when recent empty episodes are still waiting", async () => {
    await indexers.update(indexerId, { limits: { automaticPerHour: 1 } });
    for (const name of ["Amber Coast", "Birch Road", "Cedar Point"]) await addShow(name, aired(1, 5));
    const turns: string[] = [];
    for (const minutes of [15, 80, 145]) {
      const requests = await tick(START + minutes * MINUTE);
      expect(requests).toHaveLength(1);
      turns.push(requests[0]!);
      await restart();
    }
    expect(turns.sort()).toEqual(["Amber Coast S01E01", "Birch Road S01E01", "Cedar Point S01E01"]);
  });

  it("passes a run of recent empty searches after restart without repeating them", async () => {
    const series = await addShow("Amber Coast", aired(1, 15));
    for (const episode of count(12)) {
      await searchManagedReleases(container, decisions, "series", series, "automatic", `S01E${two(episode)}`, bus);
    }
    await restart();
    expect(await tick(START + 15 * MINUTE)).toEqual(["Amber Coast S01E13", "Amber Coast S01E14", "Amber Coast S01E15"]);
  });

  it("keeps a healthy indexer moving through the backlog while another is paused", async () => {
    await indexers.add({ name: "Busy", protocol: "newznab", baseUrl: "https://busy.invalid", apiKey: "fixture",
      limits: { spacingSeconds: 0 } });
    await addShow("Amber Coast", aired(1, 50));
    const first = await tick(START + 15 * MINUTE);
    expect(first).toHaveLength(PER_HOUR);
    const next = await tick(START + 80 * MINUTE);
    expect(next).toHaveLength(PER_HOUR);
    expect(new Set([...first, ...next]).size).toBe(2 * PER_HOUR);
  });

  it("runs the scheduled search once when two triggers overlap", async () => {
    await addShow("Amber Coast", aired(1, 5));
    vi.setSystemTime(START + 15 * MINUTE);
    const runs = await Promise.allSettled([scheduler.runNow("core::wanted-search"), scheduler.runNow("core::wanted-search"), scheduler.tick()]);
    // The allowance hides a second run from the indexer, so count the runs. Any of the triggers can start the one run.
    expect((await scheduler.listRuns("core::wanted-search")).total).toBe(1);
    for (const run of runs) if (run.status === "rejected") expect(run.reason.message).toBe("Job is already running.");
    expect([...asked].sort()).toEqual(count(5).map(episode => `Amber Coast S01E${two(episode)}`));
    expect((await allowance()).remainingHour).toBe(PER_HOUR - 5);
  });

  it("keeps a failed release out of the queue after a restart, and takes another release later", async () => {
    const film = await addFilm("Paper Lantern", "2019-05-01");
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL");
    await tick(START + 15 * MINUTE);
    await jobs.markFailed((await jobs.list())[0]!.jobId, "The download is incomplete and has no PAR2 recovery files. Search for another release.");
    await restart();
    expect(await tick(START + 31 * MINUTE)).toEqual(["Paper Lantern"]);
    expect(client).toEqual([`add ${film}`]);
    // The same answer would use a request in each run, so the film waits for the repeat time.
    expect(await tick(START + 47 * MINUTE)).toEqual([]);
    released.set("Paper Lantern", "Paper Lantern 2019 1080p WEB-DL REPACK");
    expect(await tick(START + 32 * HOUR)).toEqual(["Paper Lantern"]);
    expect(client.filter(entry => entry.startsWith("add"))).toEqual([`add ${film}`, `add ${film}`]);
    expect((await jobs.list()).map(job => [job.title, job.state])).toEqual([["Paper Lantern 2019 1080p WEB-DL REPACK", "queued"]]);
  });
});
