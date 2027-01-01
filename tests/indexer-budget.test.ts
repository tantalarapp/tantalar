import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    automaticPerHour: 0, automaticPerDay: 0, spacingSeconds: 3, repeatHours: 24, recoveryMinutes: 60, checkNewUploads: true,
    maxSearchesPerWindow: 4, windowMs: 20000,
  });
  await service.update(id, { limits: { automaticPerHour: 0, repeatHours: 0 } });
  await service.update(id, { name: "Edited" });
  expect((await service.get(id)).limits).toMatchObject({ automaticPerHour: 0, repeatHours: 0, spacingSeconds: 3 });
  await expect(service.update(id, { limits: { recoveryMinutes: -1 } })).rejects.toThrow();
});

describe("an installation with the quota of an older version", () => {
  const owner = "dev.tantalar.core.indexers", usage = "dev.tantalar.core.indexer-usage";
  const old = { automaticPerHour: 20, automaticPerDay: 400, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60, feedShare: 25 };
  /** Saves the limits as an older version did, with a full day of requests. */
  async function save(limits: Record<string, unknown>, more = {}) {
    const store = new PluginDocumentStore(db);
    await store.put(owner, id, { ...(await store.get(owner, id))!.doc as object, budget: limits, ...more });
    const times = Array.from({ length: 400 }, (_, index) => start - 400 + index);
    await store.put(usage, id, { automatic: times, searches: [], feeds: times.slice(300), unsuccessful: {}, until: 0, strikes: 0, recent: [], hours: {} });
    restart();
  }

  it("drops that quota and its pause at once, and sends more than 20 searches", async () => {
    await save(old);
    expect(await service.get(id)).toMatchObject({ limits: { automaticPerHour: 0, automaticPerDay: 0, checkNewUploads: true },
      allowance: { remainingHour: null, remainingDay: null, remainingWindow: null, recoverAt: null, reason: null }, manualFrom: null });
    expect((await service.get(id)).limits).not.toHaveProperty("feedShare");
    for (let i = 0; i < 60; i++) expect((await service.search({ ...auto, query: `Film ${i}` })).deferred).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(60);
  });

  it("keeps a number that a person entered, the limits of the plan, and a check that is off", async () => {
    await save({ ...old, automaticPerHour: 8, feedShare: 0 }, { maxSearchesPerWindow: 500, windowMs: 24 * hour, maxGrabsPerWindow: 50 });
    const kept = { automaticPerHour: 8, automaticPerDay: 0, checkNewUploads: false, maxSearchesPerWindow: 500, windowMs: 24 * hour, maxGrabsPerWindow: 50 };
    expect(await service.get(id)).toMatchObject({ limits: kept, allowance: { remainingHour: 0, reason: "hour" } });
    await service.update(id, { name: "Edited" });
    restart();
    expect((await service.get(id)).limits).toMatchObject(kept);
    await service.update(id, { limits: { automaticPerHour: 0 } });
    expect((await service.get(id)).allowance.reason).toBeNull();
  });

  it("does not take the old quota back from a page that is still open, but accepts it from a person", async () => {
    await service.update(id, { limits: { checkNewUploads: false } });
    await service.update(id, { limits: old });
    expect((await service.get(id)).limits).toMatchObject({ automaticPerHour: 0, automaticPerDay: 0, checkNewUploads: false });
    await service.update(id, { limits: { automaticPerHour: 20 } });
    restart();
    expect((await service.get(id)).limits.automaticPerHour).toBe(20);
  });
});

