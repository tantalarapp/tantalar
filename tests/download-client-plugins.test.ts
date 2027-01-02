/**
 * The NZBGet, Transmission and Deluge plugins against the simulated servers in tests/support, and against real ones:
 *   TEST_<APP>_URL, TEST_<APP>_USERNAME, TEST_<APP>_PASSWORD and TEST_<APP>_DOWNLOADS=<its folder for finished files, at the same path>
 *   TEST_NZBGET_NEWS_PORT=<the port of its only news server, 127.0.0.1 without TLS, which this test starts>
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { rpcUrl } from "../plugins/transmission/src/connection.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { startDeluge } from "./support/deluge-server.js";
import { startNzbget } from "./support/nzbget-server.js";
import { startNews, type Articles } from "./support/sabnzbd-server.js";
import { makeTorrent, randomMagnet } from "./support/torrent-file.js";
import { startTransmission } from "./support/transmission-server.js";

const CLIENT = "dev.tantalar.capability.download-client";
const USERNAME = "tester";
const PASSWORD = "correct horse & battery";
type App = "nzbget" | "transmission" | "deluge";
const NAMES: Record<App, string> = { nzbget: "NZBGet", transmission: "Transmission", deluge: "Deluge" };
const env = (app: App, name: string) => process.env[`TEST_${app.toUpperCase()}_${name}`];
const runs = (apps: readonly App[]) => apps.flatMap((app) => [{ app, name: NAMES[app], real: false }, ...(env(app, "URL") ? [{ app, name: NAMES[app], real: true }] : [])]);
const downloadEvent = (type: string) => `dev.tantalar.event.download.${type}`;

afterAll(cleanupTempDirectories);

/** One server of Tantalar with one plugin, and an indexer that gives files. */
function setup(app: App, real: boolean) {
  const files = new Map<string, Buffer | string>();
  const plugin = `dev.tantalar.plugin.${app}`;
  const state = { root: "", downloads: "", baseUrl: "", kernel: undefined as unknown as Kernel, indexerUrl: "" };
  let indexer: Server;
  const client = (operation: string, payload: Record<string, unknown> = {}) => state.kernel.container.resolveProvider(CLIENT, plugin).invoke(operation, payload) as Promise<any>;
  const mount = (extra: Record<string, unknown> = {}) => state.kernel.supervisor.mount({ id: plugin, version: "0.1.0", protocolVersion: 1, provides: [CLIENT], requires: [], subscriptions: [], entry: { command: `node ${resolve(`plugins/${app}/dist/plugin.js`)}` } },
    { baseUrl: state.baseUrl, ...(app === "deluge" ? {} : { username: env(app, "USERNAME") && real ? env(app, "USERNAME") : USERNAME }), password: real ? env(app, "PASSWORD") : PASSWORD, ...extra });
  const remount = async (extra: Record<string, unknown> = {}) => { await state.kernel.supervisor.unmount(plugin); await mount(extra); };
  const reaches = async (downloadId: string, wanted: string) => {
    await expect.poll(async () => (await client("status", { downloadId })).state, { timeout: 15_000, interval: 50 }).toBe(wanted);
  };
  const failures = async (correlationId: string) => (await state.kernel.bus.read({ correlationId })).filter((event) => event.type === downloadEvent("failed"));
  beforeAll(async () => {
    indexer = createServer((request, response) => {
      const found = files.get(new URL(request.url!, "http://127.0.0.1").pathname.slice(1));
      return typeof found === "string" ? response.writeHead(302, { location: found }).end() : found ? response.end(found) : response.writeHead(404).end();
    });
    await new Promise<void>((done) => indexer.listen(0, "127.0.0.1", done));
    state.indexerUrl = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => indexer.close(() => done())));
  const begin = async (start: (folder: string) => Promise<{ baseUrl: string }>) => {
    state.root = mkdtempSync(join(tmpdir(), `tantalar-${app}-test-`));
    state.downloads = real ? env(app, "DOWNLOADS")! : join(state.root, "downloads");
    mkdirSync(state.downloads, { recursive: true });
    state.baseUrl = real ? env(app, "URL")! : (await start(state.downloads)).baseUrl;
    state.kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(state.root, "test.db") } } } });
    state.kernel.scheduler.stop();
    await state.kernel.scheduler.drain();
    await mount();
  };
  const end = async () => {
    if (real) for (const { downloadId } of (await client("list")).downloads) await client("remove", { downloadId });
    await state.kernel?.shutdown();
  };
  return { files, state, client, mount, remount, reaches, failures, begin, end };
}

