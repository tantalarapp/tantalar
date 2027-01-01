/** Indexer answers, connection tests and addresses with the real indexer service and fake providers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { PluginDocumentStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { boot } from "../apps/server/src/kernel.js";
import { searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";
import { parseResults } from "../plugins/indexer-torznab-newznab/src/wire.js";

let db: Kysely<Db>;
let service: IndexerSettingsService;
let container: ServiceContainer;
let body: string;
const item = (title: string) => `<item><title>${title}</title><guid>guid-${title}</guid><pubDate>Sat, 05 Dec 2026 10:00:00 +0000</pubDate><enclosure url="https://fixture.invalid/1.nzb" length="2000000000"/></item>`;
const feed = (...titles: string[]) => `<rss><channel>${titles.map(item).join("")}</channel></rss>`;
const query = { mode: "interactive", query: "Fixture Movie", categories: [1000] };

beforeEach(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
  await migrate(db);
  body = feed();
  service = new IndexerSettingsService(db);
  await service.add({ limits: { spacingSeconds: 0 }, name: "Fixture", protocol: "newznab", baseUrl: "https://fixture.invalid", apiKey: "SECRET-API-KEY" });
  service.setTransport(async () => ({ status: 200, body }));
  container = new ServiceContainer();
  container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async (_, input) => service.search(input) });
  container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
    invoke: async () => ({ movieId: "movie-1", title: "Fixture Movie", year: 2024, monitored: true, availableAt: "2024-01-01", minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] } }) });
});
afterEach(async () => { await db.destroy(); });

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const answers = [
  ["an API error with HTTP 200", `${XML}<error code="100" description="Incorrect user credentials SECRET-API-KEY"/>`, "auth_failed"],
  ["a request limit error with HTTP 200", `${XML}<error code="500" description="Request limit reached"/>`, "rate_limited"],
  ["an unknown error with HTTP 200", "<error description='Unknown error'></error>", "unavailable"],
  ["an HTML page with HTTP 200", "<!DOCTYPE html><html><body>Checking your browser</body></html>", "parse_error"],
] as const;

describe("indexer answers", () => {
  it.each(answers)("reports %s as an indexer failure, not as zero releases", async (_name, answer) => {
    body = answer;
    const result = await searchManagedReleases(container, new ReleaseDecisionStore(db), "movie", "movie-1", "interactive");
    expect(result.failures).toHaveLength(1);
  });

  it.each(answers)("gives the reason of %s without the API key", async (_name, answer, code) => {
    body = answer;
    const failure = await service.search(query).then(() => null, (error: Error & { code?: string }) => error);
    expect(failure).toMatchObject({ code, message: expect.stringMatching(/^Fixture: the indexer /) });
    expect(failure!.message).not.toContain("SECRET-API-KEY");
  });

  it.each(answers)("refuses %s in the parser that the indexer plugin also uses", (_name, answer, code) => {
    expect(() => parseResults(answer, "torrent")).toThrow(expect.objectContaining({ code }));
  });

  it("reads past thousands of comments before the root without a delay", () => {
    const comments = `${XML}${"<!-- a -->\n".repeat(5_000)}`;
    const started = performance.now();
    expect(parseResults(`${comments}${feed("Fixture.Movie")}`, "nzb")).toHaveLength(1);
    expect(() => parseResults(`${comments}<error code="100"/>`, "nzb")).toThrow(expect.objectContaining({ code: "auth_failed" }));
    expect(() => parseResults("<!-- never closed <error code='100'/>", "nzb")).toThrow(expect.objectContaining({ code: "parse_error" }));
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("still accepts a feed without releases", async () => {
    await expect(service.search(query)).resolves.toMatchObject({ releases: [] });
    body = `${XML}<rss version="2.0"><channel><title>error</title></channel></rss>`;
    await expect(service.search(query)).resolves.toMatchObject({ releases: [] });
  });

  it("shows a wrong key in the connection test when the indexer answers with HTTP 200", async () => {
    body = answers[0][1];
    const outcome = await service.test((await service.list())[0]!.id);
    expect(outcome).toMatchObject({ ok: false, code: "auth_failed" });
    expect(JSON.stringify(outcome)).not.toContain("SECRET-API-KEY");
  });
});

describe("the report of a failed indexer", () => {
  const reports: string[] = [];
  beforeEach(() => {
    reports.length = 0;
    service.setOnSearchFailure?.(async failure => { reports.push(failure.code); });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const search = (answer: string) => { body = answer; return service.search(query).then(() => "", (error: Error) => error.message); };

  it("comes one time in 15 minutes for the same problem, and again after a success", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (let i = 0; i < 3; i++) expect(await search(answers[0][1])).toMatch(/^Fixture: the indexer rejected/);
    expect(reports).toEqual(["auth_failed"]);
    await search(answers[1][1]);
    expect(reports).toEqual(["auth_failed", "rate_limited"]);
    now += 15 * 60_000;
    expect(await search(answers[0][1])).toContain("paused until");
    now += 45 * 60_000;
    await search(answers[0][1]);
    expect(reports).toEqual(["auth_failed", "rate_limited", "auth_failed"]);
    await search(feed());
    await search(answers[0][1]);
    expect(reports).toHaveLength(4);
  });

  it("does not come for the search limit that a person set", async () => {
    await service.update((await service.list())[0]!.id, { limits: { maxSearchesPerWindow: 1 } });
    await search(answers[0][1]);
    expect(await search(answers[0][1])).toBe("Tantalar paused searches on Fixture. The account reached its limit of 1 search in 60 seconds, set in Indexers under Account limits");
    expect(reports).toEqual(["auth_failed"]);
  });
});

describe("a change during the connection test", () => {
  const CAPS = '<caps><searching><search available="yes"/></searching><categories><category id="2000" name="Movies"/></categories></caps>';
  async function during(change: (id: string) => Promise<unknown>) {
    const { id } = (await service.list())[0]!;
    let answer!: () => void;
    const waiting = new Promise<void>(done => { answer = done; });
    service.setTransport(async () => { await waiting; return { status: 200, body: CAPS }; });
    const test = service.test(id);
    await new Promise(done => setTimeout(done, 20));
    await change(id);
    answer();
    return test;
  }

  it("does not bring a deleted indexer back", async () => {
    const outcome = await during(id => service.delete(id));
    expect(await service.list()).toEqual([]);
    expect(outcome.ok).toBe(false);
  });

  it("keeps a new key and address", async () => {
    const outcome = await during(id => service.update(id, { baseUrl: "https://new.invalid", apiKey: "NEW-KEY" }));
    expect(outcome.ok).toBe(false);
    const [saved] = await service.list();
    expect(saved!.baseUrl).toBe("https://new.invalid");
    expect(saved!.capabilities).toBeUndefined();
  });

  it("keeps a switched-off indexer off and saves what the test found", async () => {
    const outcome = await during(id => service.setEnabled(id, false));
    expect((await service.list())[0]).toMatchObject({ enabled: false, capabilities: { searchModes: ["search"] } });
    expect(outcome.ok).toBe(true);
  });
});

describe("an indexer that does not answer", () => {
  const listen = async (server: Server) => {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("does not hold back the results of the other indexers", async () => {
    const silent = createServer(() => undefined);
    // This one sends the headers at once and then nothing.
    const stalled = createServer((_request, response) => { response.writeHead(200); response.write("<rss>"); });
    const live = createServer((_request, response) => response.end(feed("Fixture.Movie.2024.1080p.WEB-ONE")));
    try {
      const real = new IndexerSettingsService(db);
      for (const indexer of await real.list()) await real.delete(indexer.id);
      for (const [name, server] of [["Silent", silent], ["Stalled", stalled], ["Live", live]] as const) {
        await real.add({ name, protocol: "newznab", baseUrl: await listen(server), apiKey: "SECRET-API-KEY" });
      }
      const failures: Array<{ name: string; message: string }> = [];
      real.setOnSearchFailure?.(async failure => { failures.push(failure); });
      const answer = await Promise.race([
        real.search(query).then(result => result.releases.length),
        new Promise<string>(done => setTimeout(() => done("no answer after 15 s"), 15_000)),
      ]);
      expect(answer).toBe(1);
      expect(failures.map(failure => failure.message)).toEqual(["Silent did not answer within 10 seconds", "Stalled did not answer within 10 seconds"]);
    } finally { for (const server of [silent, stalled, live]) { server.closeAllConnections(); server.close(); } }
  }, 30_000);

  it("is named on the release page next to the results of the others", async () => {
    const broken = createServer((_request, response) => response.end(answers[1][1]));
    const live = createServer((_request, response) => response.end(feed("Fixture.Movie.2024.1080p.WEB-ONE")));
    const root = await mkdtemp(join(tmpdir(), "tantalar-indexer-answers-"));
    const kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
    kernel.scheduler.stop();
    try {
      kernel.container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
        invoke: async () => ({ movieId: "movie-1", title: "Fixture Movie", year: 2024, monitored: true, availableAt: "2024-01-01", minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] } }) });
      const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
      const base = await kernel.listen("127.0.0.1", 0);
      const headers = { "content-type": "application/json", cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
      for (const [name, server] of [["Broken", broken], ["Live", live]] as const) {
        const saved = await fetch(`${base}/api/v1/indexers`, { method: "POST", headers, body: JSON.stringify({ name, protocol: "newznab", baseUrl: await listen(server), apiKey: "SECRET-API-KEY" }) });
        expect(saved.status).toBe(201);
      }
      // The second search names it too, but the event log has one entry for both.
      for (let i = 0; i < 2; i++) {
        const response = await fetch(`${base}/api/v1/acquisition/managed/movie/movie-1/releases`, { headers });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(JSON.parse(text).releases).toHaveLength(1);
        expect(JSON.parse(text).failures).toEqual([expect.objectContaining({ name: "Broken", reason: "rate_limited", message: expect.stringMatching(/^Broken: .*limit/) })]);
        expect(text).not.toContain("SECRET-API-KEY");
      }
      expect(await kernel.db.selectFrom("events").select("eventId").where("type", "=", "dev.tantalar.event.indexer.provider.error").execute()).toHaveLength(1);
    } finally { await kernel.shutdown(); await rm(root, { recursive: true, force: true }); for (const server of [broken, live]) { server.closeAllConnections(); server.close(); } }
  }, 30_000);
});

describe("an address with a user name and password", () => {
  const address = "http://reader:proxy-pass@127.0.0.1:9";
  const secrets = /SECRET-API-KEY|proxy-pass|reader/;
  /** Older versions accepted such an address. */
  async function savedBefore(baseUrl: string): Promise<string> {
    const [{ id }] = await service.list() as [{ id: string }];
    const store = new PluginDocumentStore(db), owner = "dev.tantalar.core.indexers";
    await store.put(owner, id, { ...(await store.get(owner, id))!.doc as object, baseUrl });
    return id;
  }

  it("never appears in a connection test or in the list", async () => {
    const id = await savedBefore(address);
    // fetch refuses such an address and quotes it in the message.
    service.setTransport(async url => { const response = await fetch(url); return { status: response.status, body: await response.text() }; });
    expect.soft(JSON.stringify(await service.test(id))).not.toMatch(secrets);
    expect.soft(JSON.stringify(await service.list())).not.toMatch(secrets);
    const failure = await service.search(query).then(() => "", (error: Error) => error.message);
    expect(failure).toMatch(/^Fixture could not be reached/);
    expect(failure).not.toMatch(secrets);
  });

  it("accepts a percent sign in a saved password", async () => {
    const id = await savedBefore("http://reader:50%off@127.0.0.1:9");
    expect(await service.test(id)).toMatchObject({ probedUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:9\//) });
    expect((await service.get(id)).baseUrl).toBe("http://127.0.0.1:9");
  });

  it("is refused for a new indexer and for a new address of a saved one", async () => {
    const [{ id }] = await service.list() as [{ id: string }];
    for (const attempt of [
      service.add({ name: "Behind a proxy", protocol: "torznab", baseUrl: address, apiKey: "SECRET-API-KEY" }),
      service.update(id, { baseUrl: address }),
      service.update(id, { baseUrl: "https://reader:proxy pass@bad host" }),
    ]) {
      const failure = await attempt.then(() => null, (error: Error & { statusCode?: number }) => error);
      expect(failure).toMatchObject({ statusCode: 400 });
      expect(failure!.message).not.toMatch(secrets);
    }
    expect(await service.list()).toEqual([expect.objectContaining({ baseUrl: "https://fixture.invalid" })]);
  });

  it("keeps working for a saved indexer, also after another setting changes", async () => {
    const requests: Array<{ url?: string; authorization?: string }> = [];
    const server = createServer((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      response.end(feed("Fixture.Movie.2024.1080p.WEB-ONE"));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const id = await savedBefore(`http://reader:proxy%40pass@127.0.0.1:${port}`);
      const real = new IndexerSettingsService(db);
      const shown = (await real.get(id)).baseUrl;
      expect(shown).toBe(`http://127.0.0.1:${port}`);
      await real.update(id, { name: "Renamed", baseUrl: shown });
      expect((await real.search(query)).releases).toHaveLength(1);
      expect(requests).toEqual([{ url: expect.stringContaining("apikey=SECRET-API-KEY"), authorization: `Basic ${Buffer.from("reader:proxy@pass").toString("base64")}` }]);
    } finally { server.closeAllConnections(); server.close(); }
  });
});
