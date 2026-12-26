import { identificationPacing } from "../apps/server/src/metadata-pacing.js";
import { afterEach, describe, expect, it } from "vitest";
import { catalogIdentificationWarning, catalogIdentity, identifyCatalogFile } from "../apps/server/src/catalog-identification.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { refreshManagedMetadata } from "../apps/server/src/managed-metadata-refresh.js";

const candidate = { kind: "series", name: "Lanterns", externalId: "123", provider: "tmdb", artworkUrl: "https://image.tmdb.org/t/p/w342/poster.jpg" };

function seriesContainer(metadata: (operation: string, payload: Record<string, unknown>) => Promise<unknown>) {
  const container = new ServiceContainer();
  const calls: Array<{ operation: string; payload: Record<string, unknown> }> = [];
  let seriesId: string | null = null;
  container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: metadata });
  container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async (operation, payload) => {
    calls.push({ operation, payload });
    if (operation === "list-series") return { series: seriesId ? [{ seriesId, externalId: "123", provider: "tmdb" }] : [] };
    if (operation === "add-series") return { seriesId: seriesId = "series-lanterns" };
    return { marked: true };
  } });
  return { container, calls };
}

const pacing = { ...identificationPacing };
afterEach(() => Object.assign(identificationPacing, pacing));