it("finds the RPC address of Transmission from the address that a person copies", () => {
  for (const address of ["http://apps.example:9091", "http://apps.example:9091/", "http://apps.example:9091/transmission", "http://apps.example:9091/transmission/web/", "http://apps.example:9091/transmission/rpc"]) expect(rpcUrl(address)).toBe("http://apps.example:9091/transmission/rpc");
  expect(rpcUrl("https://apps.example/bt/rpc")).toBe("https://apps.example/bt/rpc");
});

describe.each(runs(["transmission", "deluge"]))("$name (real: $real)", ({ app, name, real }) => {
  const { files, state, client, remount, reaches, failures, begin, end } = setup(app, real);
  let transmission: Awaited<ReturnType<typeof startTransmission>> | undefined, deluge: Awaited<ReturnType<typeof startDeluge>> | undefined;
  let video: Buffer, videoName: string;
  const simulated = () => (transmission ?? deluge)!;
  const add = (sourceUrl: string, extra: Record<string, unknown> = {}) => client("add", { itemKey: "movie-example", title: "Example 2020 1080p", kind: "torrent", sourceUrl, ...extra });
  const path = () => join(state.downloads, videoName);

  beforeEach(async () => {
    await begin(async (savePath) => app === "transmission" ? transmission = await startTransmission({ username: USERNAME, password: PASSWORD, savePath }) : deluge = await startDeluge({ password: PASSWORD, savePath }));
    video = randomBytes(40_000);
    videoName = `Example.2020.1080p.${randomBytes(4).toString("hex")}.mkv`;
    files.set("file", makeTorrent(video, videoName));
    files.set("link", randomMagnet());
  });
  afterEach(async () => {
    await end();
    await (transmission ?? deluge)?.stop();
    transmission = deluge = undefined;
    if (real) rmSync(path(), { force: true });
  });

  it("adds a magnet link, pauses it, resumes it and removes it", async () => {
    const source = randomMagnet();
    const added = await add(source, { itemKey: "series-example, one 100%:S01E02", correlationId: "add-1" });
    expect(added).toMatchObject({ itemKey: "series-example, one 100%:S01E02", progressPercent: 0, sizeBytes: 0 });
    expect(["queued", "downloading"]).toContain(added.state);
    expect((await state.kernel.bus.read({ correlationId: "add-1" })).map((event) => event.type)).toContain(downloadEvent("queued"));
    const { downloadId } = added;
    await reaches(downloadId, "downloading");
    await client("pause", { downloadId });
    await reaches(downloadId, "paused");
    await client("resume", { downloadId });
    await reaches(downloadId, "downloading");
    expect((await client("list")).downloads).toMatchObject([{ downloadId, itemKey: added.itemKey }]);
    await expect(add(source)).rejects.toThrow(new RegExp(`^invalid_request: ${name} refused this torrent`));
    await client("remove", { downloadId });
    await expect(client("status", { downloadId })).rejects.toThrow(/unknown_download/);
    expect((await add(source)).downloadId).not.toBe(downloadId);
  }, 30_000);

  it("finishes a torrent file, knows it after a restart, and keeps files that were there before", async () => {
    writeFileSync(path(), video, { mode: 0o666 });
    const { downloadId } = await add(`${state.indexerUrl}/file?key=private`);
    await remount();
    await reaches(downloadId, "completed");
    expect(await client("status", { downloadId })).toMatchObject({ itemKey: "movie-example", progressPercent: 100, sizeBytes: video.length, receivedBytes: video.length });
    expect(await client("completed-files", { downloadId })).toEqual({ files: [{ path: path(), sizeBytes: video.length }] });
    // A finished torrent that a person stops is still finished.
    await client("pause", { downloadId });
    await new Promise((done) => setTimeout(done, 300));
    await reaches(downloadId, "completed");
    await expect(client("remove", { downloadId, keepFiles: false })).rejects.toThrow(/^blocked: .*did not download itself/);
    await client("remove", { downloadId, keepFiles: true });
    expect(existsSync(path())).toBe(true);
    if (real) return;
    const again = await add(`${state.indexerUrl}/file`);
    await reaches(again.downloadId, "completed");
    for (const row of simulated().torrents.values()) Object.assign(row, { downloadedEver: video.length, all_time_download: video.length });
    await client("remove", { downloadId: again.downloadId, keepFiles: false });
    expect(existsSync(path())).toBe(false);
  }, 30_000);

  it("follows a link of an indexer, and accepts only one magnet link", async () => {
    expect(await add(`${state.indexerUrl}/link`)).toMatchObject({ itemKey: "movie-example" });
    await expect(add(`${state.indexerUrl}/gone?key=private`)).rejects.toThrow(/^unavailable: Indexer release fetch failed \(HTTP 404\)\.$/);
    for (const source of [`${randomMagnet()}\n${state.indexerUrl}/file`, "ftp://192.0.2.1/a.torrent", "/etc/passwd"]) await expect(add(source)).rejects.toThrow(/^invalid_request: /);
    await expect(client("add", { itemKey: "t", title: "T", kind: "nzb", sourceUrl: `${state.indexerUrl}/file` })).rejects.toThrow(/torrent releases only/);
    files.set("damaged", Buffer.from("not a torrent"));
    await expect(add(`${state.indexerUrl}/damaged`)).rejects.toThrow(/./);
    expect((await client("list")).downloads).toHaveLength(1);
  }, 30_000);

  it("does not send a wrong password again", async () => {
    await remount({ password: "wrong" });
    const before = real ? 0 : simulated().signIns();
    for (let attempt = 0; attempt < 3; attempt++) await expect(client("list")).rejects.toThrow(new RegExp(`^blocked: ${name} refused the`));
    if (!real) expect(simulated().signIns() - before).toBe(1);
    await remount();
    expect((await client("list")).downloads).toEqual([]);
  }, 30_000);

  it.skipIf(!real || app !== "deluge")("retries after a disk error", async () => {
    symlinkSync(path(), path());
    const { downloadId } = await add(`${state.indexerUrl}/file`);
    await reaches(downloadId, "failed");
    rmSync(path());
    writeFileSync(path(), video);
    await client("retry", { downloadId });
    await reaches(downloadId, "completed");
  }, 30_000);

  it.skipIf(!real || app !== "transmission")("starts a download again after its files were gone", async () => {
    writeFileSync(path(), video, { mode: 0o666 });
    const { downloadId } = await add(`${state.indexerUrl}/file`);
    await reaches(downloadId, "completed");
    await client("pause", { downloadId });
    await new Promise((done) => setTimeout(done, 500));
    rmSync(path());
    await client("resume", { downloadId });
    await reaches(downloadId, "failed");
    expect(await client("status", { downloadId })).toMatchObject({ error: expect.stringMatching(/^Transmission: No data found/) });
    await client("retry", { downloadId });
    await reaches(downloadId, "downloading");
  }, 30_000);

  it.skipIf(real)("gives the reason of a failed download one time, and retries it", async () => {
    writeFileSync(path(), video);
    const { downloadId } = await add(`${state.indexerUrl}/file`, { correlationId: "fail-1" });
    await reaches(downloadId, "completed");
    const [row] = simulated().torrents.values();
    rmSync(path());
    Object.assign(row!, app === "transmission" ? { error: 3, errorString: "No space left on device", status: 0, percentDone: 0 } : { state: "Error", message: "No space left on device", is_finished: false });
    for (let time = 0; time < 2; time++) expect(await client("status", { downloadId })).toMatchObject({ state: "failed", error: `${name}: No space left on device` });
    await client("list");
    expect((await failures("fail-1")).map((event) => event.payload)).toEqual([expect.objectContaining({ downloadId, itemKey: "movie-example", state: "failed" })]);
    simulated().setFull(true);
    await expect(client("retry", { downloadId })).rejects.toThrow(/did not start this download again/);
    simulated().setFull(false);
    writeFileSync(path(), video);
    await client("retry", { downloadId });
    await reaches(downloadId, "completed");
  }, 30_000);

  it.skipIf(real)("works again after the session ended or a proxy answered, and leaves torrents of other programs alone", async () => {
    const { downloadId } = await add(randomMagnet());
    const [own] = simulated().torrents.values();
    simulated().torrents.set("f".repeat(40), { ...own, hashString: "f".repeat(40), name: "Other", labels: ["other"] } as never);
    simulated().endSessions();
    expect((await client("list")).downloads).toHaveLength(1);
    for (const status of [502, 404, 200]) {
      simulated().setProxy(status);
      await expect(client("status", { downloadId })).rejects.toThrow(new RegExp(`^unavailable: .*${name}`));
    }
    simulated().setProxy();
    await reaches(downloadId, "downloading");
    await expect(client("remove", { downloadId: "other", keepFiles: false })).rejects.toThrow(/unknown_download/);
    expect(simulated().torrents.size).toBe(2);
  }, 30_000);

  it.skipIf(real || app !== "deluge")("waits until Deluge moved the files, and connects its web page to the daemon", async () => {
    writeFileSync(path(), video);
    const { downloadId } = await add(`${state.indexerUrl}/file`);
    await reaches(downloadId, "completed");
    const [row] = deluge!.torrents.values();
    // Deluge says "Seeding" before it starts to move the files.
    row!.is_finished = false;
    expect(await client("status", { downloadId })).toMatchObject({ state: "downloading" });
    expect(await client("completed-files", { downloadId })).toEqual({ files: [] });
    row!.is_finished = true;
    deluge!.setDaemon(false);
    await expect(client("status", { downloadId })).rejects.toThrow(/^unavailable: Deluge is not available: its web page has no connection/);
    deluge!.setDaemon(true);
    await reaches(downloadId, "completed");
  }, 30_000);
});

