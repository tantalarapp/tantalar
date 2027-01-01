/**
 * New uploads of indexers, from the list of an indexer to the download queue.
 * The matching, the budget, the saved state, the queue and the movie and series plugins are the real code.
 * Only the clock, the answers of the indexers and the download client are fakes.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityNames } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DownloadJobStore, MediaCatalogRepository, PluginDocumentStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { autoSearchManaged, runAutomaticAcquisition } from "../apps/server/src/acquisition/managed-search.js";
import { runReleaseFeed } from "../apps/server/src/acquisition/release-feed.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { CONFIGURED_INDEXERS, IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import type { ComparedUploads } from "../apps/server/src/indexer-budget.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";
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
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 5, 1, 12);
const count = (length: number) => Array.from({ length }, (_, index) => index + 1);

interface Upload { title: string; days?: number; category?: number; guid?: string; url?: string }
interface Answer { status: number; body: string; retryAfter?: string }

describe("new uploads", () => {
  let path: string, db: Kysely<Db>, container: ServiceContainer, indexers: IndexerSettingsService, quality: QualitySettings;
  let jobs: DownloadJobStore, decisions: ReleaseDecisionStore, bus: EventBus, documents: PluginDocumentStore;
  let mounted: Array<{ plugin: Plugin; ctx: unknown }> = [], first: string;
  /** The newest uploads of each host, and the requests that it got: "feed <offset>" or the title of a search. */
  let lists: Record<string, Upload[]>, asked: string[], paged: boolean, special: ((host: string, query: string | null) => Answer | undefined) | undefined;
  let client: string[], refuse: boolean, sequence: number;

  const item = (host: string, { title, category, guid = title, url, days = 0 }: Upload) => `<item><title>${title}</title><guid>${guid}</guid>`
    + `<category>Name</category>${category ? `<newznab:attr name="category" value="${category}"/>` : ""}<pubDate>${new Date(Date.now() - days * 24 * HOUR).toUTCString()}</pubDate>`
    + `<enclosure url="${url ?? `https://${host}/${encodeURIComponent(guid)}.nzb`}" length="${title.includes("2160p") ? 12_000_000_000 : 4_000_000_000}"/></item>`;

  async function start() {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: path });
    await migrate(db);
    jobs = new DownloadJobStore(db);
    decisions = new ReleaseDecisionStore(db);
    bus = new EventBus(db);
    documents = new PluginDocumentStore(db);
    quality = new QualitySettings(db);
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
    indexers.setTransport(async address => {
      const url = new URL(address);
      const host = url.hostname, query = url.searchParams.get("q");
      const offset = Number(url.searchParams.get("offset") ?? 0);
      asked.push(`${host.split(".")[0]} ${query ?? `feed ${offset}`}`);
      const other = special?.(host, query);
      if (other) return other;
      const list = lists[host] ?? [];
      const rows = query ? list.filter(({ title }) => title.toLowerCase().startsWith(query.toLowerCase())).slice(0, 50) : list.slice(offset, offset + 100);
      return { status: 200, body: `<rss><channel>${paged ? `<newznab:response offset="${offset}" total="${list.length}"/>` : ""}${rows.map(row => item(host, row)).join("")}</channel></rss>` };
    });
    container.register({ pluginId: CONFIGURED_INDEXERS, capability: "dev.tantalar.capability.indexer", invoke: async (operation, payload) => {
      if (operation === "search") return indexers.search(payload);
      if (operation === "waiting") return { repeatKeys: await indexers.waiting(payload.items as Array<{ repeatKey: string; categories: number[] }>) };
      if (operation === "status") return { enabled: true, automatic: true };
      if (operation === "unsuccessful") { await indexers.unsuccessful(String(payload.repeatKey), payload.indexerIds as string[]); return {}; }
      if (operation === "resolve-download") return { url: payload.url };
      if (operation === "new-uploads") return indexers.newUploads();
      if (operation === "compared-uploads") {
        const { indexerId, source, ...result } = payload as unknown as { indexerId: string; source: string } & ComparedUploads;
        await indexers.comparedUploads(indexerId, source, result);
        return {};
      }
      throw new Error(`unexpected operation ${operation}`);
    } });
    container.register({ pluginId: "core", capability: CapabilityNames.ReleaseRequests, invoke: async (operation, payload) => {
      if (operation === "begin") await indexers.beginGrab(payload as unknown as Parameters<typeof indexers.beginGrab>[0]);
      return operation === "paused" ? { indexerIds: await indexers.pausedGrabs(payload.indexerIds as string[]) } : {};
    } });
    container.register({ pluginId: "dev.tantalar.plugin.usenet-native", capability: "dev.tantalar.capability.download-client", invoke: async (operation, payload) => {
      if (operation === "add" && refuse) throw new Error("The download client is starting.");
      if (operation === "add") client.push(`${String(payload.itemKey)} ${String(payload.title)}`);
      return operation === "add" ? { downloadId: `download-${++sequence}`, itemKey: payload.itemKey, state: "queued", progressPercent: 0, sizeBytes: 4_000_000_000 } : { removed: true };
    } });
  }
  async function stop() {
    for (const { plugin, ctx } of mounted.splice(0)) await plugin.unmount(ctx);
    await db?.destroy();
  }
  const restart = async () => { await stop(); await start(); };

  /** Runs the job at a time after the start, and gives the requests that the indexers got. */
  async function read(minutes: number) {
    vi.setSystemTime(START + minutes * MINUTE);
    asked = [];
    const result = await runReleaseFeed({ db, container, decisions, jobs, bus, quality, runId: `run-${minutes}` });
    return { ...result, asked: [...asked] };
  }
  async function searchMissing(minutes: number) {
    vi.setSystemTime(START + minutes * MINUTE);
    asked = [];
    await runAutomaticAcquisition(container, decisions, jobs, bus, 20, undefined, undefined, documents);
    return [...asked];
  }
  const addShow = async (name: string, episodes: unknown[], extra = {}) => (await container.resolve(SERIES).invoke("add-series", { name, provider: "example", externalId: name,
    monitorMode: "missing", minimumAvailability: "released", episodes, ...extra }) as { seriesId: string }).seriesId;
  const addFilm = async (title: string, year = 2019, extra = {}) => (await container.resolve(MOVIES).invoke("add-movie", { title, year,
    provider: "example", externalId: title, availableAt: `${year}-05-01`, minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] }, ...extra }) as { movieId: string }).movieId;
  const episode = (season: number, number: number) => ({ season, episode: number, airDate: "2015-03-01", runtimeMinutes: 60 });
  const addIndexer = async (name: string, limits = {}, extra = {}) => (await indexers.add({ name, protocol: "newznab", baseUrl: `https://${name.toLowerCase()}.invalid`, apiKey: "fixture",
    limits: { spacingSeconds: 0, ...limits }, ...extra })).id;
  const noise = (from: number, length: number) => count(length).map(index => ({ title: `Other Upload ${from + index} 2020 1080p WEB-DL` }));

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    path = join(mkdtempSync(join(tmpdir(), "tantalar-feed-")), "test.db");
    lists = {}; asked = []; paged = true; special = undefined; client = []; refuse = false; sequence = 0;
    await start();
    first = await addIndexer("First");
  });
  afterEach(async () => { try { await stop(); } finally { vi.useRealTimers(); cleanupTempDirectories(); } });

  it("uses one feed request for two films and retries the second grab after a restart", async () => {
    await indexers.update(first, { limits: { maxGrabsPerWindow: 1, grabWindowMs: HOUR, maxSearchesPerWindow: 16, windowMs: HOUR } });
    await addFilm("Paper Lantern");
    await addFilm("Glass Harbor");
    lists["first.invalid"] = [
      { title: "Paper.Lantern.2019.1080p.WEB-DL", category: 2040 },
      { title: "Glass.Harbor.2019.1080p.WEB-DL", category: 2040 },
    ];
    expect((await read(0)).asked).toEqual(["first feed 0"]);
    expect(client).toHaveLength(1);
    expect(await indexers.get(first)).toMatchObject({ grabs: { used: 1, remaining: 0 }, allowance: { remainingWindow: 15 } });
    await restart();
    expect((await read(16)).asked).toEqual([]);
    expect(await indexers.activity(first)).toMatchObject({ grabs: 1, feed: { state: "waiting", nextAt: new Date(START + HOUR).toISOString() } });
    expect(client).toHaveLength(1);
    await read(61);
    expect(client).toHaveLength(2);
    expect(new Set(client).size).toBe(2);
    expect(await indexers.get(first)).toMatchObject({ grabs: { used: 1, remaining: 0 } });
  });


  it("downloads several titles from one page with one request, under the rules of each title", async () => {
    const film = await addFilm("Paper Lantern");
    const late = await addFilm("Glass Harbor", 2027);
    const show = await addShow("Amber Coast", [episode(1, 1), episode(1, 2), episode(0, 1)], { year: 2015 });
    const specials = await addShow("Birch Road", [episode(0, 3)]);
    await container.resolve(SERIES).invoke("update-series", { seriesId: specials, searchSpecials: true });
    lists["first.invalid"] = [
      { title: "Paper.Lantern.2019.720p.WEB-DL", category: 2040 },
      { title: "Paper.Lantern.2019.1080p.WEB-DL", category: 2040 },
      { title: "Paper.Lantern.2019.S01E01.1080p.WEB-DL" },
      { title: "Paper.Lantern.2003.1080p.WEB-DL" },
      { title: "Glass.Harbor.2027.1080p.WEB-DL" },
      { title: "Amber.Coast.S01E02.1080p.WEB-DL", category: 5040 },
      { title: "Amber.Coast.S00E01.1080p.WEB-DL" },
      { title: "Amber.Coast.Rescue.S01E01.1080p.WEB-DL" },
      { title: "Birch.Road.S00E03.1080p.WEB-DL" },
    ];
    const result = await read(0);
    expect(result.asked).toEqual(["first feed 0"]);
    expect(client.sort()).toEqual([
      `${film} Paper.Lantern.2019.1080p.WEB-DL`, `${show}:S01E02 Amber.Coast.S01E02.1080p.WEB-DL`, `${specials}:S00E03 Birch.Road.S00E03.1080p.WEB-DL`,
    ].sort());
    expect(client.join()).not.toContain(late);
    expect(result).toMatchObject({ state: "succeeded", outcome: "9 new uploads from 1 indexer, 4 titles matched, 3 grabbed." });
    expect(await indexers.activity(first)).toMatchObject({ day: { feed: 1, automatic: 0, uploads: 9, matched: 5, grabbed: 3 }, feed: { state: "ok", gap: false, nextAt: new Date(START + 15 * MINUTE).toISOString() } });
  });

  it("finds a show by the name of its provider after a person corrected the title", async () => {
    const show = await addShow("Amber Coast", [episode(1, 1)]);
    await container.resolve(SERIES).invoke("update-series", { seriesId: show, name: "The Coast" });
    lists["first.invalid"] = [{ title: "Amber.Coast.S01E01.1080p.WEB-DL" }];
    await read(0);
    expect(client).toHaveLength(1);
  });

  it("replaces an installed file only with a better quality", async () => {
    const film = await addFilm("Paper Lantern", 2019, { profile: { name: "uhd", preferredQualities: ["2160p", "1080p"] }, destinationLibraryId: "films" });
    const now = new Date().toISOString();
    await db.insertInto("libraries").values({ id: "films", name: "Films", kind: "movie", rootPath: tmpdir(), enabled: 1, createdAt: now, updatedAt: now } as never).execute();
    const file = join(path, "..", "film.mkv");
    await (await import("node:fs/promises")).writeFile(file, "video");
    const { record } = await new MediaCatalogRepository(db).put({ libraryId: "films", itemKey: film, versionId: "default", path: file, quality: "1080p", method: "copy", sourceHash: "a".repeat(64) });
    await container.resolve(MOVIES).invoke("mark-acquired", { movieId: film, versionId: "default", guid: `file:${record.fileId}` });
    lists["first.invalid"] = [{ title: "Paper.Lantern.2019.1080p.WEB-DL.REPOST" }];
    expect(await read(0)).toMatchObject({ outcome: "1 new upload from 1 indexer, 1 title matched, 0 grabbed." });
    lists["first.invalid"].unshift({ title: "Paper.Lantern.2019.2160p.WEB-DL" });
    expect(await read(15)).toMatchObject({ asked: ["first feed 0"], outcome: "1 new upload from 1 indexer, 1 title matched, 1 grabbed." });
    expect(client).toEqual([`${film} Paper.Lantern.2019.2160p.WEB-DL`]);
    lists["first.invalid"].unshift({ title: "Paper.Lantern.2019.2160p.WEB-DL-OTHER" });
    await read(30);
    expect(client).toHaveLength(1);
  });

  it("downloads a title once across pages, indexers, a restart, the scheduled search and a person", async () => {
    const film = await addFilm("Paper Lantern");
    const second = await addIndexer("Second");
    lists["first.invalid"] = noise(0, 3);
    lists["second.invalid"] = noise(10, 3);
    await read(0);
    const release = { title: "Paper.Lantern.2019.1080p.WEB-DL" };
    lists["first.invalid"] = [release, ...noise(100, 99), { ...release, guid: "again" }, ...noise(200, 20), ...lists["first.invalid"]!];
    lists["second.invalid"] = [release, ...lists["second.invalid"]!];
    const result = await read(15);
    expect(result.asked.sort()).toEqual(["first feed 0", "first feed 100", "second feed 0"]);
    expect(client).toEqual([`${film} Paper.Lantern.2019.1080p.WEB-DL`]);
    await restart();
    expect((await read(30)).outcome).toBe("0 new uploads from 2 indexers, 0 titles matched, 0 grabbed.");
    lists["second.invalid"].unshift({ title: "Paper.Lantern.2019.1080p.WEB-DL.REPACK" });
    await read(45);
    expect(await searchMissing(46)).toEqual([]);
    expect((await autoSearchManaged(container, decisions, jobs, bus, undefined, "movie", film, {}, { manual: true })).attempts).toMatchObject([{ outcome: "active" }]);
    expect(client).toHaveLength(1);
    expect((await indexers.activity(second)).day.uploads).toBe(5);
  });

  it("keeps one download when a person searches for the title during the read", async () => {
    const film = await addFilm("Paper Lantern");
    lists["first.invalid"] = [{ title: "Paper Lantern 2019 1080p WEB-DL" }];
    const [, person] = await Promise.all([read(0), autoSearchManaged(container, decisions, jobs, bus, undefined, "movie", film, {}, { manual: true })]);
    expect(["grabbed", "active"]).toContain(person.attempts[0]!.outcome);
    expect(client).toHaveLength(1);
  });

  it("downloads an upload with two episodes for one of them only", async () => {
    await addShow("Amber Coast", [episode(1, 1), episode(1, 2)]);
    await addIndexer("Second");
    lists["first.invalid"] = [{ title: "Amber.Coast.S01E01E02.1080p.WEB-DL" }];
    lists["second.invalid"] = [{ title: "Amber Coast S01E01E02 1080p WEB-DL" }];
    await read(0);
    expect(client).toHaveLength(1);
  });

  it("reads one page the first time, then at most five, and says when uploads can be missing", async () => {
    lists["first.invalid"] = noise(0, 900);
    expect((await read(0)).asked).toEqual(["first feed 0"]);
    lists["first.invalid"] = [...noise(1000, 150), ...lists["first.invalid"]!];
    const caught = await read(15);
    expect(caught.asked).toEqual(["first feed 0", "first feed 100"]);
    expect(caught.reasons).toEqual([]);
    // After a long time away: at most 5 pages.
    lists["first.invalid"] = [...noise(5000, 2000), ...lists["first.invalid"]!];
    const long = await read(48 * 60);
    expect(long.asked).toHaveLength(5);
    expect(long.reasons).toEqual([expect.stringContaining("First can have more new uploads")]);
    expect((await indexers.activity(first)).feed).toMatchObject({ state: "ok", gap: true });
    expect((await read(48 * 60 + 60)).reasons).toEqual([]);
  });

  it("asks for older pages only when the indexer reports them", async () => {
    paged = false;
    lists["first.invalid"] = noise(0, 100);
    await read(0);
    lists["first.invalid"] = noise(500, 300);
    expect(await read(15)).toMatchObject({ asked: ["first feed 0"], reasons: [expect.stringContaining("can have more")] });
  });

  it("keeps the uploads of the first page when a later page is refused", async () => {
    await addFilm("Paper Lantern");
    lists["first.invalid"] = noise(0, 10);
    await read(0);
    lists["first.invalid"] = [{ title: "Paper.Lantern.2019.1080p.WEB-DL" }, ...noise(500, 300)];
    let requests = 0;
    special = () => ++requests === 2 ? { status: 429, body: "", retryAfter: "7200" } : undefined;
    expect((await read(15)).reasons).toEqual([expect.stringContaining("can have more")]);
    expect(client).toHaveLength(1);
    expect(await read(30)).toMatchObject({ asked: [], reasons: [expect.stringContaining("First is paused")] });
    expect((await indexers.activity(first)).feed.state).toBe("waiting");
    expect((await read(15 + 121)).asked[0]).toBe("first feed 0");
  });

  it("waits longer after each failure, and keeps the other indexers", async () => {
    const report = vi.fn(async () => undefined);
    indexers.setOnSearchFailure(report);
    await addIndexer("Second");
    lists["first.invalid"] = noise(0, 5); lists["second.invalid"] = noise(20, 5);
    special = host => host === "first.invalid" ? { status: 503, body: "" } : undefined;
    const requests: number[] = [];
    for (const minutes of count(24).map(step => (step - 1) * 15)) {
      const result = await read(minutes);
      expect(result.asked.filter(entry => entry.startsWith("second"))).toHaveLength(1);
      if (result.asked.some(entry => entry.startsWith("first"))) { requests.push(minutes); expect(result.state).toBe("partial"); }
    }
    expect(requests).toEqual([0, 15, 45, 105, 225]);
    expect(report).toHaveBeenCalled();
  });

  it.each([
    ["an indexer that refuses a request without a title", { status: 200, body: `<error code="200" description="Missing parameter"/>` }],
    ["an indexer that gives an empty list", { status: 200, body: "<rss><channel></channel></rss>" }],
  ])("searches each title instead for %s", async (_, answer) => {
    const film = await addFilm("Paper Lantern");
    lists["first.invalid"] = [{ title: "Paper Lantern 2019 1080p WEB-DL" }];
    special = (_host, query) => query ? undefined : answer;
    expect(await read(0)).toMatchObject({ state: "skipped", reasons: ["First gives no list of new uploads. Tantalar searches it for each title instead."] });
    expect((await read(15)).asked).toEqual([]);
    expect(await searchMissing(16)).toEqual(["first Paper Lantern"]);
    expect(client).toEqual([`${film} Paper Lantern 2019 1080p WEB-DL`]);
    expect((await read(24 * 60)).asked).toEqual(["first feed 0"]);
    // A changed address starts again at once.
    await indexers.update(first, { baseUrl: "https://second.invalid" });
    expect((await read(24 * 60 + 15)).asked).toEqual(["second feed 0"]);
  });

  it("compares an upload again when its download could not start", async () => {
    await addFilm("Paper Lantern");
    lists["first.invalid"] = [{ title: "Paper.Lantern.2019.1080p.WEB-DL" }];
    refuse = true;
    expect(await read(0)).toMatchObject({ state: "partial", reasons: [expect.stringContaining("1 download could not start")] });
    refuse = false;
    await restart();
    expect(await read(15)).toMatchObject({ outcome: "1 new upload from 1 indexer, 1 title matched, 1 grabbed." });
    expect(client).toHaveLength(1);
  });

  it("looks past compared uploads for one whose download could not start", async () => {
    await addFilm("Paper Lantern");
    lists["first.invalid"] = noise(0, 1);
    await read(0);
    lists["first.invalid"] = [...noise(1_000, 110), { title: "Paper.Lantern.2019.1080p.WEB-DL" }, ...noise(0, 1), ...noise(5_000, 300)];
    refuse = true;
    expect((await read(20)).asked).toEqual(["first feed 0", "first feed 100"]);
    refuse = false;
    const second = await read(40);
    expect([second.asked, second.counts]).toEqual([["first feed 0", "first feed 100"], { uploads: 1, matched: 1, grabbed: 1, failed: 0 }]);
    expect(client).toHaveLength(1);
    expect((await read(60)).asked).toEqual(["first feed 0"]);
  });

  it("stops looking for a waiting upload that left the list", async () => {
    await addFilm("Paper Lantern");
    lists["first.invalid"] = [{ title: "Paper.Lantern.2019.1080p.WEB-DL" }, ...noise(0, 1)];
    refuse = true;
    await read(0);
    lists["first.invalid"] = [...noise(1_000, 1), ...noise(0, 1), ...noise(5_000, 900)];
    expect((await read(90)).asked).toHaveLength(5);
    expect((await read(180)).asked).toEqual(["first feed 0"]);
  });

  it("does not ask for older pages because of uploads that are older than the retention", async () => {
    await indexers.update(first, { limits: { retentionDays: 10 } } as never);
    const old = noise(0, 600).map(upload => ({ ...upload, days: 30 }));
    lists["first.invalid"] = old;
    await read(0);
    expect((await read(20)).asked).toEqual(["first feed 0"]);
    lists["first.invalid"] = [...noise(2_000, 150), ...noise(3_000, 450).map(upload => ({ ...upload, days: 30 })), ...old];
    const crossed = await read(40);
    expect(crossed.asked).toEqual(["first feed 0", "first feed 100", "first feed 200"]);
    expect(crossed.reasons).toEqual([]);
  });

  it("stops when an indexer repeats a page that has an upload older than the retention", async () => {
    await indexers.update(first, { limits: { retentionDays: 10 } } as never);
    lists["first.invalid"] = noise(0, 1);
    await read(20);
    const page = [...noise(1_000, 99), { ...noise(2_000, 1)[0]!, days: 30 }];
    let offset = -100;
    special = host => ({ status: 200, body: `<rss><channel><newznab:response offset="${offset += 100}" total="900"/>${page.map(row => item(host, row)).join("")}</channel></rss>` });
    expect((await read(40)).asked).toEqual(["first feed 0", "first feed 100"]);
  });

  it("does not keep the uploads of an address that changed during the read", async () => {
    lists["first.invalid"] = noise(0, 2);
    const [before] = await indexers.newUploads();
    await indexers.update(first, { baseUrl: "https://moved.invalid", apiKey: "fixture" });
    await indexers.comparedUploads(first, before!.source, { guids: before!.guids, again: [], matched: 0, grabbed: 0 });
    lists["moved.invalid"] = noise(9_000, 500);
    expect((await read(20)).asked).toEqual(["moved feed 0"]);
  });

  it("searches a long backlog without a pause, next to the reads of new uploads", async () => {
    await addShow("Amber Coast", count(60).map(number => episode(1, number)));
    lists["first.invalid"] = noise(0, 5);
    await read(0);
    for (const minutes of [1, 16, 31]) expect(await searchMissing(minutes)).toHaveLength(20);
    expect((await read(32)).asked).toEqual(["first feed 0"]);
    expect((await indexers.get(first)).allowance).toMatchObject({ remainingHour: null, reason: null });
  });

  it("lets searches use the full limit of a plan, and gives a stopped read the next request", async () => {
    await indexers.update(first, { limits: { maxSearchesPerWindow: 16, windowMs: HOUR } });
    await addShow("Amber Coast", count(60).map(number => episode(1, number)));
    lists["first.invalid"] = noise(0, 5);
    await read(0);
    expect(await searchMissing(1)).toHaveLength(15);
    expect((await indexers.get(first)).allowance).toMatchObject({ remainingWindow: 0, reason: "window" });
    expect((await read(15)).asked).toEqual([]);
    for (const minutes of [30, 45, 59]) await read(minutes);
    expect(await searchMissing(60)).toEqual([]);
    expect((await read(60)).asked).toEqual(["first feed 0"]);
    expect(await searchMissing(62)).toHaveLength(15);
  });

  it("does not hold a request for reads that no longer run", async () => {
    await indexers.update(first, { limits: { maxSearchesPerWindow: 1, windowMs: HOUR } });
    await addShow("Amber Coast", count(9).map(number => episode(1, number)));
    expect(await searchMissing(0)).toHaveLength(1);
    await read(5);
    expect(await searchMissing(61)).toHaveLength(1);
  });

  it.each([1, 2, 4])("gives both kinds of request a turn with a plan of %d requests per hour", async limit => {
    await indexers.update(first, { limits: { maxSearchesPerWindow: limit, windowMs: HOUR, repeatHours: 0 } });
    await addShow("Amber Coast", count(200).map(number => episode(1, number)));
    lists["first.invalid"] = noise(0, 5);
    const total = { feed: 0, search: 0 };
    // The searches run first each time, as the worst case for the reads.
    for (const minutes of count(4 * 24).map(step => step * 15)) {
      total.search += (await searchMissing(minutes)).length;
      total.feed += (await read(minutes)).asked.length;
    }
    expect(total.feed).toBeGreaterThanOrEqual(limit * 24 / 4 - 2);
    expect(total.search).toBeGreaterThanOrEqual(limit * 24 / 2);
    expect(total.feed + total.search).toBeLessThanOrEqual(limit * 24);
  });

  it("does not read new uploads when a person turns that off", async () => {
    await indexers.update(first, { limits: { checkNewUploads: false } });
    expect(await read(0)).toMatchObject({ state: "skipped", asked: [] });
    expect((await indexers.activity(first)).feed.state).toBe("off");
  });

  it("asks only for the film and series categories of the indexer, and leaves other kinds alone", async () => {
    const urls: string[] = [];
    await indexers.update(first, { categories: [5040, 7000] });
    await addIndexer("Books", {}, { categories: [7000] });
    indexers.setTransport(async url => { urls.push(url); return { status: 200, body: `<rss><channel>${item("first.invalid", { title: "Other 2020" })}</channel></rss>` }; });
    const result = await read(0);
    expect(urls.map(url => new URL(url).searchParams.get("cat"))).toEqual(["5040"]);
    expect(new URL(urls[0]!).searchParams.has("q")).toBe(false);
    expect(result.reasons).toContain("Books gives no list of new uploads. Tantalar searches it for each title instead.");
  });

  it("forgets the state of a removed indexer", async () => {
    lists["first.invalid"] = noise(0, 5);
    await read(0);
    await indexers.delete(first);
    expect(await documents.get("dev.tantalar.core.indexer-feed", first)).toBeNull();
    expect(await documents.get("dev.tantalar.core.indexer-usage", first)).toBeNull();
  });
});
