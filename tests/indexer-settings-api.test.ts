/**
 * API tests: /api/v1/indexers — add, list/get, test, enable.
 *
 * Covers:
 *  - 401 unauthenticated, 403 non-admin viewer, CSRF enforcement on cookie
 *    mutations;
 *  - admin add with validation (bad baseUrl/protocol rejected fail-closed),
 *    duplicate-name conflict, and redaction: an apikey NEVER appears in any
 *    response;
 *  - connection test through an injected transport seam: caps ok, auth
 *    failure, provider outage, unparsable body;
 *  - enable/disable flow and unknown-id 404s.
 *
 * No network: provider responses are synthetic legal fixtures (.invalid
 * hosts, invented ids).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";

const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <categories>
    <category id="2000" name="Movies"/>
  </categories>
  <searching>
    <search available="yes"/>
    <tv-search available="yes"/>
  </searching>
</caps>`;

let db: Kysely<Db>;
let auth: AuthService;
let service: IndexerSettingsService;
let address = "";
let app: Awaited<ReturnType<typeof buildServer>>;
let dir = "";
const csrfTokenRef = { current: "" };
const cookieRef = { current: "" };
const viewerCookieRef = { current: "" };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-indexers-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
  auth = new AuthService(db);
  const bus = new EventBus(db);
  const container = new ServiceContainer();
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
  const supervisor = { list: () => [] } as unknown as Supervisor;
  service = new IndexerSettingsService(db);
  // Injected transport seam: no network. .invalid host never resolves.
  let mode: "ok" | "auth" | "outage" | "garbage" = "ok";
  const setMode = (m: typeof mode) => {
    mode = m;
  };
  (globalThis as Record<string, unknown>).__setCapsMode = setMode;
  service.setTransport(async () => {
    if (mode === "auth") return { status: 401, body: "unauthorized" };
    if (mode === "outage") return { status: 503, body: "down" };
    if (mode === "garbage") return { status: 200, body: "<html>not caps</html>" };
    return { status: 200, body: CAPS_XML };
  });
  app = await buildServer({
    auth,
    db,
    bus,
    supervisor,
    container,
    ready: () => true,
    indexerSettings: service,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;
  address = `http://127.0.0.1:${port}`;
  await auth.createUser("admin", "password-admin-1", "admin");
  await auth.createUser("viewer", "password-viewer-1", "viewer");
});

afterAll(async () => {
  try {
    await app.close();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

function setCapsMode(mode: string): void {
  (globalThis as Record<string, unknown>).__setCapsMode?.(mode);
}

async function login(username: string, password: string): Promise<void> {
  const res = await fetch(`${address}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const cookie =
    setCookie
      .map((c) => c.split(";")[0])
      .find((c) => c.startsWith("tantalar_session=")) ?? "";
  csrfTokenRef.current = (await res.json() as { csrfToken: string }).csrfToken;
  if (username === "admin") cookieRef.current = cookie;
  else viewerCookieRef.current = cookie;
}

function authed(opts: { method?: string; body?: string; useViewer?: boolean; noCsrf?: boolean; bearer?: string }): Record<string, unknown> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  else {
    headers.cookie = `${opts.useViewer ? viewerCookieRef.current : cookieRef.current}; tantalar_csrf=${csrfTokenRef.current}`;
    if (!opts.noCsrf && opts.method && opts.method !== "GET") {
      headers["x-csrf-token"] = csrfTokenRef.current;
    }
  }
  return { method: opts.method ?? "GET", headers, ...(opts.body !== undefined ? { body: opts.body } : {}) };
}

describe("indexer settings API", () => {
  it("rejects unauthenticated reads", async () => {
    const res = await fetch(`${address}/api/v1/indexers`);
    expect(res.status).toBe(401);
  });

  it("shows the indexers only to an administrator", async () => {
    await login("admin", "password-admin-1");
    await login("viewer", "password-viewer-1");
    const { key } = await auth.createApiKey("queue only", ["queue.read"]);
    for (const path of ["/api/v1/indexers", "/api/v1/indexers/any"]) {
      expect((await fetch(`${address}${path}`, authed({ useViewer: true }))).status, path).toBe(403);
      expect((await fetch(`${address}${path}`, authed({ bearer: key }))).status, path).toBe(403);
    }
    expect((await fetch(`${address}/api/v1/indexers`, authed({}))).status).toBe(200);
  });

  it("forbids non-admin mutations and enforces CSRF on cookie mutations", async () => {
    await login("admin", "password-admin-1");
    await login("viewer", "password-viewer-1");
    const viewerRes = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({
        method: "POST",
        useViewer: true,
        body: JSON.stringify({ name: "Nope", protocol: "torznab", baseUrl: "https://indexer.invalid" }),
      }),
    });
    expect(viewerRes.status).toBe(403);

    const noCsrf = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({
        method: "POST",
        noCsrf: true,
        body: JSON.stringify({ name: "Nope", protocol: "torznab", baseUrl: "https://indexer.invalid" }),
      }),
    });
    expect(noCsrf.status).toBe(403);
  });

  it("adds an indexer with validation and never echoes the apikey", async () => {
    const badUrl = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({ method: "POST", body: JSON.stringify({ name: "Bad", protocol: "torznab", baseUrl: "not a url" }) }),
    });
    expect(badUrl.status).toBe(400);

    const badProto = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({ method: "POST", body: JSON.stringify({ name: "Bad", protocol: "irc", baseUrl: "https://indexer.invalid" }) }),
    });
    expect(badProto.status).toBe(400);

    const created = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({
        method: "POST",
        body: JSON.stringify({
          name: "Synthetic Torznab",
          protocol: "torznab",
          baseUrl: "https://indexer.invalid",
          apiKey: "sekret-indexer-key",
        }),
      }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    const body = JSON.parse(createdText) as { indexer: Record<string, unknown> };
    expect(createdText.includes("sekret-indexer-key")).toBe(false);
    expect(body.indexer.name).toBe("Synthetic Torznab");
    expect(body.indexer.hasApiKey).toBe(true);
    expect(body.indexer.enabled).toBe(true);
    expect(JSON.stringify(body)).not.toContain("apiKey");

    const dup = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({ method: "POST", body: JSON.stringify({ name: "synthetic torznab", protocol: "newznab", baseUrl: "https://indexer.invalid" }) }),
    });
    expect(dup.status).toBe(409);

    const listed = await fetch(`${address}/api/v1/indexers`, authed({}));
    expect(listed.status).toBe(200);
    const listText = await listed.text();
    expect(listText).toContain("Synthetic Torznab");
    expect(listText.includes("sekret-indexer-key")).toBe(false);
  });

  it("edits and deletes an indexer without exposing or accidentally clearing its key", async () => {
    const created = await fetch(`${address}/api/v1/indexers`, {
      method: "POST",
      ...authed({
        method: "POST",
        body: JSON.stringify({
          name: "Editable Newznab",
          protocol: "newznab",
          baseUrl: "https://editable.invalid/",
          apiKey: "edit-secret-1",
        }),
      }),
    });
    const id = ((await created.json()) as { indexer: { id: string } }).indexer.id;

    const viewerEdit = await fetch(`${address}/api/v1/indexers/${id}`, {
      method: "PATCH",
      ...authed({ method: "PATCH", useViewer: true, body: JSON.stringify({ name: "Nope" }) }),
    });
    expect(viewerEdit.status).toBe(403);
    const noCsrf = await fetch(`${address}/api/v1/indexers/${id}`, {
      method: "PATCH",
      ...authed({ method: "PATCH", noCsrf: true, body: JSON.stringify({ name: "Nope" }) }),
    });
    expect(noCsrf.status).toBe(403);

    const edited = await fetch(`${address}/api/v1/indexers/${id}`, {
      method: "PATCH",
      ...authed({
        method: "PATCH",
        body: JSON.stringify({
          name: "Edited Newznab",
          baseUrl: "https://edited.invalid/",
          apiKey: "",
          priority: 4,
          enabled: false,
          limits: { maxSearchesPerWindow: 12, windowMs: 120_000, retentionDays: 90, automaticPerHour: 8, automaticPerDay: 0, spacingSeconds: 0, repeatHours: 9, recoveryMinutes: 0 },
        }),
      }),
    });
    expect(edited.status).toBe(200);
    const editedText = await edited.text();
    expect(editedText).not.toContain("edit-secret-1");
    expect(JSON.parse(editedText)).toMatchObject({
      indexer: {
        name: "Edited Newznab",
        allowance: { remainingHour: 8, remainingDay: null, remainingWindow: 12, recoverAt: null, reason: null },
        baseUrl: "https://edited.invalid",
        hasApiKey: true,
        priority: 4,
        enabled: false,
        limits: { maxSearchesPerWindow: 12, windowMs: 120_000, retentionDays: 90, automaticPerHour: 8, automaticPerDay: 0, spacingSeconds: 0, repeatHours: 9, recoveryMinutes: 0 },
      },
    });

    let keptKey = false;
    const previous = service.setTransport(async (url) => {
      keptKey = url.includes("edit-secret-1");
      return { status: 200, body: CAPS_XML };
    });
    await service.test(id);
    service.setTransport(previous);
    expect(keptKey).toBe(true);

    const replaced = await fetch(`${address}/api/v1/indexers/${id}`, {
      method: "PATCH",
      ...authed({ method: "PATCH", body: JSON.stringify({ apiKey: "edit-secret-2" }) }),
    });
    expect(replaced.status).toBe(200);
    expect(await replaced.text()).not.toContain("edit-secret-2");
    let replacedKey = false;
    const restore = service.setTransport(async (url) => {
      replacedKey = url.includes("edit-secret-2");
      return { status: 200, body: CAPS_XML };
    });
    await service.test(id);
    service.setTransport(restore);
    expect(replacedKey).toBe(true);

    const removed = await fetch(`${address}/api/v1/indexers/${id}`, {
      method: "DELETE",
      ...authed({ method: "DELETE", body: "{}" }),
    });
    expect(removed.status).toBe(204);
    expect((await service.list()).some((indexer) => indexer.id === id)).toBe(false);
  });

  it("saves a safe guide address for one indexer, and refuses the others", async () => {
    const send = async (method: string, path: string, body: unknown) => {
      const response = await fetch(`${address}/api/v1/indexers${path}`, { method, ...authed({ method, body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as { indexer: { id: string; documentationUrl?: string }; error?: string } };
    };
    const base = { protocol: "torznab", baseUrl: "https://feeds.example/proxy", apiKey: "guide-secret-1" };
    const created = await send("POST", "", { ...base, name: "With guide", documentationUrl: " https://help.example/limits?page=2#daily " });
    expect(created.status).toBe(201);
    expect(created.body.indexer.documentationUrl).toBe("https://help.example/limits?page=2#daily");
    const id = created.body.indexer.id;
    const plain = await send("POST", "", { ...base, name: "Without guide" });
    expect(plain.body.indexer).not.toHaveProperty("documentationUrl");

    for (const documentationUrl of [
      "javascript:alert(1)", "http://help.example/", "//help.example/", "https://user:word@help.example/", "https://help.example/?apikey=abc",
      "https://help.example/guide-secret-1", "https://help.example/GUIDE%2Dsecret-1", "https://help.example/GUIDE%2Dsecret-1?x=%", "https://help.example/guide%252Dsecret-1",
      "https://feeds.example/proxy", "https://feeds.example/proxy/api/", "https://feeds.example/proxy/%61pi", "https://feeds.example/proxy//api", "https://feeds.example./proxy/api", `https://help.example/${"a".repeat(500)}`,
    ]) {
      const refused = await send("PATCH", `/${id}`, { documentationUrl });
      expect(refused.status, documentationUrl).toBe(400);
      expect(refused.body.error).not.toContain("guide-secret-1");
      expect((await send("POST", "", { ...base, name: "Refused", documentationUrl })).status, documentationUrl).toBe(400);
    }
    // A new key or address must not turn the saved guide into a secret or into the API.
    expect((await send("PATCH", `/${id}`, { apiKey: " limits " })).status).toBe(400);
    expect((await send("PATCH", `/${id}`, { baseUrl: "https://help.example/limits" })).status).toBe(400);
    expect((await send("PATCH", `/${id}`, { name: "Renamed" })).body.indexer.documentationUrl).toBe("https://help.example/limits?page=2#daily");

    // A record from a changed backup shows no unsafe address.
    const store = new PluginDocumentStore(db);
    const saved = (await store.get("dev.tantalar.core.indexers", id))!.doc as object;
    await store.put("dev.tantalar.core.indexers", id, { ...saved, documentationUrl: "javascript:alert(1)" });
    expect(await service.get(id)).not.toHaveProperty("documentationUrl");
    await store.put("dev.tantalar.core.indexers", id, saved);
    const cleared = await send("PATCH", `/${id}`, { documentationUrl: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.indexer).not.toHaveProperty("documentationUrl");
    for (const each of [id, plain.body.indexer.id]) await service.delete(each);
  });

  it("tests the connection through the injected seam with truthful codes", async () => {
    const listed = await fetch(`${address}/api/v1/indexers`, authed({}));
    const indexers = (JSON.parse(await listed.text()) as { indexers: Array<{ id: string }> }).indexers;
    const id = indexers[0]!.id;
    await service.update(id, { limits: { spacingSeconds: 0 } });

    setCapsMode("ok");
    const okRes = await fetch(`${address}/api/v1/indexers/${id}/test`, {
      method: "POST",
      ...authed({ method: "POST", body: "{}" }),
    });
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    const ok = JSON.parse(okText) as { ok: boolean; categoryCount?: number; probedUrl: string };
    expect(ok.ok).toBe(true);
    expect(ok.categoryCount).toBe(1);
    expect(okText.includes("sekret-indexer-key")).toBe(false);
    expect(ok.probedUrl).toContain("apikey=[REDACTED]");

    setCapsMode("auth");
    const authRes = await fetch(`${address}/api/v1/indexers/${id}/test`, {
      method: "POST",
      ...authed({ method: "POST", body: "{}" }),
    });
    const authBody = JSON.parse(await authRes.text()) as { ok: boolean; code?: string };
    expect(authBody.ok).toBe(false);
    expect(authBody.code).toBe("auth_failed");

    setCapsMode("outage");
    const outage = JSON.parse(
      await (
        await fetch(`${address}/api/v1/indexers/${id}/test`, { method: "POST", ...authed({ method: "POST", body: "{}" }) })
      ).text(),
    ) as { ok: boolean; code?: string };
    expect(outage.ok).toBe(false);
    expect(outage.code).toBe("unavailable");

    setCapsMode("garbage");
    const garbage = JSON.parse(
      await (
        await fetch(`${address}/api/v1/indexers/${id}/test`, { method: "POST", ...authed({ method: "POST", body: "{}" }) })
      ).text(),
    ) as { ok: boolean; code?: string };
    expect(garbage.ok).toBe(false);
    expect(garbage.code).toBe("parse_error");

    const unknown = await fetch(`${address}/api/v1/indexers/nope/test`, {
      method: "POST",
      ...authed({ method: "POST", body: "{}" }),
    });
    expect(unknown.status).toBe(404);
  });

  it("enables and disables an indexer durably", async () => {
    const listed = await fetch(`${address}/api/v1/indexers`, authed({}));
    const id = (JSON.parse(await listed.text()) as { indexers: Array<{ id: string }> }).indexers[0]!.id;

    const off = await fetch(`${address}/api/v1/indexers/${id}/enabled`, {
      method: "PUT",
      ...authed({ method: "PUT", body: JSON.stringify({ enabled: false }) }),
    });
    expect(off.status).toBe(200);
    expect(((await off.json()) as { indexer: { enabled: boolean } }).indexer.enabled).toBe(false);

    const fetched = await fetch(`${address}/api/v1/indexers/${id}`, authed({}));
    expect(((await fetched.json()) as { indexer: { enabled: boolean } }).indexer.enabled).toBe(false);

    const on = await fetch(`${address}/api/v1/indexers/${id}/enabled`, {
      method: "PUT",
      ...authed({ method: "PUT", body: JSON.stringify({ enabled: true }) }),
    });
    expect(on.status).toBe(200);
    expect(((await on.json()) as { indexer: { enabled: boolean } }).indexer.enabled).toBe(true);

    const missing = await fetch(`${address}/api/v1/indexers/nope/enabled`, {
      method: "PUT",
      ...authed({ method: "PUT", body: JSON.stringify({ enabled: true }) }),
    });
    expect(missing.status).toBe(404);
  });

  it("uses enabled search modes, categories and tags at runtime", async () => {
    const runtime = await service.add({
      name: "Runtime Newznab",
      protocol: "newznab",
      baseUrl: "https://runtime.invalid",
      apiKey: "runtime-secret",
      searchModes: { interactive: false, automatic: true },
      categories: [2040, 5040],
      tags: ["movies"],
    });
    let searchedUrl = "";
    const previous = service.setTransport(async (url) => {
      searchedUrl = url;
      return {
        status: 200,
        body: `<?xml version="1.0"?><rss><channel><item><title>Runtime Movie 1080p</title><guid>runtime-release</guid><pubDate>Wed, 26 Aug 2026 12:00:00 GMT</pubDate><enclosure url="https://runtime.invalid/release.nzb" length="1000"/><category>2040</category></item></channel></rss>`,
      };
    });
    const result = await service.search({ mode: "automatic", query: "Runtime Movie", categories: [1000], tags: ["movies"], limit: 20 });
    service.setTransport(previous);
    expect(result.releases).toHaveLength(1);
    expect(result.releases[0]).toMatchObject({ guid: "runtime-release", indexerId: runtime.id, kind: "nzb" });
    expect(new URL(searchedUrl).searchParams.get("t")).toBe("movie");
    expect(new URL(searchedUrl).searchParams.get("cat")).toBe("2040");
    await expect(service.search({ mode: "interactive", query: "Runtime Movie", categories: [1000], tags: ["movies"] }))
      .rejects.toThrow("No enabled indexer accepts this search");
  });

  it("keeps records durable across a full database close/reopen", async () => {
    const path = join(dir, "test.db");
    await db.destroy();
    db = await openDatabase({ dialect: "sqlite", sqlitePath: path });
    const revived = new IndexerSettingsService(db);
    const list = await revived.list();
    expect(list.map((i) => i.name)).toContain("Synthetic Torznab");
  });
});