describe.each(runs(["nzbget"]))("$name (real: $real)", ({ real }) => {
  const { files, state, client, remount, reaches, failures, begin, end } = setup("nzbget", real);
  const articles: Articles = new Map();
  let simulated: Awaited<ReturnType<typeof startNzbget>> | undefined;
  let news: Awaited<ReturnType<typeof startNews>> | undefined;
  /** The release has one article. A "good" one arrives, a "gone" one does not exist, and a "slow" one never ends. */
  const release = (kind: "good" | "gone" | "slow") => {
    const id = `${kind}-${randomBytes(4).toString("hex")}@example.invalid`;
    const name = `Example.2020.${id.slice(5, 13)}.mkv`;
    if (kind === "good") articles.set(id, { name, data: randomBytes(40_000) });
    files.set(id, Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@example.invalid" date="1700000000" subject="&quot;${name}&quot; yEnc (1/1)"><groups><group>alt.binaries.test</group></groups><segments><segment bytes="41000" number="1">${id}</segment></segments></file></nzb>`));
    return id;
  };
  const add = (id: string, extra: Record<string, unknown> = {}) => client("add", { itemKey: "movie-example", title: "Example 2020 1080p", kind: "nzb", sourceUrl: `${state.indexerUrl}/${id}?key=private`, ...extra });

  beforeAll(async () => { if (real) news = await startNews(Number(env("nzbget", "NEWS_PORT")), articles); });
  afterAll(() => news?.stop());
  beforeEach(() => begin(async (completeFolder) => simulated = await startNzbget({ username: USERNAME, password: PASSWORD, completeFolder, articles })));
  afterEach(async () => { await end(); await simulated?.stop(); simulated = undefined; });

  it("pauses, resumes and removes one download, and leaves the others alone", async () => {
    const { downloadId, itemKey } = await add(release("slow"), { itemKey: "series-example, one 100%:S01E02", title: "Example {{one}} / 2020" });
    expect(itemKey).toBe("series-example, one 100%:S01E02");
    const other = (await add(release("slow"))).downloadId;
    await reaches(downloadId, "downloading");
    await client("pause", { downloadId });
    await reaches(downloadId, "paused");
    await reaches(other, "downloading");
    await client("resume", { downloadId });
    await reaches(downloadId, "downloading");
    expect((await client("list")).downloads).toHaveLength(2);
    await client("remove", { downloadId, keepFiles: true });
    await expect(client("status", { downloadId })).rejects.toThrow(/unknown_download/);
    if (simulated) expect(simulated.commands.slice(-3)).toEqual(["GroupResume", "GroupPauseExtraPars", "GroupParkDelete"]);
    await reaches(other, "downloading");
    if (simulated) expect(simulated.queue.map((group) => group.NZBName)).toEqual([expect.stringMatching(/^tantalar-[0-9a-f]{8} Example 2020 1080p$/)]);
  }, 40_000);

  it("knows a finished download and its file after a restart, and adds the same release again", async () => {
    const id = release("good");
    const { downloadId } = await add(id);
    await remount();
    await reaches(downloadId, "completed");
    expect(await client("status", { downloadId })).toMatchObject({ itemKey: "movie-example", progressPercent: 100 });
    const { files: finished } = await client("completed-files", { downloadId });
    expect(finished).toEqual([{ path: expect.stringContaining(join(state.downloads, "")), sizeBytes: 40_000 }]);
    expect(readFileSync(finished[0].path)).toEqual(articles.get(id)!.data);
    await expect(client("pause", { downloadId })).rejects.toThrow(/^invalid_request: /);
    await expect(client("remove", { downloadId, keepFiles: false })).rejects.toThrow(/^blocked: /);
    // Another release with the same title has a folder of its own.
    const other = (await add(release("good"))).downloadId;
    await reaches(other, "completed");
    expect((await client("completed-files", { downloadId: other })).files).toHaveLength(1);
    // The duplicate check of NZBGet does not stop a release that Tantalar chose.
    const again = await add(id);
    await reaches(again.downloadId, "completed");
    await client("remove", { downloadId, keepFiles: true });
    await reaches(again.downloadId, "completed");
    expect(existsSync(finished[0].path)).toBe(true);
  }, 40_000);

  it("gives the reason of a failed download one time, and starts it again as the same download", async () => {
    const id = release("gone");
    const { downloadId } = await add(id, { correlationId: "fail-1" });
    await reaches(downloadId, "failed");
    for (let time = 0; time < 2; time++) expect(await client("status", { downloadId })).toMatchObject({ error: "NZBGet: FAILURE/HEALTH", progressPercent: 0 });
    await client("list");
    expect((await failures("fail-1")).map((event) => event.payload)).toEqual([expect.objectContaining({ downloadId, itemKey: "movie-example", error: "NZBGet: FAILURE/HEALTH" })]);
    await expect(client("remove", { downloadId, keepFiles: true })).rejects.toThrow(/can delete files/);
    await reaches(downloadId, "failed");
    articles.set(id, { name: "Example.2020.mkv", data: randomBytes(40_000) });
    expect(await client("retry", { downloadId })).toMatchObject({ downloadId });
    await reaches(downloadId, "completed");
  }, 40_000);

  it("says what is wrong with a file or a password, and never names the password", async () => {
    files.set("damaged", Buffer.from("not an NZB"));
    await expect(add("damaged")).rejects.toThrow(/^invalid_request: NZBGet refused this NZB file/);
    expect((await client("list")).downloads).toEqual([]);
    await expect(add("gone")).rejects.toThrow(/^unavailable: Indexer release fetch failed \(HTTP 404\)\.$/);
    await expect(client("add", { itemKey: "t", title: "T", kind: "torrent", sourceUrl: "magnet:?x" })).rejects.toThrow(/nzb releases only/);
    await remount({ password: "wrong-private" });
    await expect(client("list")).rejects.toThrow(/^blocked: NZBGet refused the sign-in\. Check the address, user name and password\.$/);
    await remount();
  }, 40_000);

  it.skipIf(real)("knows a download that NZBGet took without an answer, and works again after an outage", async () => {
    simulated!.loseNextAnswer();
    const { downloadId } = await add(release("slow"));
    expect(simulated!.queue).toHaveLength(1);
    for (const status of [502, 404, 200]) {
      simulated!.setProxy(status);
      await expect(client("status", { downloadId })).rejects.toThrow(/^unavailable: .*NZBGet/);
    }
    simulated!.setProxy();
    await reaches(downloadId, "downloading");
    simulated!.history.push({ ...simulated!.queue[0]!, NZBID: 99, Status: "SUCCESS/ALL", Parameters: [] });
    expect((await client("list")).downloads).toHaveLength(1);
  }, 40_000);
});
