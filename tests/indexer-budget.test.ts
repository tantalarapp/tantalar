import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";

const empty = { status: 200, body: "<rss><channel></channel></rss>" };
const auto = { mode: "automatic", query: "Test", categories: [1000] };
const manual = { ...auto, mode: "interactive" };
const config = { name: "Example", baseUrl: "https://example.invalid", protocol: "newznab" as const, apiKey: "fixture" };
let db: Awaited<ReturnType<typeof openDatabase>>;
let service: IndexerSettingsService;
let id: string;
const hour = 3600000;
const start = Date.UTC(2026, 0, 1);
const send = vi.fn(async (_url: string): Promise<{ status: number; body: string; retryAfter?: string; location?: string }> => empty);
function restart() {
  service = new IndexerSettingsService(db);
  service.setTransport(send);
}
beforeEach(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
  await migrate(db);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  send.mockReset();
  restart();
  id = (await service.add({ ...config, limits: { spacingSeconds: 0 } })).id;
});
afterEach(async () => { vi.useRealTimers(); await db.destroy(); });

it("keeps explicit limits while loading defaults for older settings", async () => {
  const store = new PluginDocumentStore(db);
  const owner = "dev.tantalar.core.indexers";
  const old = (await store.get(owner, id))!.doc as Record<string, unknown>;
  delete old.budget;
  await store.put(owner, id, { ...old, maxSearchesPerWindow: 4, windowMs: 20000 });
  expect((await service.get(id)).limits).toMatchObject({
    automaticPerHour: 20, automaticPerDay: 400, spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60,
    maxSearchesPerWindow: 4, windowMs: 20000,
  });
  await service.update(id, { limits: { automaticPerHour: 0, repeatHours: 0 } });
  await service.update(id, { name: "Edited" });
  expect((await service.get(id)).limits).toMatchObject({ automaticPerHour: 0, repeatHours: 0, spacingSeconds: 3 });
  await expect(service.update(id, { limits: { recoveryMinutes: -1 } })).rejects.toThrow();
});

it("reserves the last request once across overlapping jobs and rolls both windows after restart", async () => {
  const report = vi.fn();
  service.setOnSearchFailure(report);
  await service.update(id, { limits: { automaticPerHour: 1, automaticPerDay: 2, repeatHours: 0 } });
  const results = await Promise.all([service.search(auto), service.search(auto)]);
  expect(results.filter(result => result.deferred)).toHaveLength(1);
  expect(report).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  restart();
  expect((await service.get(id)).allowance).toEqual({ remainingHour: 0, remainingDay: 1, recoverAt: new Date(start + hour).toISOString(), reason: "hour" });
  await service.search(manual);
  expect((await service.search(auto)).deferred).toBe(true);
  vi.setSystemTime(start + hour);
  await service.search(auto);
  expect((await service.get(id)).allowance.reason).toBe("day");
  vi.setSystemTime(start + 24 * hour);
  expect((await service.get(id)).allowance.reason).toBeNull();
  await service.search(auto);
  expect(send).toHaveBeenCalledTimes(4);
});

it("keeps provider pauses for manual searches and probes even with local limits disabled", async () => {
  await service.update(id, { limits: { automaticPerHour: 0, automaticPerDay: 0, repeatHours: 0 } });
  send.mockResolvedValueOnce({ status: 429, body: "", retryAfter: "120" });
  await Promise.all([service.search(auto), service.search(auto)]);
  restart();
  expect((await service.get(id)).allowance).toEqual({ remainingHour: null, remainingDay: null, reason: "provider", recoverAt: new Date(start + 120000).toISOString() });
  await expect(service.search(manual)).rejects.toMatchObject({ code: "rate_limited" });
  expect((await service.test(id)).ok).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  vi.setSystemTime(start + 120000);
  await service.search(manual);
  expect((await service.get(id)).allowance.reason).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
});

it("honours a provider date and backs off on repeated responses without a date", async () => {
  send.mockResolvedValueOnce({ status: 429, body: "" }).mockResolvedValueOnce({ status: 429, body: "", retryAfter: "invalid" })
    .mockResolvedValueOnce({ status: 429, body: "", retryAfter: new Date(start + 9 * hour).toUTCString() });
  for (const [at, next] of [[0, 1], [1, 3], [3, 9]] as const) {
    vi.setSystemTime(start + at * hour);
    expect((await service.search(auto)).deferred).toBe(true);
    expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + next * hour).toISOString());
  }
});

it("counts each redirect and stops before an extra request", async () => {
  await service.update(id, { limits: { automaticPerHour: 2 } });
  send.mockResolvedValueOnce({ status: 302, body: "", location: "/next" })
    .mockResolvedValueOnce({ status: 307, body: "", location: "/last" });
  expect((await service.search(auto)).deferred).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  expect((await service.get(id)).allowance.remainingHour).toBe(0);
});

