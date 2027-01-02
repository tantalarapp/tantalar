/** A connection test of settings that are not saved, and base addresses with and without "/api". No network: all data is invented. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";

const CAPS = `<caps><categories><category id="2000" name="Movies"/></categories><searching><search available="yes"/></searching></caps>`;
const FEED = `<rss><channel><item><guid>one</guid><title>Example Film 2020</title><link>https://files.invalid/one</link></item></channel></rss>`;
const KEY = "fixture-saved-key";
const SITE = `id: harbour
name: Harbour Films
type: public
settings: []
links: [https://harbour.example/]
caps:
  categorymappings:
    - {id: 1, cat: Movies}
  modes:
    search: [q]
search:
  paths:
    - path: list
  rows:
    selector: tr
  fields:
    title:
      selector: a
    download:
      selector: a
      attribute: href
`;

let db: Kysely<Db>;
let service: IndexerSettingsService;
let asked: URL[];
let answer: (url: URL) => { status: number; body: string; retryAfter?: string };

beforeEach(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-draft-")), "test.db") });
  await migrate(db);
  service = new IndexerSettingsService(db);
  asked = [];
  // Only the exact API address answers, as at a real indexer.
  answer = url => !/^(\/proxy)?\/api$/.test(url.pathname) ? { status: 404, body: "<html>Not found. Authentication is on another page.</html>" }
    : { status: 200, body: url.searchParams.get("t") === "caps" ? CAPS : FEED };
  service.setTransport(async address => { const url = new URL(address); asked.push(url); return answer(url); });
});
afterEach(async () => { await db.destroy(); cleanupTempDirectories(); });

const documents = () => db.selectFrom("plugin_documents").select(["pluginId", "docKey", "doc"]).orderBy("pluginId").orderBy("docKey").execute();
const add = (baseUrl: string, more = {}) => service.add({ name: baseUrl, protocol: "newznab", baseUrl, apiKey: KEY, limits: { spacingSeconds: 0 }, ...more });

describe("base addresses", () => {
  it.each(["https://index.invalid", "https://index.invalid/", "https://index.invalid/api", "https://index.invalid/api/", "https://index.invalid/proxy", "https://index.invalid/proxy/api/"])("uses one API address for tests, searches and new uploads of %s", async baseUrl => {
    expect(await service.testDraft({ protocol: "newznab", baseUrl, apiKey: KEY })).toMatchObject({ ok: true });
    const { id } = await add(baseUrl);
    expect(await service.test(id)).toMatchObject({ ok: true });
    expect((await service.search({ query: "example", mode: "interactive" })).releases).toHaveLength(1);
    expect((await service.newUploads())[0]).toMatchObject({ state: "read" });
    expect(new Set(asked.map(url => url.pathname))).toEqual(new Set([baseUrl.includes("proxy") ? "/proxy/api" : "/api"]));
    expect(asked).toHaveLength(4);
  });
});

describe("a test of settings that are not saved", () => {
  it("saves nothing for a new indexer, whatever the answer is", async () => {
    const draft = { protocol: "newznab" as const, baseUrl: "https://index.invalid/api", apiKey: KEY };
    const passed = await service.testDraft(draft);
    expect(passed).toMatchObject({ ok: true, categoryCount: 1, searchModes: ["search"] });
    expect(passed).not.toHaveProperty("caps");
    answer = () => ({ status: 429, body: "", retryAfter: "600" });
    expect(await service.testDraft(draft)).toMatchObject({ ok: false, detail: expect.stringContaining("HTTP 429") });
    answer = () => ({ status: 401, body: KEY });
    const refused = await service.testDraft(draft);
    expect(refused).toMatchObject({ ok: false, code: "auth_failed" });
    expect(JSON.stringify([passed, refused])).not.toContain(KEY);
    expect(await documents()).toEqual([]);
  });

  it("tells a missing address apart from no answer", async () => {
    const draft = { protocol: "newznab" as const, baseUrl: "https://index.invalid/wrong", apiKey: KEY };
    expect(await service.testDraft(draft)).toMatchObject({ ok: false, code: "unavailable", detail: "provider returned HTTP 404" });
    service.setTransport(async address => { throw Object.assign(new TypeError(`failed ${address}`), { cause: { code: "ENOTFOUND" } }); });
    const silent = await service.testDraft(draft);
    expect(silent).toMatchObject({ ok: false, code: "unavailable", detail: "The indexer could not be reached (ENOTFOUND)." });
    expect(JSON.stringify(silent)).not.toContain(KEY);
  });

  it("uses the saved key only at the saved server", async () => {
    const { id } = await add("https://index.invalid");
    const before = (await documents()).find(row => row.docKey === id && row.pluginId === "dev.tantalar.core.indexers");
    expect(await service.testDraft({ id, protocol: "newznab", baseUrl: "https://index.invalid/proxy", apiKey: " " })).toMatchObject({ ok: true });
    expect(asked[0]!.searchParams.get("apikey")).toBe(KEY);
    for (const baseUrl of ["https://other.invalid", "http://index.invalid", "https://index.invalid:8443"]) {
      await expect(service.testDraft({ id, protocol: "newznab", baseUrl }), baseUrl).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(asked).toHaveLength(1);
    expect(await service.testDraft({ id, protocol: "newznab", baseUrl: "https://other.invalid", apiKey: "typed-key" })).toMatchObject({ ok: true });
    expect(asked[1]!.searchParams.get("apikey")).toBe("typed-key");
    expect((await documents()).find(row => row.docKey === id && row.pluginId === "dev.tantalar.core.indexers")).toEqual(before);
  });

  it("does not change what is known about the saved indexer", async () => {
    const { id } = await add("https://index.invalid");
    await service.test(id);
    const before = await service.get(id);
    expect(await service.testDraft({ id, protocol: "newznab", baseUrl: "https://index.invalid/wrong" })).toMatchObject({ ok: false });
    expect(await service.testDraft({ id, protocol: "newznab", baseUrl: "https://index.invalid", apiKey: "other" })).toMatchObject({ ok: true });
    expect(await service.get(id)).toEqual(before);
    // The request to the same account still counts as a test.
    expect((await service.activity(id)).day.test).toBe(2);
  });

  it("cannot go around a pause of the same account", async () => {
    const { id } = await add("https://index.invalid/api");
    answer = () => ({ status: 429, body: "", retryAfter: "600" });
    await service.test(id);
    expect(asked).toHaveLength(1);
    for (const draft of [{ id, baseUrl: "https://index.invalid/proxy" }, { baseUrl: "https://index.invalid/", apiKey: KEY }]) {
      expect(await service.testDraft({ protocol: "newznab", ...draft })).toMatchObject({ ok: false, detail: expect.stringContaining("paused until") });
    }
    expect(asked).toHaveLength(1);
  });

  it("refuses addresses that a save refuses, without a request", async () => {
    for (const baseUrl of ["not a url", "ftp://index.invalid", "file:///etc/hosts", "https://user:word@index.invalid"]) {
      await expect(service.testDraft({ protocol: "newznab", baseUrl, apiKey: KEY }), baseUrl).rejects.toMatchObject({ statusCode: 400 });
    }
    await expect(service.testDraft({ id: "missing", protocol: "newznab", baseUrl: "https://index.invalid" })).rejects.toMatchObject({ statusCode: 404 });
    expect(asked).toEqual([]);
  });

  it("tests a site file in the protected worker and saves nothing", async () => {
    const jobs: unknown[] = [];
    service.setSiteRunner(async job => { jobs.push(job); return { releases: [{}] } as never; });
    const draft = { protocol: "site" as const, baseUrl: "https://harbour.example/" };
    expect(await service.testDraft({ ...draft, siteFile: SITE })).toMatchObject({ ok: true, detail: "found 1 release" });
    expect(jobs).toEqual([expect.objectContaining({ kind: "search", baseUrl: "https://harbour.example/", source: SITE })]);
    await expect(service.testDraft(draft)).rejects.toMatchObject({ statusCode: 400 });
    expect(asked).toEqual([]);
    expect(await documents()).toEqual([]);
  });
});

it("lets only an administrator with a CSRF token start a test", async () => {
  const auth = new AuthService(db);
  const app = await buildServer({
    auth, db, bus: new EventBus(db), supervisor: { list: () => [] } as unknown as Supervisor, container: new ServiceContainer(), ready: () => true, indexerSettings: service,
  });
  try {
    const signIn = async (username: string, role: "admin" | "viewer") => {
      await auth.createUser(username, "password-fixture-1", role);
      const reply = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: "password-fixture-1" } });
      const csrf = reply.json().csrfToken as string;
      const session = reply.cookies.find(cookie => cookie.name === "tantalar_session")!.value;
      return { cookie: `tantalar_session=${session}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf };
    };
    const admin = await signIn("admin", "admin");
    const send = (headers: Record<string, string>, body = {}) => app.inject({ method: "POST", url: "/api/v1/indexers/test", headers, payload: { protocol: "newznab", baseUrl: "https://index.invalid/api", apiKey: KEY, ...body } });
    expect((await send({})).statusCode).toBe(401);
    expect((await send(await signIn("viewer", "viewer"))).statusCode).toBe(403);
    expect((await send({ cookie: admin.cookie })).statusCode).toBe(403);
    expect((await send(admin, { baseUrl: "ftp://index.invalid" })).statusCode).toBe(400);
    expect(asked).toEqual([]);
    const passed = await send(admin);
    expect(passed.statusCode).toBe(200);
    expect(passed.json()).toMatchObject({ ok: true });
    expect(passed.body).not.toContain(KEY);
    expect(await service.list()).toEqual([]);
  } finally { await app.close(); }
});