describe("the signals of a provider", () => {
  const films = (from: number, count: number) => Promise.all(Array.from({ length: count }, (_, index) => service.search({ ...auto, query: `Film ${from + index}` })));
  const feed = (limits: string) => ({ status: 200, body: `<rss><channel><newznab:apilimits ${limits}/></channel></rss>` });

  it("pauses at the refusal of an indexer without a known limit, and leaves the other one alone", async () => {
    await service.add({ ...config, name: "Other", baseUrl: "https://other.invalid", limits: { spacingSeconds: 0 } });
    let left = 30;
    send.mockImplementation(async url => new URL(url).hostname === "example.invalid" && left-- <= 0 ? { status: 429, body: "", retryAfter: "600" } : empty);
    await films(0, 50);
    const hosts = send.mock.calls.map(([url]) => new URL(url).hostname);
    expect([hosts.filter(host => host === "example.invalid").length, hosts.filter(host => host === "other.invalid").length]).toEqual([31, 50]);
    expect((await service.get(id)).allowance).toMatchObject({ reason: "provider", recoverAt: new Date(start + 600_000).toISOString() });
    vi.setSystemTime(start + 600_000);
    left = 100;
    expect((await films(100, 25)).filter(({ deferred }) => deferred)).toEqual([]);
  });

  it("waits for HTTP 503 with a time, and not without one", async () => {
    send.mockResolvedValueOnce({ status: 503, body: "" });
    await expect(service.search(auto)).rejects.toThrow("HTTP 503");
    expect((await service.get(id)).allowance.reason).toBeNull();
    send.mockResolvedValueOnce({ status: 503, body: "", retryAfter: "90" });
    expect((await service.search(auto)).deferred).toBe(true);
    expect((await service.get(id)).allowance).toMatchObject({ reason: "provider", recoverAt: new Date(start + 90_000).toISOString() });
  });

  it("never guesses a pause of more than 6 hours", async () => {
    let at = 0;
    for (const wait of [1, 2, 4, 6, 6]) {
      vi.setSystemTime(start + at * hour);
      send.mockResolvedValueOnce({ status: 429, body: "" });
      await service.search(auto);
      at += wait;
      expect((await service.get(id)).allowance.recoverAt).toBe(new Date(start + at * hour).toISOString());
    }
  });

  it("reads used-up limits from an answer, separately for searches and grabs", async () => {
    send.mockResolvedValueOnce(feed('apicurrent="10" apimax="100" grabcurrent="5" grabmax="5"'));
    await service.search(manual);
    expect(await service.get(id)).toMatchObject({ allowance: { reason: null }, grabs: { reason: "provider", recoverAt: new Date(start + hour).toISOString() } });
    send.mockResolvedValueOnce(feed('apiCurrent="100" apiMax="100" grabCurrent="0" grabMax="0"'));
    await service.search(manual);
    expect((await service.get(id)).allowance).toMatchObject({ reason: "provider", recoverAt: new Date(start + hour).toISOString() });
    vi.setSystemTime(start + hour);
    await service.search(manual);
    expect(await service.get(id)).toMatchObject({ allowance: { reason: null }, grabs: { reason: null } });
  });

  it("does not ask for each title while an indexer is broken, and starts again after a correction", async () => {
    send.mockResolvedValue({ status: 401, body: "" });
    const ask = async (count: number) => { send.mockClear(); await Promise.allSettled(Array.from({ length: count }, (_, i) => service.search({ ...auto, query: `Film ${i}` }))); return send.mock.calls.length; };
    expect(await ask(30)).toBe(3);
    vi.setSystemTime(start + hour / 4);
    expect(await ask(30)).toBe(1);
    vi.setSystemTime(start + hour / 2);
    expect(await ask(30)).toBe(0);
    await expect(service.search(manual)).rejects.toThrow("rejected its API key");
    send.mockResolvedValue(empty);
    await service.update(id, { apiKey: "corrected" });
    expect(await ask(30)).toBe(30);
  });
});