it("delays empty and rejected searches per episode and per indexer", async () => {
  await service.search({ ...auto, repeatKey: "episode-a" });
  await service.unsuccessful("episode-b", [id]);
  restart();
  for (const repeatKey of ["episode-a", "episode-b"]) expect((await service.search({ ...auto, repeatKey })).deferred).toBe(true);
  await service.add({ ...config, name: "Second", limits: { spacingSeconds: 0 } });
  await service.search({ ...auto, repeatKey: "episode-b" });
  expect(send).toHaveBeenCalledTimes(2);
  vi.setSystemTime(start + 24 * hour);
  await service.search({ ...auto, repeatKey: "episode-b" });
  expect(send).toHaveBeenCalledTimes(4);
});

it("paces outgoing requests and puts a manual search ahead of the waiting batch", async () => {
  vi.useRealTimers();
  await service.update(id, { limits: { spacingSeconds: 1 } });
  const times: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  send.mockImplementation(async () => { times.push(Date.now()); await gate; return empty; });
  const first = service.search(auto);
  await vi.waitFor(() => expect(times).toHaveLength(1));
  const later = service.search({ ...auto, query: "Backlog" });
  const now = service.search({ ...manual, query: "Manual" });
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, later, now]);
  expect(send.mock.calls.map(([url]) => new URL(url).searchParams.get("q"))).toEqual(["Test", "Manual", "Backlog"]);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990);
});

it("reads Retry-After on the wire and keeps the pause across edits and a restart", async () => {
  let calls = 0;
  const server = createServer((_req, response) => {
    calls++;
    response.writeHead(429, { "Retry-After": "123" }).end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    await service.update(id, { baseUrl: `http://127.0.0.1:${address.port}` });
    const real = new IndexerSettingsService(db);
    await expect(real.search(auto)).resolves.toMatchObject({ deferred: true });
    await real.update(id, { limits: { recoveryMinutes: 1 } });
    restart();
    expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + 123000).toISOString());
    await expect(real.search(manual)).rejects.toMatchObject({ code: "rate_limited" });
    expect(calls).toBe(1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("resets the backoff after recovery and remembers the empty result", async () => {
  await service.update(id, { limits: { recoveryMinutes: 5 } });
  send.mockResolvedValueOnce({ status: 429, body: "" });
  await service.search(auto);
  vi.setSystemTime(start + 300000);
  await service.search(auto);
  expect((await service.search(auto)).deferred).toBe(true);
  send.mockResolvedValueOnce({ status: 429, body: "" });
  await service.test(id);
  expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + 600000).toISOString());
});

it("backs off on an XML refusal during the connection test", async () => {
  send.mockResolvedValue({ status: 200, body: '<error code="501" description="Daily limit"/>' });
  expect((await service.test(id)).ok).toBe(false);
  expect((await service.search(auto)).deferred).toBe(true);
  vi.setSystemTime(start + hour);
  await service.test(id);
  expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + 3 * hour).toISOString());
  expect(send).toHaveBeenCalledTimes(2);
});

it("does not restore the usage record after deletion during a request", async () => {
  send.mockImplementationOnce(async () => {
    await service.delete(id);
    return { status: 429, body: "" };
  });
  await service.search(auto);
  expect(await new PluginDocumentStore(db).get("dev.tantalar.core.indexer-usage", id)).toBeNull();
});

it.each([true, false])("stops a refused batch with no fallback delay (manual %s)", async manual => {
  await service.update(id, { limits: { recoveryMinutes: 0 } });
  const batch = { ...auto, manual, refusedIndexers: new Set<string>() };
  send.mockResolvedValueOnce({ status: 429, body: "" });
  expect((await service.search(batch)).deferred).toBe(true);
  expect((await service.search({ ...batch, query: "Next" })).deferred).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await service.get(id)).allowance.recoverAt).toBeNull();
  send.mockResolvedValueOnce({ status: 429, body: "", retryAfter: "300" });
  await service.search({ ...batch, refusedIndexers: new Set() });
  restart();
  expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + 300000).toISOString());
  await service.search({ ...batch, refusedIndexers: new Set() });
  expect(send).toHaveBeenCalledTimes(2);
});

it("keeps other indexers available when one refuses overlapping requests in a batch", async () => {
  await service.update(id, { limits: { recoveryMinutes: 0 } });
  await service.add({ ...config, name: "Other", baseUrl: "https://other.invalid", limits: { spacingSeconds: 0 } });
  send.mockImplementation(async url => new URL(url).hostname === "example.invalid" ? { status: 429, body: "" } : empty);
  const refusedIndexers = new Set<string>();
  await Promise.all(["First", "Second"].map(query => service.search({ ...auto, query, refusedIndexers })));
  expect(refusedIndexers).toEqual(new Set([id]));
  expect(send.mock.calls.map(([url]) => new URL(url).hostname).sort()).toEqual(["example.invalid", "other.invalid", "other.invalid"]);
});
