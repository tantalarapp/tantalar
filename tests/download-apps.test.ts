/**
 * Each download app from its settings to an imported file, through the HTTP API of the whole server with both
 * built-in downloaders on. The apps are simulated. The same steps run against real ones with the variables that
 * tests/sabnzbd-client.test.ts, tests/qbittorrent-client.test.ts and tests/download-client-plugins.test.ts name.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DownloadJobStore, LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { GrabPipeline, toCandidate } from "../apps/server/src/acquisition/pipeline.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { startDeluge } from "./support/deluge-server.js";
import { startNzbget } from "./support/nzbget-server.js";
import { startNews, startSabnzbd, type Articles } from "./support/sabnzbd-server.js";
import { startQbittorrent } from "./support/qbittorrent-server.js";
import { makeTorrent } from "./support/torrent-file.js";
import { startTransmission } from "./support/transmission-server.js";

type App = "sabnzbd" | "nzbget" | "qbittorrent" | "transmission" | "deluge";
const MOVIES = "dev.tantalar.capability.automation.movies";
const plugin = (name: string, config: Record<string, unknown> = {}) => ({ [`dev.tantalar.plugin.${name}`]: { enabled: true, manifestPath: `plugins/${name}/manifest.json`, config } });
const NAMES: Record<App, string> = { sabnzbd: "SABnzbd", nzbget: "NZBGet", qbittorrent: "qBittorrent", transmission: "Transmission", deluge: "Deluge" };
const env = (app: App, name: string) => process.env[`TEST_${app.toUpperCase()}_${name}`];

afterAll(cleanupTempDirectories);

const runs = (Object.keys(NAMES) as App[]).flatMap((app) => [{ app, name: NAMES[app], real: false }, ...(env(app, "URL") ? [{ app, name: NAMES[app], real: true }] : [])]);

describe.each(runs)("$name settings (real: $real)", ({ app, name, real }) => {
  const usenet = app === "sabnzbd" || app === "nzbget";
  const kind = usenet ? "usenet" : "torrent";
  const pluginId = `dev.tantalar.plugin.${app}`;
  const secret = real ? (env(app, "KEY") ?? env(app, "PASSWORD"))! : "a-private & secret value";
  const username = app === "sabnzbd" || app === "deluge" ? undefined : (real && env(app, "USERNAME")) || "admin";
  const articles: Articles = new Map();
  let root: string, finished: string, kernel: Kernel, address: string, indexer: Server, indexerUrl: string, baseUrl: string;
  let sabnzbd: Awaited<ReturnType<typeof startSabnzbd>> | undefined, nzbget: Awaited<ReturnType<typeof startNzbget>> | undefined;
  let qbittorrent: Awaited<ReturnType<typeof startQbittorrent>> | undefined, transmission: Awaited<ReturnType<typeof startTransmission>> | undefined, deluge: Awaited<ReturnType<typeof startDeluge>> | undefined;
  const simulated = () => (sabnzbd ?? nzbget ?? qbittorrent ?? transmission ?? deluge)!;
  let news: Awaited<ReturnType<typeof startNews>> | undefined;
  let exportConfig: () => Promise<unknown>;
  let call: (method: string, path: string, body?: unknown, csrf?: boolean) => Promise<{ status: number; body: any; text: string }>;
  const torrents = new Map<string, Buffer>();
  const setProxy = (status?: number) => simulated().setProxy(status);
  const draft = (extra: Record<string, unknown> = {}) => ({ baseUrl, ...(username ? { username } : {}), secret, ...extra });
  const row = async () => (await call("GET", "/downloads/apps")).body.apps.find((item: { app: string }) => item.app === app);
  const connect = async (extra: Record<string, unknown> = {}) => {
    const reply = await call("PUT", `/downloads/apps/${app}`, { ...draft(), use: true, ...extra });
    expect(reply).toMatchObject({ status: 200 });
    return reply;
  };
  const jobs = () => new DownloadJobStore(kernel.db);

  async function start(fileApps = {}): Promise<void> {
    kernel = await boot({ env: {}, cliOverrides: {
      database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } },
      plugins: { set: { ...plugin("movies"), ...plugin("library"), ...plugin("usenet-native"), ...plugin("torrent-native", { trackerMode: "disabled" }), ...fileApps } },
    } });
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    address = await kernel.listen("127.0.0.1", 0);
    if (!(await kernel.db.selectFrom("users").select("username").execute()).length) await kernel.auth.createUser("admin", "password-admin-1", "admin");
    const login = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password: "password-admin-1" }) });
    const session = login.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).find((cookie) => cookie!.startsWith("tantalar_session="));
    const { csrfToken } = await login.json() as { csrfToken: string };
    exportConfig = async () => {
      const response = await fetch(`${address}/api/v1/system/configuration`, { headers: { cookie: session! } });
      expect(response.status).toBe(200);
      return response.json();
    };
    call = async (method, path, body, csrf = true) => {
      const response = await fetch(`${address}/api/v1${path}`, { method, headers: { cookie: `${session}; tantalar_csrf=${csrfToken}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }), ...(method !== "GET" && csrf ? { "x-csrf-token": csrfToken } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      // No answer of these routes may hold the key or the password.
      expect(text).not.toContain(secret);
      return { status: response.status, body: text ? JSON.parse(text) : null, text };
    };
  }

  /** A release that the app can finish, or one that never ends. */
  function release(kind: "good" | "slow", guid: string = kind) {
    const id = `${kind}-${randomBytes(4).toString("hex")}`;
    const data = randomBytes(40_000);
    const file = `Example.2020.1080p.${id.slice(-8)}.mkv`;
    if (usenet) {
      if (kind === "good") articles.set(`${id}@example.invalid`, { name: file, data });
    } else {
      // The file is there already, so the torrent is complete after its check. Without the file it waits for peers.
      if (kind === "good") writeFileSync(join(finished, file), data, { mode: 0o666 });
      torrents.set(id, makeTorrent(data, file));
    }
    const url = `${indexerUrl}/${usenet ? `${id}@example.invalid` : id}?key=private`;
    return { data, url, candidate: toCandidate({ guid, title: `Example.2020.1080p.${guid}`, kind: usenet ? "nzb" : "torrent", downloadUrl: url, sizeBytes: 40_000,
      publishedAt: "2026-01-01T00:00:00Z", categories: [], indexerId: "fixture" }) };
  }
  async function movie(): Promise<string> {
    const library = await new LibraryRepository(kernel.db).create({ name: "Movies", kind: "movie", rootPath: join(root, "movies") });
    return (await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Example", year: 2020, minimumAvailability: "announced", destinationLibraryId: library.id }) as { movieId: string }).movieId;
  }
  const grab = (itemKey: string, ...candidates: Array<ReturnType<typeof release>["candidate"]>) => new GrabPipeline({ bus: kernel.bus, container: kernel.container, jobs: jobs() })
    .decide({ itemKey, candidates, profile: { name: "any", preferredQualities: [] }, mode: "automatic" });
  const sync = async () => {
    await kernel.scheduler.runNow("core::download-sync").catch(() => undefined);
    await kernel.queueOwners.drain();
  };
  const job = async (providerJobId: string) => (await jobs().list({ includeHistory: true })).find((item) => item.providerJobId === providerJobId)!;

  beforeAll(async () => {
    indexer = createServer((request, response) => {
      const id = decodeURIComponent(new URL(request.url!, "http://127.0.0.1").pathname.slice(1));
      if (!usenet) return torrents.has(id) ? response.end(torrents.get(id)) : response.writeHead(404).end();
      return response.end(`<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@example.invalid" date="1700000000" subject="&quot;${articles.get(id)?.name ?? "Example.mkv"}&quot; yEnc (1/1)"><groups><group>alt.binaries.test</group></groups><segments><segment bytes="41000" number="1">${id}</segment></segments></file></nzb>`);
    });
    await new Promise<void>((done) => indexer.listen(0, "127.0.0.1", done));
    indexerUrl = `http://127.0.0.1:${(indexer.address() as AddressInfo).port}`;
    if (usenet && real) news = await startNews(Number(env(app, "NEWS_PORT")), articles);
  });
  afterAll(async () => {
    await new Promise<void>((done) => indexer.close(() => done()));
    await news?.stop();
  });
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "tantalar-download-apps-"));
    finished = real ? (env(app, "COMPLETE") ?? env(app, "DOWNLOADS"))! : join(root, "finished");
    mkdirSync(finished, { recursive: true });
    mkdirSync(join(root, "movies"));
    if (real) baseUrl = env(app, "URL")!;
    else {
      if (app === "sabnzbd") sabnzbd = await startSabnzbd({ apiKey: secret, completeFolder: finished, articles });
      if (app === "nzbget") nzbget = await startNzbget({ username: username!, password: secret, completeFolder: finished, articles });
      if (app === "qbittorrent") qbittorrent = await startQbittorrent("5.3.1", { password: secret, savePath: finished });
      if (app === "transmission") transmission = await startTransmission({ username: username!, password: secret, savePath: finished });
      if (app === "deluge") deluge = await startDeluge({ password: secret, savePath: finished });
      baseUrl = simulated().baseUrl;
    }
    await start();
  }, 60_000);
  afterEach(async () => {
    if (real && kernel.supervisor.get(pluginId)) {
      const client = kernel.container.resolveProvider("dev.tantalar.capability.download-client", pluginId);
      for (const { downloadId } of (await client.invoke("list", {}) as { downloads: Array<{ downloadId: string }> }).downloads) await client.invoke("remove", { downloadId });
    }
    await kernel?.shutdown();
    if (!real) await simulated().stop();
    sabnzbd = nzbget = qbittorrent = transmission = deluge = undefined;
  }, 60_000);

  it("tests settings that are not saved, and changes nothing", async () => {
    expect(await row()).toMatchObject({ connected: false, inUse: false, builtInRunning: true, hasSecret: false });
    expect(await call("POST", `/downloads/apps/${app}/test`, draft())).toMatchObject({ status: 200, body: { ok: true, version: expect.stringMatching(/^\d+\.\d+/), folder: finished } });
    const wrong = await call("POST", `/downloads/apps/${app}/test`, draft({ secret: "wrong" }));
    expect(wrong).toMatchObject({ status: 502, body: { error: expect.stringMatching(/refused the (?:API key|sign-in|password)/) } });
    expect(await call("POST", `/downloads/apps/${app}/test`, draft({ baseUrl: "http://127.0.0.1:9" }))).toMatchObject({ status: 502, body: { error: `${name} did not answer. Check its address.` } });
    expect(await call("POST", `/downloads/apps/${app}/test`, draft({ baseUrl: indexerUrl }))).toMatchObject({ status: 502, body: { error: expect.stringMatching(/not from|not available/) } });
    expect(await call("POST", `/downloads/apps/${app}/test`, draft({ folder: join(root, "gone") }))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/cannot read the folder .*same path/) } });
    for (const bad of ["", "files.example.com", "ftp://127.0.0.1", "http://a:b@127.0.0.1", `${baseUrl}?x=1`]) expect((await call("POST", `/downloads/apps/${app}/test`, draft({ baseUrl: bad }))).status).toBe(400);
    expect((await call("POST", `/downloads/apps/${app}/test`, draft({ secret: "" }))).status).toBe(400);
    expect((await call("POST", `/downloads/apps/${app}/test`, draft({ folder: "/" }))).status).toBe(400);
    expect((await call("POST", `/downloads/apps/${app}/test`, draft(), false)).status).toBe(403);
    expect((await fetch(`${address}/api/v1/downloads/apps`)).status).toBe(401);
    expect((await call("GET", "/downloads/apps/constructor/status")).status).toBe(404);
    expect(await row()).toMatchObject({ connected: false });
    expect(kernel.supervisor.get(pluginId)).toBeUndefined();
  }, 60_000);

  it("sends a release to the app, imports its file, and keeps the settings after a restart", async () => {
    await connect();
    expect(await row()).toMatchObject({ connected: true, source: "control", inUse: true, running: true, builtInRunning: true, hasSecret: true, folder: finished, downloads: 0 });
    expect(await call("GET", `/downloads/apps/${app}/status`)).toMatchObject({ body: { ok: true, version: expect.any(String) } });
    await kernel.shutdown();
    await start();
    expect(await row()).toMatchObject({ connected: true, inUse: true, running: true });

    const movieId = await movie();
    const good = release("good");
    const grabbed = await grab(movieId, good.candidate);
    expect(grabbed.grabbed).toBe(true);
    const { downloadId } = grabbed.download!;
    // The built-in downloader also runs, but the app is the choice.
    expect(await job(downloadId)).toMatchObject({ providerPluginId: pluginId });
    await expect.poll(async () => { await sync(); return (await job(downloadId)).importHandoffPath; }, { timeout: 20_000, interval: 200 }).toBeTruthy();
    expect(readFileSync((await job(downloadId)).importHandoffPath!)).toEqual(good.data);
    const history = (await call("GET", "/queue?includeHistory=1")).body.jobs.find((item: { title: string }) => item.title === good.candidate.release.title);
    expect(history).toMatchObject({ state: "completed", removed: true });

    const diagnostics = (await call("GET", "/system/diagnostics")).body.capabilities.downloadApps;
    expect(diagnostics).toEqual({ usenet: usenet ? { name, running: true } : null, torrent: usenet ? null : { name, running: true } });
    const log = JSON.stringify([await kernel.db.selectFrom("audit_log").selectAll().execute(), await kernel.bus.read({ limit: 500 }), await kernel.db.selectFrom("plugin_documents").selectAll().execute()]);
    expect(log).toContain("acquisition.download-app.connected");
    expect(log).not.toContain(secret);
  }, 90_000);

  it("controls a download that was added by hand, and leaves it in the app when the built-in downloader takes over", async () => {
    await connect();
    const slow = release("slow");
    const added = await call("POST", "/queue", { kind, title: "Example", sourceUrl: slow.url });
    expect(added).toMatchObject({ status: 201 });
    const { jobId } = added.body.job;
    const action = (body: Record<string, unknown>) => call("POST", `/queue/${jobId}/actions`, body);
    const state = async () => { await sync(); return (await jobs().get(jobId))!.state; };
    expect((await jobs().get(jobId))!.providerPluginId).toBe(pluginId);
    await expect.poll(state, { timeout: 15_000 }).toBe("downloading");
    expect(await action({ action: "move", step: "first" })).toMatchObject({ status: 409, body: { error: `The order of this download is set in ${name}. Change it there.` } });
    expect(await action({ action: "pause" })).toMatchObject({ status: 200 });
    await expect.poll(state, { timeout: 15_000 }).toBe("paused");

    expect((await call("DELETE", `/downloads/apps/${app}`))).toMatchObject({ status: 409, body: { error: expect.stringMatching(/still has 1 download/) } });
    expect(await call("PUT", `/downloads/apps/${app}/client`, { client: "built-in" })).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ inUse: false, connected: true, downloads: 1 });
    expect(await action({ action: "resume" })).toMatchObject({ status: 200 });
    await expect.poll(state, { timeout: 15_000 }).toBe("downloading");
    // The next one goes to the built-in downloader, which has no server here, or may not use the internet.
    await call("POST", "/queue", { kind, title: "Next", sourceUrl: release("slow").url });
    expect(await row()).toMatchObject({ downloads: 1 });

    expect(await action({ action: "remove" })).toMatchObject({ status: 200, body: { removed: true } });
    expect(await call("DELETE", `/downloads/apps/${app}`)).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ connected: false, hasSecret: false, baseUrl: "", running: false, builtInRunning: true });
    expect(readFileSync(join(root, ".secrets.json"), "utf8")).not.toContain(secret);
  }, 90_000);

  it("keeps the saved connection when new settings do not work, and never sends the saved secret to another address", async () => {
    await connect();
    expect(await call("PUT", `/downloads/apps/${app}`, draft({ secret: "wrong" }))).toMatchObject({ status: 502 });
    expect(await call("PUT", `/downloads/apps/${app}`, { ...draft(), secret: undefined, baseUrl: indexerUrl })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/again, because the address changed/) } });
    expect(await call("GET", `/downloads/apps/${app}/status`)).toMatchObject({ body: { ok: true } });
    // An empty field keeps the saved secret at the same address.
    expect(await call("PUT", `/downloads/apps/${app}`, draft({ secret: "" }))).toMatchObject({ status: 200 });
    expect(await row()).toMatchObject({ inUse: true, baseUrl });
  }, 60_000);

  it("imports after a wrong folder is corrected, without a restart", async () => {
    mkdirSync(join(root, "other"));
    await connect({ folder: join(root, "other") });
    const good = release("good");
    const { downloadId } = (await grab(await movie(), good.candidate)).download!;
    await expect.poll(async () => { await sync(); return (await job(downloadId)).warnings.join(); }, { timeout: 20_000, interval: 200 }).toContain(`finished downloads folder that Tantalar has for ${name}`);
    await connect({ folder: "" });
    expect(await call("POST", `/queue/${(await job(downloadId)).jobId}/actions`, { action: "retry" })).toMatchObject({ status: 200 });
    await expect.poll(async () => { await sync(); return (await job(downloadId)).importHandoffPath; }, { timeout: 20_000, interval: 200 }).toBeTruthy();
    expect(readFileSync((await job(downloadId)).importHandoffPath!)).toEqual(good.data);
  }, 90_000);

  it.skipIf(real)("waits for an app that is down, and does not blame the releases or use the built-in downloader", async () => {
    await connect();
    const movieId = await movie();
    const first = (await grab(movieId, release("slow").candidate)).download!;
    const { jobId } = await job(first.downloadId);
    setProxy(502);
    await expect(grab("another-movie", release("slow", "one").candidate, release("slow", "two").candidate)).rejects.toThrow(new RegExp(name));
    expect((await kernel.bus.read({ limit: 500 })).filter((event) => (event.payload as { reason?: string }).reason === "dead_release_link")).toEqual([]);
    expect(await jobs().list({ includeHistory: true })).toHaveLength(1);
    await sync();
    expect(await jobs().get(jobId)).toMatchObject({ removed: false, warnings: ["Download provider status unavailable."] });
    expect(await call("POST", `/queue/${jobId}/actions`, { action: "remove" })).toMatchObject({ status: 502, body: { error: expect.stringContaining(name) } });
    expect(await call("POST", "/queue", { kind, title: "Example", sourceUrl: release("slow").url })).toMatchObject({ status: 502, body: { error: expect.stringContaining(name) } });
    expect(await call("GET", `/downloads/apps/${app}/status`)).toMatchObject({ body: { ok: false, error: expect.stringContaining(name) } });
    setProxy();
    await expect.poll(async () => { await sync(); return (await jobs().get(jobId))!.state; }, { timeout: 15_000 }).toBe("downloading");

    // An administrator turned the plugin off. New downloads stop with the reason.
    expect((await call("POST", `/plugins/${pluginId}/actions`, { action: "disable", confirmed: true })).status).toBe(200);
    await expect(grab("another-movie", release("slow", "one").candidate)).rejects.toThrow(`${name} takes these downloads, but it is not running in Tantalar.`);
    expect((await call("GET", "/system/diagnostics")).body.capabilities.downloadApps[kind]).toEqual({ name, running: false });
    // To save the settings again turns it on, also for the next start.
    await connect({ secret: "" });
    await kernel.shutdown();
    await start();
    expect(await row()).toMatchObject({ inUse: true, running: true });
  }, 90_000);

  it.skipIf(real)("names the reason of a refusal, and finds the folder that the app uses", async () => {
    const test = async () => (await call("POST", `/downloads/apps/${app}/test`, draft())).body as { error?: string; folder?: string };
    const host = sabnzbd ?? qbittorrent ?? transmission;
    if (host) {
      host.setRefuseHost(true);
      expect((await test()).error).toMatch(qbittorrent ? /HTTP 401.*proxy.*host name/ : /refused the host name/);
      host.setRefuseHost(false);
    }
    nzbget?.setLimited(true);
    if (nzbget) expect((await test()).error).toMatch(/does not let this user control downloads/);
    nzbget?.setLimited(false);
    transmission?.setRefuseAddress(true);
    if (transmission) expect((await test()).error).toMatch(/rpc-whitelist/);
    transmission?.setRefuseAddress(false);
    (transmission ?? deluge)?.setOld(true);
    if (transmission || deluge) expect((await test()).error).toMatch(/too old for Tantalar/);
    (transmission ?? deluge)?.setOld(false);
    deluge?.setDaemon(false);
    if (deluge) expect((await test()).error).toMatch(/no connection to the Deluge daemon/);
    deluge?.setDaemon(true);

    const own = join(root, "own");
    mkdirSync(own);
    (sabnzbd ?? nzbget)?.setCategoryFolder(own);
    qbittorrent?.setCategory(own, true);
    deluge?.setMoveTo(own);
    expect(await test()).toMatchObject({ folder: transmission ? finished : own });
    (sabnzbd ?? nzbget)?.setCategoryFolder("movies");
    qbittorrent?.setCategory(own, false);
    deluge?.setMoveTo("");
    expect(await test()).toMatchObject({ folder: finished });
  }, 60_000);

  it.runIf(app === "qbittorrent" && !real)("does not send a refused password to qBittorrent again", async () => {
    qbittorrent!.setBanned(true);
    expect((await call("POST", `/downloads/apps/${app}/test`, draft())).body.error).toMatch(/too many wrong passwords/);
    qbittorrent!.setBanned(false);
    await connect();
    const before = qbittorrent!.signIns();
    qbittorrent!.endSessions();
    qbittorrent!.setBanned(true);
    for (let time = 0; time < 3; time++) expect((await call("GET", `/downloads/apps/${app}/status`)).body.ok).toBe(false);
    expect(qbittorrent!.signIns()).toBe(before + 1);
  }, 60_000);

  it.runIf(app === "transmission" && !real)("keeps two apps of one kind, and never moves new downloads to the other one by itself", async () => {
    const second = await startDeluge({ password: secret, savePath: finished });
    try {
      await connect();
      expect(await call("PUT", "/downloads/apps/deluge", { baseUrl: second.baseUrl, secret, use: true })).toMatchObject({ status: 200 });
      const inUse = async () => (await call("GET", "/downloads/apps")).body.apps.filter((item: { inUse: boolean }) => item.inUse).map((item: { app: string }) => item.app);
      expect(await inUse()).toEqual(["deluge"]);
      expect(await row()).toMatchObject({ connected: true, inUse: false, running: true });
      expect(await call("PUT", `/downloads/apps/${app}/client`, { client: "app" })).toMatchObject({ status: 200 });
      expect(await inUse()).toEqual([app]);
      expect(await call("DELETE", `/downloads/apps/${app}`)).toMatchObject({ status: 200 });
      // Deluge is still connected, but nobody chose it again.
      expect(await inUse()).toEqual([]);
      const grabbed = await grab("example-movie", release("slow").candidate).catch((error: Error) => error);
      expect(JSON.stringify(grabbed)).not.toContain("plugin.deluge");
      expect(second.torrents.size).toBe(0);
    } finally {
      await second.stop();
    }
  }, 60_000);

  it.skipIf(real || app !== "sabnzbd")("can disconnect a Control connection after restoring a backup", async () => {
    await connect();
    expect((await call("POST", "/system/configuration/import", await exportConfig())).status).toBe(200);
    await kernel.shutdown();
    await start();
    expect(await row()).toMatchObject({ running: true, source: "control" });
    expect(await call("DELETE", `/downloads/apps/${app}`)).toMatchObject({ status: 200 });
    await kernel.shutdown();
    await start();
    expect(await row()).toMatchObject({ connected: false });
  }, 60_000);

  it.skipIf(real || app !== "sabnzbd")("preserves a file connection across a Control backup and restore", async () => {
    await kernel.shutdown();
    await start(plugin(app, { baseUrl, apiKey: secret }));
    await connect();
    expect((await call("POST", "/system/configuration/import", await exportConfig())).status).toBe(200);
    await kernel.shutdown();
    await start();
    expect(await call("DELETE", `/downloads/apps/${app}`)).toMatchObject({ status: 409, text: expect.stringContaining("tantalar.yaml") });
  }, 60_000);

  it.skipIf(real || app !== "qbittorrent")("blocks plugin changes while connecting the app", async () => {
    const mount = kernel.supervisor.mount.bind(kernel.supervisor);
    let checked = false;
    const spy = vi.spyOn(kernel.supervisor, "mount").mockImplementation(async (...args) => {
      if (args[0].id === pluginId) {
        await expect(kernel.pluginInstallations.disableModule(pluginId)).rejects.toThrow("Plugin installer is busy");
        checked = true;
      }
      return mount(...args);
    });
    try {
      await connect();
      expect(checked).toBe(true);
      expect(await row()).toMatchObject({ running: true });
    } finally { spy.mockRestore(); }
  }, 60_000);

  it.skipIf(real || app !== "qbittorrent")("clears a disabled mark left by a removed file connection", async () => {
    await kernel.db.insertInto("plugin_state").values({ pluginId, state: "disabled", enabled: 0, restartCount: 0,
      updatedAt: new Date().toISOString(), installedSource: null, capabilitiesSnapshot: null, desiredConfig: null }).execute();
    await connect();
    await kernel.shutdown();
    await start();
    expect(await row()).toMatchObject({ running: true, inUse: true });
  }, 60_000);

  it.skipIf(real)("leaves a connection of tantalar.yaml as it is until Control replaces it", async () => {
    await kernel.shutdown();
    kernel = await boot({ env: {}, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } },
      plugins: { set: { ...plugin("movies"), "dev.tantalar.plugin.usenet-native": { enabled: false }, "dev.tantalar.plugin.torrent-native": { enabled: false }, ...plugin(app, { baseUrl, ...(app === "sabnzbd" ? { apiKey: secret } : { ...(username ? { username } : {}), password: secret }) }) } } } });
    kernel.scheduler.stop();
    const reply = await kernel.container.resolveProvider("dev.tantalar.capability.download-client", pluginId).invoke("connection-status", {});
    expect(reply).toMatchObject({ folder: finished });
    // Without a saved choice, the app takes the releases because the built-in downloader is off.
    const grabbed = await grab("example-movie", release("slow").candidate);
    expect(await job(grabbed.download!.downloadId)).toMatchObject({ providerPluginId: pluginId });
    expect(existsSync(join(root, ".secrets.json"))).toBe(false);
  }, 60_000);
});
