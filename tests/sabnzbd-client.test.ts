/**
 * The SABnzbd plugin against the simulated server of tests/support/sabnzbd-server.ts, and against a real one:
 *   TEST_SABNZBD_URL=http://127.0.0.1:18195 TEST_SABNZBD_KEY=... TEST_SABNZBD_COMPLETE=<its complete folder, at the same path>
 *   TEST_SABNZBD_NEWS_PORT=<the port of its only news server, 127.0.0.1 without TLS, which this test starts>
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DownloadJobStore, LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { GrabPipeline, toCandidate } from "../apps/server/src/acquisition/pipeline.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { startNews, startSabnzbd, type Articles } from "./support/sabnzbd-server.js";

const PLUGIN = "dev.tantalar.plugin.sabnzbd";
const LIBRARY = "dev.tantalar.plugin.library";
const CLIENT = "dev.tantalar.capability.download-client";
const MOVIES = "dev.tantalar.capability.automation.movies";
const real = process.env.TEST_SABNZBD_URL;
const apiKey = real ? process.env.TEST_SABNZBD_KEY! : "a-private-api-key";
const manifest = (id: string, provides: string[], name: string) => ({ id, version: "0.1.0", protocolVersion: 1, provides, requires: [], subscriptions: [],
  entry: { command: `node ${resolve(`plugins/${name}/dist/plugin.js`)}` } });

afterAll(cleanupTempDirectories);

describe(real ? "a real SABnzbd" : "SABnzbd", () => {
  const articles: Articles = new Map();
  let root: string, complete: string, kernel: Kernel, indexer: Server, indexerUrl: string;
  let simulated: Awaited<ReturnType<typeof startSabnzbd>> | undefined;
  let news: Awaited<ReturnType<typeof startNews>> | undefined;
  let baseUrl: string;
  const client = (operation: string, payload: Record<string, unknown> = {}) => kernel.container.resolveProvider(CLIENT, PLUGIN).invoke(operation, payload) as Promise<any>;
  const mount = (extra: Record<string, unknown> = {}) => kernel.supervisor.mount(manifest(PLUGIN, [CLIENT], "sabnzbd"), { baseUrl, apiKey, ...extra });
  /** The release at this address has one article with this ID. */
  const add = (article: string, itemKey = "movie-example", title = "Example 2020 1080p") =>
    client("add", { itemKey, title, kind: "nzb", sourceUrl: `${indexerUrl}/${article}?key=private` });
  /** Ask SABnzbd itself. */
  const sabnzbd = async (mode: string, params: Record<string, string> = {}) =>
    (await fetch(`${baseUrl}/api?${new URLSearchParams({ mode, output: "json", apikey: apiKey, ...params })}`)).json() as Promise<any>;
  const reaches = async (downloadId: string, state: string) => {
    await expect.poll(async () => (await client("status", { downloadId })).state, { timeout: 15_000, interval: 50 }).toBe(state);
  };
  const article = (kind: "good" | "gone" | "slow") => {
    const id = `${kind}-${randomBytes(4).toString("hex")}@example.invalid`;
    if (kind === "good") articles.set(id, { name: `Example.2020.1080p.${id.slice(5, 13)}.mkv`, data: randomBytes(40_000) });
    return id;
  };

  beforeAll(async () => {
    indexer = createServer((request, response) => {
      const id = decodeURIComponent(new URL(request.url!, "http://127.0.0.1").pathname.slice(1));
      if (id === "missing") return response.writeHead(404).end();
      if (id === "damaged") return response.end("not an NZB");
      return response.end(`<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@example.invalid" date="1700000000" subject="&quot;${articles.get(id)?.name ?? "Example.mkv"}&quot; yEnc (1/1)"><groups><group>alt.binaries.test</group></groups><segments><segment bytes="41000" number="1">${id}</segment></segments></file></nzb>`);
    });
    await new Promise<void>(done => indexer.listen(0, "127.0.0.1", done));
    indexerUrl = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
    if (real) news = await startNews(Number(process.env.TEST_SABNZBD_NEWS_PORT), articles);
  });
  afterAll(async () => {
    await new Promise<void>(done => indexer.close(() => done()));
    await news?.stop();
  });
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "tantalar-sabnzbd-test-"));
    complete = real ? process.env.TEST_SABNZBD_COMPLETE! : join(root, "complete");
    mkdirSync(complete, { recursive: true });
    mkdirSync(join(root, "movies"));
    simulated = real ? undefined : await startSabnzbd({ apiKey, completeFolder: complete, articles });
    baseUrl = simulated?.baseUrl ?? real!;
    kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } },
      plugins: { set: { [LIBRARY]: { config: { sourceRoots: [complete] } } } } } });
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    await mount();
  });
  afterEach(async () => {
    if (real) for (const { downloadId } of (await client("list")).downloads) await client("remove", { downloadId });
    await kernel?.shutdown();
    await simulated?.stop();
  });

  it("still lists a download when SABnzbd finished it", async () => {
    await add(article("good"));
    await expect.poll(async () => (await sabnzbd("history")).history.slots[0]?.status, { timeout: 15_000 }).toBe("Completed");
    await expect.poll(async () => (await client("list")).downloads.map((row: { state: string }) => row.state)).toEqual(["completed"]);
  }, 40_000);

  it("pauses, resumes and removes one download, and leaves the others alone", async () => {
    const added = await add(article("slow"), "series-example, one:S01E02", "Example {{one}} / 2020");
    expect(added).toMatchObject({ itemKey: "series-example, one:S01E02", state: "queued" });
    const { downloadId } = added;
    const other = (await add(article("slow"))).downloadId;
    await reaches(downloadId, "downloading");
    await client("pause", { downloadId });
    expect(await client("status", { downloadId })).toMatchObject({ downloadId, itemKey: "series-example, one:S01E02", state: "paused" });
    // The other downloads of SABnzbd continue.
    expect((await sabnzbd("queue")).queue.paused).toBe(false);
    await reaches(other, "downloading");
    await client("resume", { downloadId });
    await reaches(downloadId, "downloading");
    expect((await client("list")).downloads).toHaveLength(2);
    await client("remove", { downloadId });
    await expect(client("status", { downloadId })).rejects.toThrow(/unknown_download/);
    await reaches(other, "downloading");
  }, 40_000);

  it("knows a finished download and its file after a restart, and keeps the file", async () => {
    const id = article("good");
    const { downloadId } = await add(id);
    await kernel.supervisor.unmount(PLUGIN);
    await mount();
    await reaches(downloadId, "completed");
    expect(await client("status", { downloadId })).toMatchObject({ itemKey: "movie-example", progressPercent: 100, sizeBytes: expect.any(Number), receivedBytes: expect.any(Number) });
    const { files } = await client("completed-files", { downloadId });
    expect(files).toEqual([{ path: expect.stringContaining(join(complete, "")), sizeBytes: 40_000 }]);
    expect(readFileSync(files[0].path)).toEqual(articles.get(id)!.data);
    await expect(client("pause", { downloadId })).rejects.toThrow(/^invalid_request: /);
    // The API of SABnzbd cannot delete finished files, so Tantalar does not say that they are gone.
    await expect(client("remove", { downloadId, keepFiles: false })).rejects.toThrow(/^blocked: /);
    await client("remove", { downloadId, keepFiles: true });
    await expect(client("status", { downloadId })).rejects.toThrow(/unknown_download/);
    expect(existsSync(files[0].path)).toBe(true);
  }, 40_000);

  it("gives the reason of a failed download, emits download.failed once, and starts it again as the same download", async () => {
    const id = article("gone");
    const { downloadId } = await client("add", {
      itemKey: "movie-example",
      title: "Example 2020 1080p",
      kind: "nzb",
      sourceUrl: `${indexerUrl}/${id}?key=private`,
      correlationId: "sab-fail-1",
    });
    await reaches(downloadId, "failed");
    expect(await client("status", { downloadId })).toMatchObject({ state: "failed", error: expect.stringMatching(/^SABnzbd: Download failed - Not on your server/) });
    // Repeated status/list reads must not emit duplicate DownloadFailed events.
    await client("status", { downloadId });
    await client("list");
    const failedEvents = (await kernel.bus.read({ correlationId: "sab-fail-1" }))
      .filter((event) => event.type === "dev.tantalar.event.download.failed");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]!.payload).toMatchObject({
      downloadId,
      itemKey: "movie-example",
      state: "failed",
      error: expect.stringMatching(/^SABnzbd: Download failed - Not on your server/),
    });
    expect(JSON.stringify(failedEvents)).not.toContain(apiKey);

    articles.set(id, { name: "Example.2020.1080p.mkv", data: randomBytes(40_000) });
    expect(await client("retry", { downloadId })).toMatchObject({ downloadId, itemKey: "movie-example" });
    await reaches(downloadId, "completed");
    await expect(client("retry", { downloadId: "gone" })).rejects.toThrow(/unknown_download/);
  }, 40_000);

  it("imports a finished download when the built-in Usenet client is off", async () => {
    await kernel.supervisor.mount(manifest("dev.tantalar.plugin.movies", [MOVIES], "movies"), {});
    await kernel.supervisor.mount(manifest(LIBRARY, ["dev.tantalar.capability.importer"], "library"), {});
    const library = await new LibraryRepository(kernel.db).create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") });
    const { movieId } = await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Example", year: 2020, minimumAvailability: "announced", destinationLibraryId: library.id }) as { movieId: string };
    const id = article("good");
    const jobs = new DownloadJobStore(kernel.db);
    // The built-in torrent client is also there. A Usenet release does not go to it.
    kernel.container.register({ pluginId: "dev.tantalar.plugin.torrent-native", capability: CLIENT, invoke: async () => { throw new Error("not a Usenet client"); } });
    const release = toCandidate({ guid: "one", title: "Example.2020.1080p", kind: "nzb", downloadUrl: `${indexerUrl}/${id}?key=private`, sizeBytes: 40_000,
      publishedAt: "2026-01-01T00:00:00Z", categories: [], indexerId: "fixture" });
    const dispatched = await new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs })
      .decide({ itemKey: movieId, candidates: [release], profile: { name: "any", preferredQualities: [] }, mode: "automatic" });
    expect(dispatched.grabbed).toBe(true);
    const { downloadId } = dispatched.download!;
    await reaches(downloadId, "completed");
    for (let pass = 0; pass < 3; pass++) {
      await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
      await kernel.queueOwners.drain();
    }
    const job = (await jobs.list({ includeHistory: true })).find(row => row.providerJobId === downloadId)!;
    expect(job).toMatchObject({ state: "completed", warnings: [] });
    expect(readFileSync(job.importHandoffPath!)).toEqual(articles.get(id)!.data);
    expect(basename(job.importHandoffPath!)).toMatch(/^Example.*\.mkv$/);
  }, 40_000);

  it("says what is wrong with a key, a release or an address, and never names the key", async () => {
    await expect(client("add", { itemKey: "t", title: "T", kind: "torrent", sourceUrl: "magnet:?x" })).rejects.toThrow(/nzb releases only/);
    await expect(add("damaged")).rejects.toThrow(/^invalid_request: SABnzbd refused this NZB file/);
    await expect(add("missing")).rejects.toThrow(/^unavailable: Indexer release fetch failed \(HTTP 404\)\.$/);
    const added = await client("add", { itemKey: "movie-example", title: "Example", kind: "nzb", sourceUrl: `${indexerUrl}/${article("slow")}`, correlationId: "sab-1" });
    expect(added.state).toBe("queued");
    expect((await kernel.bus.read({ correlationId: "sab-1" })).map(event => event.type)).toContain("dev.tantalar.event.download.queued");
    expect(JSON.stringify(await kernel.bus.read({ correlationId: "sab-1" }))).not.toContain(apiKey);
    await kernel.supervisor.unmount(PLUGIN);
    await mount({ apiKey: "wrong" });
    await expect(client("list")).rejects.toThrow(/^blocked: SABnzbd refused the API key/);
    await kernel.supervisor.unmount(PLUGIN);
    await mount();
    expect((await client("list")).downloads).toHaveLength(1);
  }, 40_000);

  it.skipIf(real)("knows a download that SABnzbd took without an answer, so it is not downloaded two times", async () => {
    simulated!.loseNextAnswer();
    const { downloadId } = await add(article("slow"));
    expect((await sabnzbd("queue")).queue.slots).toHaveLength(1);
    expect((await client("list")).downloads).toMatchObject([{ downloadId: downloadId.split(":")[0], state: "downloading" }]);
    // Without the file in SABnzbd, the person reads the reason.
    simulated!.setProxy(504);
    await expect(add(article("slow"))).rejects.toThrow("SABnzbd API 504 on addfile");
  }, 60_000);

  it("keeps a title that looks like one with a password", async () => {
    const { downloadId } = await add(article("slow"), "movie-example", "Example password=2020/1080p {{x}}");
    expect((await sabnzbd("queue")).queue.slots.map((slot: { filename: string }) => slot.filename)).toEqual([`${downloadId.split(":")[0]} Example password 2020 1080p x`]);
    await client("remove", { downloadId, keepFiles: false });
  }, 60_000);

  it.skipIf(real).each([502, 200])("says that the address is wrong when a reverse proxy answers %i", async status => {
    const { downloadId } = await add(article("slow"));
    simulated!.setProxy(status);
    await expect(client("status", { downloadId })).rejects.toThrow(/^unavailable: /);
    simulated!.setProxy();
    await reaches(downloadId, "downloading");
  }, 40_000);

  // These two start from the list of the plugin, so each one shows its own fault when "add" gives a wrong ID. They are the
  // last ones, because each slow article keeps a connection of a real SABnzbd busy.
  it("pauses only the listed download that a person chose", async () => {
    await add(article("slow")); await add(article("slow"));
    await expect.poll(async () => (await client("list")).downloads.length).toBe(2);
    await client("pause", { downloadId: (await client("list")).downloads[0].downloadId });
    const { paused, slots } = (await sabnzbd("queue")).queue as { paused: boolean; slots: Array<{ status: string }> };
    expect({ all: paused, states: slots.map(slot => slot.status).sort() }).toEqual({ all: false, states: ["Downloading", "Paused"] });
  }, 40_000);

  it("removes the listed download that a person chose from SABnzbd", async () => {
    await add(article("slow")); await add(article("slow"));
    await expect.poll(async () => (await client("list")).downloads.length).toBe(2);
    await client("remove", { downloadId: (await client("list")).downloads[0].downloadId });
    await expect.poll(async () => (await sabnzbd("queue")).queue.slots.length).toBe(1);
  }, 40_000);
});