it("counts the limit that automatic searches and searches by hand share", async () => {
  await service.update(id, { limits: { maxSearchesPerWindow: 2, windowMs: 60_000 } });
  expect((await service.get(id)).allowance.remainingWindow).toBe(2);
  await service.search(auto);
  expect((await service.get(id)).allowance).toMatchObject({ remainingWindow: 1, reason: null });
  await service.search(manual);
  expect(await service.get(id)).toMatchObject({ allowance: { remainingWindow: 0, reason: "window" }, manualFrom: new Date(start + 60_000).toISOString() });
  vi.setSystemTime(start + 60_000);
  expect(await service.get(id)).toMatchObject({ allowance: { remainingWindow: 2, reason: null }, manualFrom: null });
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
  expect((await service.get(id)).allowance).toEqual({ remainingHour: 0, remainingDay: 1, remainingWindow: null, recoverAt: new Date(start + hour).toISOString(), reason: "hour" });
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
  expect((await service.get(id)).allowance).toEqual({ remainingHour: null, remainingDay: null, remainingWindow: null, reason: "provider", recoverAt: new Date(start + 120000).toISOString() });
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

describe("the wait after searches without a suitable release", () => {
  const retryAt = async () => (await service.activity(id)).recent[0]!.retryAt;

  it("doubles up to 8 times and 7 days, also across a restart", async () => {
    let at = 0;
    for (const wait of [24, 48, 96, 168, 168]) {
      vi.setSystemTime(start + at * hour);
      await service.search(auto);
      expect(await retryAt()).toBe(new Date(start + (at + wait) * hour).toISOString());
      restart();
      vi.setSystemTime(start + (at + wait) * hour - 1);
      expect((await service.search(auto)).deferred).toBe(true);
      at += wait;
    }
    expect(send).toHaveBeenCalledTimes(5);
  });

  it.each([[1, [1, 2, 4, 8, 8]], [200, [200, 200]]])("keeps to the configured time of %s hours", async (repeatHours, waits) => {
    await service.update(id, { limits: { repeatHours } });
    let at = 0;
    for (const wait of waits) {
      vi.setSystemTime(start + at * hour);
      await service.search(auto);
      expect(await retryAt()).toBe(new Date(start + (at + wait) * hour).toISOString());
      at += wait;
    }
  });

  it("does not wait with 0 hours, and uses a changed time at once", async () => {
    await service.search(auto);
    await service.update(id, { limits: { repeatHours: 0 } });
    expect(await retryAt()).toBeNull();
    for (let i = 0; i < 3; i++) expect((await service.search(auto)).deferred).toBeUndefined();
    await service.unsuccessful(JSON.stringify(["film", "default"]), [id]);
    expect(await service.activity(id)).toMatchObject({ waitingTitles: 0 });
    await service.update(id, { limits: { repeatHours: 24 } });
    expect((await service.search(auto)).deferred).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("asks one time for overlapping jobs and does not count a failure or a refusal as an empty answer", async () => {
    await Promise.all([service.search(auto), service.search(auto), service.search(auto)]);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce({ status: 503, body: "" }).mockResolvedValueOnce({ status: 429, body: "", retryAfter: "60" });
    const other = { ...auto, query: "Other" };
    await expect(service.search(other)).rejects.toThrow("HTTP 503");
    expect((await service.search(other)).deferred).toBe(true);
    vi.setSystemTime(start + 60_000);
    expect((await service.search(other)).deferred).toBeUndefined();
    expect(await retryAt()).toBe(new Date(start + 60_000 + 24 * hour).toISOString());
  });

  it("reads the waits that an older version saved", async () => {
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update("old-key").digest("hex");
    await new PluginDocumentStore(db).put("dev.tantalar.core.indexer-usage", id, { automatic: [], searches: [], unsuccessful: { [key]: start }, until: 0, strikes: 0 });
    expect((await service.search({ ...auto, repeatKey: "old-key" })).deferred).toBe(true);
    vi.setSystemTime(start + 24 * hour);
    await service.search({ ...auto, repeatKey: "old-key" });
    expect(await retryAt()).toBe(new Date(start + 72 * hour).toISOString());
  });

  it("does not become longer after a search by hand inside the wait", async () => {
    await service.search(auto);
    const key = JSON.stringify(["test", [1000], undefined, undefined]);
    for (let i = 0; i < 3; i++) await service.unsuccessful(key, [id]);
    expect(await retryAt()).toBe(new Date(start + 24 * hour).toISOString());
    await service.search(manual);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("gives an answer when one indexer waits and another one answers now", async () => {
    await service.update(id, { limits: { automaticPerHour: 100 } });
    await service.search(auto);
    const second = (await service.add({ ...config, name: "Second", limits: { spacingSeconds: 0 } })).id;
    const item = { repeatKey: "film", categories: [1000] };
    const film = { ...auto, repeatKey: "film" };
    await service.search(film);
    expect(await service.waiting([item, { repeatKey: "new", categories: [1000] }])).toEqual(["film"]);
    await service.update(second, { limits: { repeatHours: 0 } });
    expect(await service.waiting([item])).toEqual([]);
    expect((await service.search(film)).deferred).toBeUndefined();
    // A limit is different: the other indexer still has to answer.
    await service.update(id, { limits: { automaticPerHour: 1, repeatHours: 0 } });
    expect((await service.search(film)).deferred).toBe(true);
    // An indexer that is off, or that has no such category, is not asked.
    await service.update(second, { categories: [5000] });
    await service.update(id, { limits: { repeatHours: 24 } });
    expect(await service.waiting([item])).toEqual(["film"]);
    await service.setEnabled(id, false);
    expect(await service.waiting([item])).toEqual([]);
  });
});

describe("the activity of an indexer", () => {
  const release = "<rss><channel><item><title>Film.2026.1080p</title><guid>g</guid><link>https://example.invalid/g</link><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate><enclosure url=\"https://example.invalid/g\" length=\"5000\" type=\"application/x-nzb\"/></item></channel></rss>";

  it("counts requests by cause and searches by outcome, and forgets them after a day", async () => {
    await service.search({ ...auto, query: "Show S01E02", categories: [2000], repeatKey: JSON.stringify(["show:S01E02", "default"]) });
    send.mockResolvedValueOnce({ status: 200, body: release });
    await service.search({ ...auto, query: "Film", repeatKey: JSON.stringify(["film", "uhd"]) });
    await service.unsuccessful(JSON.stringify(["film", "uhd"]), [id]);
    send.mockResolvedValueOnce({ status: 302, body: "", location: "/next" });
    await service.search({ ...manual, query: "By hand" });
    await service.test(id);
    const activity = await service.activity(id);
    expect(activity.day).toEqual({ automatic: 2, manual: 2, test: 1, link: 0, found: 1, empty: 2, failed: 0, feed: 0, uploads: 0, matched: 0, grabbed: 0 });
    expect(activity.waitingTitles).toBe(2);
    expect(activity.recent).toMatchObject([
      { title: "By hand", automatic: false, outcome: "empty", requests: 2, retryAt: null },
      { title: "Film", kind: "movie", id: "film", versionId: "uhd", automatic: true, outcome: "unsuitable", requests: 1, retryAt: new Date(start + 24 * hour).toISOString() },
      { title: "Show S01E02", kind: "series", id: "show", episodeKey: "S01E02", outcome: "empty" },
    ]);
    expect(JSON.stringify(activity)).not.toContain("fixture");
    vi.setSystemTime(start + 24 * hour);
    expect((await service.activity(id)).day).toEqual({ automatic: 0, manual: 0, test: 0, link: 0, found: 0, empty: 0, failed: 0, feed: 0, uploads: 0, matched: 0, grabbed: 0 });
  });

  it("keeps the last 20 titles", async () => {
    await service.update(id, { limits: { automaticPerHour: 0 } });
    for (let i = 0; i < 25; i++) await service.search({ ...auto, query: `Film ${i}` });
    const { recent } = await service.activity(id);
    expect([recent.length, recent[0]!.title, recent.at(-1)!.title]).toEqual([20, "Film 24", "Film 5"]);
  });

  it("separates no answer, a refused key, a failure and a refusal of the indexer from the own limits", async () => {
    const state = async () => { const { contact, allowance, manualFrom } = await service.get(id); return [contact?.state, allowance.reason, manualFrom]; };
    expect(await state()).toEqual([undefined, null, null]);
    send.mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));
    await expect(service.search(manual)).rejects.toThrow("could not be reached");
    expect(await state()).toEqual(["unreachable", null, null]);
    send.mockResolvedValueOnce({ status: 401, body: "" });
    await expect(service.search(manual)).rejects.toThrow();
    expect(await state()).toEqual(["auth_failed", null, null]);
    send.mockResolvedValueOnce({ status: 500, body: "" });
    await service.test(id);
    expect(await state()).toEqual(["failed", null, null]);
    send.mockResolvedValueOnce({ status: 302, body: "", location: "ftp://example.invalid" });
    await expect(service.search(manual)).rejects.toThrow("Example: The indexer redirect failed.");
    expect(await state()).toEqual(["failed", null, null]);
    await service.search(manual);
    await service.update(id, { limits: { automaticPerHour: 1 } });
    await service.search(auto);
    expect(await state()).toEqual(["ok", "hour", null]);
    send.mockResolvedValueOnce({ status: 429, body: "", retryAfter: "120" });
    await expect(service.search(manual)).rejects.toMatchObject({ code: "rate_limited" });
    const end = new Date(start + 120_000).toISOString();
    expect(await state()).toEqual(["limited", "provider", end]);
    expect((await service.activity(id)).recent[0]).toMatchObject({ outcome: "limited" });
    vi.setSystemTime(start + 120_000);
    expect(await state()).toEqual(["limited", "hour", null]);
  });

  it("says when a full window also stops a search by hand during an hourly pause", async () => {
    await service.update(id, { limits: { automaticPerHour: 1, maxSearchesPerWindow: 1, windowMs: 60_000 } });
    await service.search(auto);
    expect(await service.get(id)).toMatchObject({ allowance: { reason: "hour" }, manualFrom: new Date(start + 60_000).toISOString() });
    await expect(service.search({ ...manual, query: "Now" })).rejects.toThrow("reached its limit of 1 search");
    vi.setSystemTime(start + 60_000);
    await service.search({ ...manual, query: "Now" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("counts each page of a site and leaves a search open that a limit stopped before its last page", async () => {
    const runner = vi.fn(async (_job: unknown, _time?: number, hooks?: { beforeRequest(): Promise<void> }) => {
      for (let page = 0; page < 3; page++) await hooks!.beforeRequest();
      return { releases: [], requests: 3 };
    });
    const store = new PluginDocumentStore(db);
    const owner = "dev.tantalar.core.indexers";
    await store.put(owner, id, { ...(await store.get(owner, id))!.doc as object, protocol: "site", site: { source: "x", summary: { links: [], categories: [], settings: [] }, values: {} } });
    service.setSiteRunner(runner as never);
    await service.update(id, { limits: { automaticPerHour: 5 } });
    await service.search({ ...auto, query: "One" });
    expect((await service.activity(id)).recent).toMatchObject([{ title: "One", outcome: "empty", requests: 3 }]);
    expect((await service.search({ ...auto, query: "Two" })).deferred).toBe(true);
    const { day, recent } = await service.activity(id);
    expect([day.automatic, day.empty, day.failed, recent.length]).toEqual([5, 1, 0, 1]);
    vi.setSystemTime(start + hour);
    expect((await service.search({ ...auto, query: "Two" })).deferred).toBeUndefined();
  });
});
