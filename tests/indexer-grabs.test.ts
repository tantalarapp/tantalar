/**
 * Grabs: requests for the NZB or torrent file of a release. The settings, the saved counts and the
 * grab pipeline are the real code. Only the clock, the indexers and the download client are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { grabPauseOf, type CandidateRelease, type QualityProfile } from "@tantalar/contracts";
import { DownloadJobStore, migrate, openDatabase, PluginDocumentStore } from "@tantalar/db";
import { GrabPipeline } from "../apps/server/src/acquisition/pipeline.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { IndexerSettingsService, type GrabRequest } from "../apps/server/src/indexer-settings.js";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);
const file = (host: string, name = "file") => `https://${host}/get/${name}.nzb?apikey=fixture`;
let db: Awaited<ReturnType<typeof openDatabase>>;
let service: IndexerSettingsService;
let first: string, second: string;
const search = vi.fn(async (_url: string) => ({ status: 200, body: "<rss><channel></channel></rss>" }));

function restart() {
  service = new IndexerSettingsService(db);
  service.setTransport(search);
}
const grab = (indexerId: string | undefined, url = file("first.invalid")) => service.beginGrab({ ...(indexerId ? { indexerId } : {}), url });
const grabs = async (id = first) => (await service.get(id)).grabs;
const add = async (name: string, limits = {}) => (await service.add({ name, protocol: "newznab", baseUrl: `https://${name.toLowerCase()}.invalid`, apiKey: "fixture", limits: { spacingSeconds: 0, ...limits } })).id;

beforeEach(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
  await migrate(db);
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  search.mockClear();
  restart();
  first = await add("First", { maxGrabsPerWindow: 2 });
  second = await add("Second");
});
afterEach(async () => { vi.useRealTimers(); await db.destroy(); });

describe("the grab limit of one indexer", () => {
  it("is off for new and older settings, which only count", async () => {
    const store = new PluginDocumentStore(db);
    const { maxGrabsPerWindow: _, grabWindowMs: __, ...old } = (await store.get("dev.tantalar.core.indexers", second))!.doc as Record<string, unknown>;
    await store.put("dev.tantalar.core.indexers", second, old);
    for (let i = 0; i < 30; i++) await grab(second);
    await grab(second);
    expect(await service.get(second)).toMatchObject({ limits: { maxGrabsPerWindow: 0, grabWindowMs: 24 * HOUR }, grabs: { used: 31, remaining: null, recoverAt: null, reason: null } });
    expect((await service.activity(second)).grabs).toBe(31);
  });

  it("is not necessary for a refusal of the indexer, which pauses only its own grabs", async () => {
    const answer = (status: number, retryAfter?: string) => service.grabAnswered({ indexerId: second, url: "", status, ...(retryAfter ? { retryAfter } : {}) }).catch((error: unknown) => grabPauseOf(error));
    await grab(second);
    expect(await answer(503)).toBeUndefined();
    expect(await answer(429, "600")).toMatchObject({ until: new Date(START + 600_000).toISOString() });
    restart();
    await expect(grab(second)).rejects.toThrow("Second refused more download requests (grabs).");
    expect(await grabs(second)).toMatchObject({ remaining: null, reason: "provider", recoverAt: new Date(START + 600_000).toISOString() });
    await grab(first);
    vi.setSystemTime(START + 600_000);
    await grab(second);
    expect(await grabs(second)).toMatchObject({ used: 2, recoverAt: null, reason: null });
    expect(await answer(503, "60")).toMatchObject({ until: new Date(START + 660_000).toISOString() });
  });

  it("never gives more places than the limit to grabs at the same time, also after a restart", async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => grab(first)));
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
    restart();
    expect(await grabs()).toEqual({ used: 2, remaining: 0, recoverAt: new Date(START + 24 * HOUR).toISOString(), reason: "limit" });
    const error = await grab(first).catch((reason: unknown) => reason);
    expect(grabPauseOf(error)).toEqual({ cause: "Tantalar paused download requests to First. The account reached its grab limit of 2.", until: new Date(START + 24 * HOUR).toISOString() });
  });

  it("frees each place when its grab leaves the period, and follows a changed limit at once", async () => {
    await grab(first);
    vi.setSystemTime(START + HOUR);
    await grab(first);
    expect((await grabs()).recoverAt).toBe(new Date(START + 24 * HOUR).toISOString());
    vi.setSystemTime(START + 24 * HOUR);
    expect(await grabs()).toMatchObject({ used: 1, remaining: 1, reason: null });
    await grab(first);
    await expect(grab(first)).rejects.toThrow("grab limit of 2");
    await service.update(first, { limits: { maxGrabsPerWindow: 3 } });
    await grab(first);
    await service.update(first, { limits: { maxGrabsPerWindow: 1, grabWindowMs: HOUR } });
    expect((await grabs()).recoverAt).toBe(new Date(START + 25 * HOUR).toISOString());
    await service.update(first, { limits: { maxGrabsPerWindow: 0 } });
    expect((await grabs()).recoverAt).toBeNull();
  });

  it("counts apart from searches, in both directions", async () => {
    await service.update(first, { limits: { maxSearchesPerWindow: 1, windowMs: HOUR } });
    await grab(first);
    expect((await service.get(first)).allowance.remainingWindow).toBe(1);
    await service.search({ mode: "interactive", query: "Test", categories: [1000] });
    expect((await service.get(first)).allowance.remainingWindow).toBe(0);
    expect((await grabs()).used).toBe(1);
    await grab(first);
    expect((await grabs()).remaining).toBe(0);
  });

  it("follows the waiting time of a refusal, and counts refusals at the same time once", async () => {
    await service.update(first, { limits: { maxGrabsPerWindow: 50, recoveryMinutes: 10 } });
    await grab(first);
    const refused = (retryAfter?: string) => service.grabAnswered({ indexerId: first, url: "", status: 429, ...(retryAfter ? { retryAfter } : {}) }).catch((error: unknown) => grabPauseOf(error));
    expect(await refused("600")).toEqual({ cause: "First refused more download requests (grabs).", until: new Date(START + 600_000).toISOString() });
    expect(await grabs()).toMatchObject({ reason: "provider", recoverAt: new Date(START + 600_000).toISOString() });
    await refused();
    expect((await grabs()).recoverAt).toBe(new Date(START + 600_000).toISOString());
    // The next refusal without a waiting time doubles the pause.
    vi.setSystemTime(START + 600_000);
    await grab(first);
    await refused();
    expect((await grabs()).recoverAt).toBe(new Date(START + 600_000 + 20 * 60_000).toISOString());
    vi.setSystemTime(START + HOUR);
    await grab(first);
    await service.grabAnswered({ indexerId: first, url: "", status: 200 });
    await refused();
    expect((await grabs()).recoverAt).toBe(new Date(START + HOUR + 600_000).toISOString());
  });

  it("finds the indexer of a pasted link only when one indexer uses its host", async () => {
    await grab(undefined);
    await grab(undefined, file("other.invalid"));
    expect((await grabs()).used).toBe(1);
    await service.add({ name: "Third", protocol: "newznab", baseUrl: "https://first.invalid/other", apiKey: "fixture" });
    await grab(undefined);
    expect((await grabs()).used).toBe(1);
  });

  it("removes the counts with the indexer, and a late answer does not bring them back", async () => {
    await grab(first);
    await service.delete(first);
    await grab(first);
    await service.grabAnswered({ indexerId: first, url: "", status: 429 });
    expect(await new PluginDocumentStore(db).get("dev.tantalar.core.indexer-grabs", first)).toBeNull();
  });

  it("skips automatic searches of an indexer without grabs, and leaves searches by hand", async () => {
    const asked = async (mode: string) => {
      search.mockClear();
      const result = await service.search({ mode, query: `Test ${Date.now()}`, categories: [1000] });
      return { hosts: search.mock.calls.map(([url]) => new URL(url).hostname).sort(), deferred: result.deferred };
    };
    await grab(first); await grab(first);
    expect(await asked("automatic")).toEqual({ hosts: ["second.invalid"], deferred: true });
    expect(await asked("interactive")).toEqual({ hosts: ["first.invalid", "second.invalid"], deferred: undefined });
    vi.setSystemTime(START + 24 * HOUR);
    expect((await asked("automatic")).hosts).toEqual(["first.invalid", "second.invalid"]);
  });

  it("refuses a period that cannot work", async () => {
    await expect(service.update(first, { limits: { grabWindowMs: 0 } })).rejects.toThrow("between 1 second and 31 days");
    await expect(service.update(first, { limits: { maxGrabsPerWindow: -1 } })).rejects.toThrow("maxGrabsPerWindow");
  });
});

describe("a release that needs a grab", () => {
  const profile = { profileId: "test", preferredQualities: ["1080p", "720p"], minimumQuality: "720p", allowUpgrades: false } as unknown as QualityProfile;
  const candidate = (guid: string, indexerId: string, quality: string, downloadUrl = file("first.invalid", guid)): CandidateRelease => ({
    release: { guid, title: `Film 2020 ${quality} WEB-DL ${guid}`, kind: downloadUrl.startsWith("magnet:") ? "torrent" : "nzb", indexerId, downloadUrl, sizeBytes: 4_000_000_000, publishedAt: new Date(START).toISOString(), categories: [1000] },
    quality, qualityRank: quality === "1080p" ? 3 : 2, properOrRepack: false,
  }) as unknown as CandidateRelease;
  let container: ServiceContainer, added: string[], beforeAdd: () => Promise<void>, reports: boolean, refusing: boolean;

  beforeEach(() => {
    added = []; reports = refusing = false; beforeAdd = async () => undefined;
    container = new ServiceContainer();
    container.register({ pluginId: "core", capability: "dev.tantalar.capability.release-requests", invoke: async (operation, payload) => {
      if (operation === "answered") await service.grabAnswered(payload as unknown as GrabRequest & { status: number });
      if (operation === "begin") { await beforeAdd(); await service.beginGrab(payload as unknown as GrabRequest); }
      return operation === "paused" ? { indexerIds: await service.pausedGrabs(payload.indexerIds as string[]) } : {};
    } });
    container.register({ pluginId: "dev.tantalar.plugin.usenet-native", capability: "dev.tantalar.capability.download-client",
      get reportsReleaseRequests() { return reports; },
      invoke: async (_operation, payload) => {
        // A client that reports stops with the error of core, as `cacheReleaseSource` does.
        if (refusing && payload.trackerId === first) await service.grabAnswered({ indexerId: first, url: "", status: 429, retryAfter: "600" });
        added.push(String(payload.title).split(" ").at(-1)!);
        return { downloadId: `download-${added.length}`, itemKey: payload.itemKey, state: "queued", progressPercent: 0, sizeBytes: 0 };
      } });
  });
  const decide = (candidates: CandidateRelease[], more = {}, itemKey = "film") => new GrabPipeline({ bus: new EventBus(db), container, jobs: new DownloadJobStore(db) })
    .decide({ itemKey, candidates, profile, mode: "automatic", ...more });

  it("comes from another indexer while the best one waits", async () => {
    await grab(first); await grab(first);
    const result = await decide([candidate("best", first, "1080p"), candidate("next", second, "720p")]);
    expect(result.grabbed).toBe(true);
    expect(added).toEqual(["next"]);
    expect((await grabs(second)).used).toBe(1);
  });

  it("also moves on when another grab takes the last place after the check", async () => {
    beforeAdd = async () => { beforeAdd = async () => undefined; await grab(first); await grab(first); };
    expect((await decide([candidate("best", first, "1080p"), candidate("next", second, "720p")])).grabbed).toBe(true);
    expect(added).toEqual(["next"]);
    expect((await grabs()).used).toBe(2);
  });

  it("waits when no other indexer has a suitable one, and is no dead link", async () => {
    await grab(first); await grab(first);
    expect(await decide([candidate("best", first, "1080p"), candidate("other", first, "720p")]))
      .toMatchObject({ grabbed: false, blockedReason: "grab_limit", refusedGuid: "best" });
    expect(added).toEqual([]);
  });

  it("waits after HTTP 429 on its file, and is no dead link", async () => {
    reports = refusing = true;
    expect(await decide([candidate("best", first, "1080p")])).toMatchObject({ grabbed: false, blockedReason: "grab_limit", refusedGuid: "best" });
    expect((await decide([candidate("best", first, "1080p"), candidate("next", second, "720p")])).grabbed).toBe(true);
    expect(added).toEqual(["next"]);
  });

  it("needs no place for a magnet link", async () => {
    container.register({ pluginId: "dev.tantalar.plugin.torrent-native", capability: "dev.tantalar.capability.download-client",
      invoke: async (_operation, payload) => ({ downloadId: "magnet", itemKey: payload.itemKey, state: "queued", progressPercent: 0, sizeBytes: 0 }) });
    await grab(first); await grab(first);
    expect((await decide([candidate("magnet", first, "1080p", "magnet:?xt=urn:btih:0123456789012345678901234567890123456789")])).grabbed).toBe(true);
    expect((await grabs()).used).toBe(2);
  });

  it("tells a person who chose it when a grab is possible again", async () => {
    await grab(first); await grab(first);
    const error = await decide([candidate("best", first, "1080p"), candidate("next", second, "720p")], { mode: "interactive", chosenGuid: "best" }).catch((reason: unknown) => reason);
    expect(grabPauseOf(error)).toMatchObject({ until: new Date(START + 24 * HOUR).toISOString() });
    expect(added).toEqual([]);
  });

  it("is counted at the handover only for a client that does not report", async () => {
    await decide([candidate("one", first, "1080p")]);
    expect((await grabs()).used).toBe(1);
    reports = true;
    await decide([candidate("two", first, "1080p")], {}, "other-film");
    expect(added).toEqual(["one", "two"]);
    expect((await grabs()).used).toBe(1);
  });
});