describe("local catalog identification", () => {
  it.each(["movie", "series"] as const)("paces scheduled %s refreshes without delaying interactive refresh", async kind => {
    const waits: number[] = [];
    identificationPacing.sleep = async ms => { waits.push(ms); };
    const container = new ServiceContainer();
    const priorities: unknown[] = [];
    container.register({ pluginId: "manager", capability: `dev.tantalar.capability.automation.${kind === "series" ? "series" : "movies"}`,
      invoke: async () => ({ ...candidate, kind, title: candidate.name }) });
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async (_, payload) => {
      priorities.push(payload.background);
      if (priorities.length !== 2) throw new Error("rate_limited: retry_after_ms=2400");
      return { found: false };
    } });
    await expect(refreshManagedMetadata(container, kind, "test", undefined, true)).rejects.toMatchObject({ statusCode: 404 });
    await expect(refreshManagedMetadata(container, kind, "test")).rejects.toThrow(/^rate_limited/);
    expect(priorities).toEqual([true, true, undefined]);
    expect(waits).toEqual([2400]);
  });
  it("parses titles and episodes and preserves explicit corrections", () => {
    expect(catalogIdentity("/Movies/2 Fast 2 Furious (2003) Bluray-1080p.mkv")).toEqual({ title: "2 Fast 2 Furious", year: 2003, kind: "movie" });
    expect(catalogIdentity("/Movies/Lanterns - S01E01 - Pilot WEBDL-2160p Proper.mkv")).toEqual({ title: "Lanterns", kind: "series", episodeKey: "S01E01" });
    expect(catalogIdentity("Example S01E01.mkv", "movie-example").kind).toBe("movie");
    expect(catalogIdentity("Pilot.mkv", "", "series").kind).toBe("series");
    expect(catalogIdentity("2001 A Space Odyssey (1968).mkv")).toMatchObject({ title: "2001 A Space Odyssey", year: 1968 });
  });

  it("links exact local metadata without enabling downloads and rejects ambiguous matches", async () => {
    const metadata = (candidates: unknown[]) => async (operation: string) => operation === "search" ? { candidates } : { found: true, metadata: candidate, episodes: [{ season: 1, episode: 1 }] };
    const { container, calls } = seriesContainer(metadata([candidate]));
    expect(await identifyCatalogFile(container, "Lanterns.S01E01.mkv", "local")).toBe("series-lanterns:S01E01");
    expect(calls.find(call => call.operation === "add-series")?.payload).toMatchObject({ monitored: false, monitorMode: "none", destinationLibraryId: "local", artworkUrl: candidate.artworkUrl });
    const ambiguous = seriesContainer(metadata([candidate, { ...candidate, externalId: "456" }]));
    expect(await identifyCatalogFile(ambiguous.container, "Lanterns.S01E01.mkv", "local")).toBeNull();
  });

  it("marks scan lookups as background and sends one search for all episodes of a series", async () => {
    const requests: Array<{ operation: string; payload: Record<string, unknown> }> = [];
    const { container } = seriesContainer(async (operation, payload) => {
      requests.push({ operation, payload });
      return operation === "search" ? { candidates: [candidate] } : { found: true, metadata: candidate, episodes: [1, 2, 3].map(episode => ({ season: 1, episode })) };
    });
    const results = await Promise.all(["S01E01", "S01E02", "S01E03"].map(key => identifyCatalogFile(container, `Lanterns.${key}.mkv`, "local")));
    expect(results).toEqual(["series-lanterns:S01E01", "series-lanterns:S01E02", "series-lanterns:S01E03"]);
    expect(requests.filter(request => request.operation === "search")).toHaveLength(1);
    expect(requests.every(request => request.payload.background === true)).toBe(true);
  });

  it("waits for the provider limit and retries the same file instead of leaving it unmatched", async () => {
    const waits: number[] = [];
    identificationPacing.sleep = async (ms) => { waits.push(ms); };
    const failures = ["rate_limited: provider reported rate limiting (HTTP 429); retry_after_ms=45000", "deferred: background metadata budget in use; retry_after_ms=1200"];
    const { container } = seriesContainer(async (operation) => {
      if (failures.length) throw new Error(failures.shift());
      return operation === "search" ? { candidates: [candidate] } : { found: true, metadata: candidate, episodes: [{ season: 1, episode: 1 }] };
    });
    expect(await identifyCatalogFile(container, "Lanterns.S01E01.mkv", "local")).toBe("series-lanterns:S01E01");
    expect(waits).toEqual([45_000, 1200]);
  });

  it("does not use a manual episode or its title as automatic match evidence", async () => {
    const dexter = { kind: "series", name: "Dexter", externalId: "123", provider: "tmdb" };
    const container = new ServiceContainer();
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider",
      invoke: async () => ({ candidates: [dexter] }) });
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async operation => {
      if (operation === "list-series") return { series: [{ ...dexter, seriesId: "series-dexter" }] };
      if (operation === "get-series") return { episodes: [
        { season: 8, episode: 1 }, { season: 9, episode: 1, title: "Cold Snap", local: true },
      ] };
      throw new Error("The scan tried to mark a local episode.");
    } });
    for (const file of ["Dexter.S09E01.mkv", "Dexter - S09E02 - Cold Snap.mkv"]) {
      await expect(identifyCatalogFile(container, file, "tv")).rejects.toMatchObject({ statusCode: 409 });
    }
  });

  it("separates a missing episode of a managed series from an unavailable provider and assigns neither", async () => {
    const friends = { kind: "series", name: "Friends", externalId: "1668", provider: "tmdb" };
    const requests: string[] = [];
    let outage = false;
    const container = new ServiceContainer();
    const marked: string[] = [];
    container.register({ pluginId: "metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async operation => {
      requests.push(operation);
      if (outage) throw new Error("unavailable: provider unavailable (HTTP 503)");
      return { candidates: [friends] };
    } });
    // Mirrors the series plugin: only saved episode numbers can be marked.
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series", invoke: async (operation, payload) => {
      if (operation === "list-series") return { series: [{ seriesId: "series-friends", name: "Friends", externalId: "1668", provider: "tmdb" }] };
      if (operation === "get-series") return { episodes: [{ season: 4, episode: 23 }] };
      if (operation !== "mark-acquired") throw new Error(`unexpected ${operation}`);
      if (payload.episodeKey !== "S04E23") throw new Error(`unknown episode ${String(payload.episodeKey)}`);
      marked.push(String(payload.episodeKey));
      return { marked: true };
    } });

    const mismatch = await identifyCatalogFile(container, "Friends.S04E24.mkv", "tv").catch((error: unknown) => error);
    expect(mismatch).toMatchObject({ statusCode: 409, message: "Friends has no episode S04E24 in its saved metadata. Refresh the series or identify the file manually" });
    expect(catalogIdentificationWarning(mismatch)).toBe("catalog identification refused: Friends has no episode S04E24 in its saved metadata. Refresh the series or identify the file manually; file remains playable");
    expect(await identifyCatalogFile(container, "Friends.S04E23.mkv", "tv")).toBe("series-friends:S04E23");
    // Both files of the series share one search. The mismatch adds no provider request.
    expect(requests).toEqual(["search"]);
    expect(marked).toEqual(["S04E23"]);

    outage = true;
    const unavailable = await identifyCatalogFile(container, "Lanterns.S01E01.mkv", "tv").catch((error: unknown) => error);
    expect(unavailable).toMatchObject({ message: "unavailable: provider unavailable (HTTP 503)" });
    expect((unavailable as { statusCode?: number }).statusCode).toBeUndefined();
    expect(catalogIdentificationWarning(unavailable)).toBe("catalog metadata matching unavailable; file remains playable");
    expect(marked).toEqual(["S04E23"]);
  });

  it("stops after the attempt limit, keeps other errors immediate and does not remember failed searches", async () => {
    identificationPacing.sleep = async () => undefined;
    identificationPacing.maxAttempts = 3;
    let searches = 0;
    let fail: string | null = "rate_limited: provider reported rate limiting (HTTP 429)";
    const { container } = seriesContainer(async (operation) => {
      if (operation === "search") searches += 1;
      if (fail) throw new Error(fail);
      return operation === "search" ? { candidates: [candidate] } : { found: true, metadata: candidate, episodes: [{ season: 1, episode: 1 }] };
    });
    await expect(identifyCatalogFile(container, "Lanterns.S01E01.mkv", "local")).rejects.toThrow(/rate_limited/);
    expect(searches).toBe(3);
    fail = "unavailable: provider unavailable (HTTP 503)";
    await expect(identifyCatalogFile(container, "Lanterns.S01E01.mkv", "local")).rejects.toThrow(/unavailable/);
    expect(searches).toBe(4);
    fail = null;
    expect(await identifyCatalogFile(container, "Lanterns.S01E01.mkv", "local")).toBe("series-lanterns:S01E01");
  });
});
