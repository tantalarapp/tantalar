import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { DownloadJobStore, ReleaseDecisionStore, migrate, openDatabase, type Db } from "@tantalar/db";
import { QualitySettings, defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { autoSearchManaged, listManagedWanted, runAutomaticAcquisition, searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";

describe("automatic managed acquisition", () => {
  let db: Kysely<Db> | null = null;
  afterEach(async () => db?.destroy());

  it("ranks series by profile and title codec for manual and automatic searches", async () => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    const quality = new QualitySettings(db);
    const settings = defaultQualityConfiguration();
    settings.profiles[1] = { ...settings.profiles[1]!, preferredVideoCodec: "hevc" };
    await quality.save(settings);
    const container = new ServiceContainer();
    const episode = { episodeKey: "S01E01", query: "Harbour Desk S01E01", runtimeMinutes: 45 };
    let videoCodecOverride: string | undefined;
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series",
      invoke: async operation => operation === "wanted" ? { wanted: [{ seriesId: "show", ...episode }] }
        : { name: "Harbour Desk", minimumAvailability: "announced", episodes: [episode],
            profile: { name: "hd", preferredQualities: ["1080p"], videoCodecOverride } } });
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({
      releases: ["AVC", "x265"].map(codec => ({ guid: codec, title: `Harbour Desk S01E01 1080p ${codec}`,
        kind: "nzb", downloadUrl: `https://fixture.invalid/${codec}.nzb`, sizeBytes: 1000000000,
        publishedAt: "2026-01-01T00:00:00Z", categories: [5000], indexerId: "indexer" })),
    }) });
    for (const [override, expected] of [[undefined, "x265"], ["none", "AVC"], ["h264", "AVC"], ["hevc", "x265"]] as const) {
      videoCodecOverride = override;
      for (const mode of ["automatic", "interactive"] as const) {
        const result = await searchManagedReleases(container, new ReleaseDecisionStore(db), "series", "show", mode,
          "S01E01", undefined, undefined, undefined, quality);
        expect(result.verdict.winnerGuid, JSON.stringify(result.verdict)).toBe(expected);
        expect(result.verdict.assessments?.filter(row => row.accepted)).toHaveLength(2);
      }
    }
  });

  it("searches the movie title and checks identity before ranking releases", async () => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    const service = new IndexerSettingsService(db);
    await service.add({ limits: { spacingSeconds: 0 }, name: "Fixture", protocol: "newznab", baseUrl: "https://fixture.invalid", apiKey: "fixture" });
    const requests: URLSearchParams[] = [];
    let movieTitle = "The Odyssey";
    const titles = [
      "The.Odyssey.2026.2160p", "The.Odyssey.1997.2160p", "The.Odyssey.Special.Features.2026.2160p",
      "The.Odyssey.2026.Extras.2160p", "The.Odyssey.2160p", "The.Odyssey.Returns.2026.2160p",
    ];
    service.setTransport(async url => {
      requests.push(new URL(url).searchParams);
      return { status: 200, body: `<rss><channel>${titles.map((title, i) =>
        `<item><title>${title}</title><guid>result-${i}</guid><enclosure url="https://fixture.invalid/${i}.nzb" length="1000"/></item>`
      ).join("")}</channel></rss>` };
    });
    const container = new ServiceContainer();
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
      invoke: async () => ({ title: movieTitle, year: 2026, minimumAvailability: "announced" }) });
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer",
      invoke: async (_, input) => service.search(input) });
    for (const mode of ["interactive", "automatic"] as const) {
      const result = await searchManagedReleases(container, new ReleaseDecisionStore(db), "movie", "odyssey", mode);
      expect(Object.fromEntries(requests.at(-1)!)).toMatchObject({ t: "movie", cat: "2000", q: "The Odyssey" });
      expect(result.candidates.map(c => c.release.title)).toEqual([titles[0]]);
    }
    const search = (mode: "automatic" | "interactive", query?: string) =>
      searchManagedReleases(container, new ReleaseDecisionStore(db!), "movie", "fixture", mode, undefined, undefined, query);
    titles.splice(0, titles.length, "Alternate.Title.2026.1080p");
    expect.soft((await search("interactive", "Alternate Title")).candidates).toHaveLength(1);
    expect(requests.at(-1)?.get("q")).toBe("Alternate Title");
    expect((await search("automatic", "Alternate Title")).candidates).toHaveLength(0);
    expect((await search("interactive", "   ")).candidates).toHaveLength(0);
    movieTitle = "North & South";
    titles[0] = "North.and.South.2026.1080p";
    expect.soft((await search("automatic")).candidates).toHaveLength(1);
    titles.push("North.and.South.1998.1080p", "North.and.South.2026.Extras.1080p", "North.and.South.Returns.2026.1080p");
    expect((await search("interactive")).candidates.map(c => c.release.title)).toEqual([titles[0]]);
    expect(requests.at(-1)?.get("q")).toBe("North and South");
    await search("interactive", "North & South");
    expect(requests.at(-1)?.get("q")).toBe("North & South");
    titles.length = 1;
    movieTitle = "North and South";
    titles[0] = "North.&amp;.South.2026.1080p";
    expect.soft((await search("interactive")).candidates).toHaveLength(1);
    await service.search({ mode: "interactive", query: "Series", categories: [2000], season: 1, episode: 2 });
    expect(Object.fromEntries(requests.at(-1)!)).toMatchObject({ t: "tvsearch", cat: "5000", season: "1", ep: "2" });
  });

  it.each([
    ["Étoile — Le Retour", "Etoile - Le Retour", "Etoile.Le.Retour", "Etoile.Le.Depart"],
    ["Cafe\u0301 ‘Bleu’", "Cafe 'Bleu'", "Cafe.Bleu", "Cafe.Rouge"],
    ["D’Arcy", "D'Arcy", "DArcy", "Darcyson"],
    ["Æther “Nord”", 'Aether "Nord"', "Aether.Nord", "Aether.South"],
    ["Bølgen", "Bolgen", "Bolgen", "Bolgen.Part.Two"],
    ["WALL·E", "WALL E", "WALL.E", "WALL"],
    ["S.W.A.T.", "S.W.A.T.", "S.W.A.T.", "S.W.A.T.Team"],
    ["C++", "C++", "C++", "C"],
    ["C", "C", "C", "C++"],
    ["C#", "C#", "C#", "C"],
    ["R&D + 50%?", "R&D + 50%?", "R.and.D.+.50", "R.and.D.50"],
    ["Wind & Rain", "Wind and Rain", "Wind.and.Rain", "Wind.or.Rain"],
    ["カ\u3099ラスの星", "ガラスの星", "ガラスの星", "カラスの星"],
    ["서울의 봄", "서울의 봄", "서울의.봄", "서울의.밤"],
  ])("keeps the identity of %s through provider requests and results", async (name, sent, match, other) => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    const service = new IndexerSettingsService(db);
    await service.add({ limits: { spacingSeconds: 0 }, name: "Fixture", protocol: "newznab", baseUrl: "https://fixture.invalid", apiKey: "fixture" });
    const container = new ServiceContainer();
    const episode = { episodeKey: "S01E02", query: `${name} S01E02` };
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
      invoke: async () => ({ title: name, year: 2011, minimumAvailability: "announced" }) });
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series",
      invoke: async operation => operation === "wanted" ? { wanted: [] }
        : { name, year: 2011, minimumAvailability: "announced", episodes: [episode] } });
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer",
      invoke: async (_, input) => service.search(input) });
    for (const kind of ["movie", "series"] as const) {
      const suffix = kind === "movie" ? ".2011" : ".S01E02";
      const titles = [match + suffix, other + suffix, match + (kind === "movie" ? ".2014" : ".S01E03")];
      const requests: URLSearchParams[] = [];
      service.setTransport(async url => {
        requests.push(new URL(url).searchParams);
        return { status: 200, body: `<rss><channel>${titles.map((title, i) =>
          `<item><title><![CDATA[${title}]]></title><guid>result-${i}</guid><enclosure url="https://fixture.invalid/${i}.nzb" length="1000"/></item>`
        ).join("")}</channel></rss>` };
      });
      const search = (mode: "automatic" | "interactive", query?: string) =>
        searchManagedReleases(container, new ReleaseDecisionStore(db!), kind, "fixture", mode,
          kind === "series" ? episode.episodeKey : undefined, undefined, query);
      for (const mode of ["interactive", "automatic"] as const) {
        const result = await search(mode);
        expect(result.candidates.map(c => c.release.title)).toEqual([titles[0]]);
        expect(requests.at(-1)?.get("q")).toBe(kind === "movie" ? sent : sent + " S01E02");
        if (kind === "series") expect(Object.fromEntries(requests.at(-1)!)).toMatchObject({ season: "1", ep: "2" });
      }
      const manual = name + " + &cat=1 #/?%";
      await search("interactive", manual);
      expect(requests.at(-1)?.get("q")).toBe(manual);
      expect(requests.at(-1)?.getAll("cat")).toEqual([kind === "movie" ? "2000" : "5000"]);
    }
  });

  it.each<[name: string, year: number | undefined, accepted: string[], refused: string[], originCountry?: string[]]>([
    ["Dark", 2017, [
      "Dark.S01E01.1080p.WEB.h264-GRP", "Dark.2017.S01E01.1080p", "Dark (2017) - S01E01 - Secrets 1080p", "dark_s01e01_1080p",
      "Dark.S01E01E02.1080p", "Dark.S01E01-E02.1080p", "Dark.S01.E01.1080p", "[GRP] Dark - S01E01 1080p",
      "www.indexer.example    -    Dark S01E01 1080p WEB-GRP", "Dark.1x01.1080p", "Dark.Season.1.Episode.1.1080p",
    ], [
      "Dark.S01.1080p", "Dark.Season.1.1080p", "Dark.S01-S03.1080p", "Dark.The.Complete.Series.1080p",
      "Dark.Season.1.Episode.5.1080p", "Dark.1x02.1080p", "www.indexer.example - Dark Matter S01E01 1080p",
      "Dark.Matter.S01E01.1080p", "Dark.S01E02.1080p", "Dark.S02E01.1080p", "Dark.S01E02E03.1080p", "Dark.S01E010.1080p",
      "After.Dark.S01E01.1080p", "Dark.1998.S01E01.1080p", "Dark.Matter.S01.1080p", "Dark.S02.1080p", "Dark.1080p",
    ]],
    ["The Office", 2005, ["The.Office.S01E01.1080p", "The.Office.2005.S01E01.1080p"], ["The.Office.Party.S01E01.1080p"], ["US"]],
    ["The Office (US)", undefined, ["The.Office.US.S01E01.1080p", "The.Office.S01E01.1080p"], ["The.Office.UK.S01E01.1080p"]],
    ["Doctor Who", 2005, ["Doctor.Who.2005.S01E01.1080p", "Doctor.Who.S01E01.1080p"], ["Doctor.Who.1963.S01E01.1080p"]],
    ["Doctor Who (2005)", undefined, ["Doctor.Who.2005.S01E01.1080p", "Doctor.Who.S01E01.1080p"], ["Doctor.Who.1963.S01E01.1080p"]],
    ["Law & Order", 1990, ["Law.and.Order.S01E01.1080p", "Law.&.Order.S01E01.1080p", "Law.Order.S01E01.1080p"], ["Law.and.Order.SVU.S01E01.1080p"]],
    ["Élite", 2018, ["Elite.S01E01.1080p"], []],
    ["Grey's Anatomy", 2005, ["Greys.Anatomy.S01E01.1080p", "Grey's.Anatomy.S01E01.1080p", "Grey\u2019s Anatomy S01E01 1080p"], []],
    ["S.W.A.T.", 2017, ["S.W.A.T.2017.S01E01.1080p", "SWAT.S01E01.1080p"], []],
    ["The Last of Us", 2023, ["The.Last.of.Us.S01E01.1080p"], ["The.Last.of.S01E01.1080p"]],
    ["1923", 2022, ["1923.S01E01.1080p", "1923.2022.S01E01.1080p"], ["Yellowstone.1923.S01E01.1080p"]],
  ])("accepts only releases of the wanted episode of %s (%s)", async (name, year, accepted, refused, originCountry) => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    const container = new ServiceContainer();
    const episode = { episodeKey: "S01E01", query: `${name} S01E01` };
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series",
      invoke: async operation => operation === "wanted" ? { wanted: [{ seriesId: "series-x", ...episode }] }
        : { name, ...(year ? { year } : {}), ...(originCountry ? { originCountry } : {}), minimumAvailability: "announced", episodes: [episode] } });
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({
      releases: [...accepted, ...refused].map((title, i) => ({ guid: `result-${i}`, title, kind: "nzb", downloadUrl: `https://fixture.invalid/${i}.nzb`,
        sizeBytes: 1000, publishedAt: "2026-12-01T00:00:00Z", categories: [5000], indexerId: "indexer" })),
    }) });
    const search = async (mode: "automatic" | "interactive", query?: string) =>
      (await searchManagedReleases(container, new ReleaseDecisionStore(db!), "series", "series-x", mode, "S01E01", undefined, query))
        .candidates.map(candidate => candidate.release.title);
    expect(await search("automatic")).toEqual(accepted);
    expect(await search("interactive")).toEqual(accepted);
    // A manual query can use a localized title or a full release name.
    expect(await search("interactive", "Another name")).toEqual([...accepted, ...refused]);
  });

  it.each<[known: string, originCountry: string[] | undefined, accepted: string[]]>([
    ["is the US", ["US"], ["The.Office.S01E01.1080p", "The.Office.US.S01E01.1080p", "The.Office.2005.US.S01E01.1080p"]],
    ["is the UK", ["GB"], ["The.Office.S01E01.1080p", "The.Office.UK.S01E01.1080p"]],
    ["is France", ["FR"], ["The.Office.S01E01.1080p"]],
    ["is unknown", undefined, ["The.Office.S01E01.1080p"]],
  ])("downloads no release of a show with the same name from another country when the country %s", async (_, originCountry, accepted) => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    const container = new ServiceContainer();
    const episode = { episodeKey: "S01E01", query: "The Office S01E01" };
    container.register({ pluginId: "series", capability: "dev.tantalar.capability.automation.series",
      invoke: async operation => operation === "wanted" ? { wanted: [{ seriesId: "series-x", ...episode }] }
        : { name: "The Office", year: originCountry?.[0] === "GB" ? 2001 : 2005, ...(originCountry ? { originCountry } : {}), minimumAvailability: "announced", episodes: [episode] } });
    const titles = ["The.Office.S01E01.1080p", "The.Office.US.S01E01.1080p", "The.Office.UK.S01E01.1080p", "The.Office.2005.US.S01E01.1080p"];
    container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({
      releases: titles.map((title, i) => ({ guid: `result-${i}`, title, kind: "nzb", downloadUrl: `https://fixture.invalid/${i}.nzb`,
        sizeBytes: 1000, publishedAt: "2026-12-01T00:00:00Z", categories: [5000], indexerId: "indexer" })),
    }) });
    const search = async (mode: "automatic" | "interactive") => (await searchManagedReleases(container, new ReleaseDecisionStore(db!), "series", "series-x", mode, "S01E01"))
      .candidates.map(candidate => candidate.release.title);
    expect(await search("automatic")).toEqual(accepted);
    // A person can still choose each of them.
    expect(await search("interactive")).toEqual(expect.arrayContaining(titles.slice(0, 3)));
  });

  it("uses the interactive policy verdict and dispatches only its accepted winner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-automatic-acquisition-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const decisions = new ReleaseDecisionStore(db);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    container.register({
      pluginId: "movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (operation) => operation === "scan"
        ? { wanted: [{ movieId: "movie-auto", query: "Automatic Movie 2026" }] }
        : operation === "get-movie"
          ? {
              movieId: "movie-auto",
              title: "Automatic Movie",
              year: 2026,
              availableAt: "2020-01-01",
              minimumAvailability: "released",
              profile: { name: "hd", preferredQualities: ["1080p"] },
            }
          : { acquired: true },
    });
    container.register({
      pluginId: "indexer",
      capability: "dev.tantalar.capability.indexer",
      invoke: async () => ({
        releases: [
          {
            guid: "auto-rejected",
            title: "Automatic Movie 2026 480p",
            kind: "torrent",
            downloadUrl: "magnet:?xt=urn:btih:1111111111111111111111111111111111111111",
            sizeBytes: 1_000,
            publishedAt: "2026-08-26T12:00:00.000Z",
            seeders: 100,
            categories: [1000],
            indexerId: "indexer",
          },
          {
            guid: "auto-accepted",
            title: "Automatic Movie 2026 1080p",
            kind: "torrent",
            downloadUrl: "magnet:?xt=urn:btih:2222222222222222222222222222222222222222",
            sizeBytes: 2_000,
            publishedAt: "2026-08-26T12:00:00.000Z",
            seeders: 20,
            categories: [1000],
            indexerId: "indexer",
          },
        ],
      }),
    });
    const dispatched: string[] = [];
    container.register({
      pluginId: "dev.tantalar.plugin.torrent-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (_operation, payload) => {
        dispatched.push(String(payload.title));
        return { downloadId: "tn-auto", itemKey: "movie-auto", state: "queued", progressPercent: 0, sizeBytes: 2_000 };
      },
    });

    const interactive = await searchManagedReleases(container, decisions, "movie", "movie-auto", "interactive", undefined, bus);
    const automatic = await searchManagedReleases(container, decisions, "movie", "movie-auto", "automatic");
    expect(automatic.verdict.rejected).toEqual(interactive.verdict.rejected);
    expect(automatic.verdict.assessments).toEqual(interactive.verdict.assessments);
    expect(interactive.verdict.rejected).toContainEqual({ guid: "auto-rejected", reason: "quality_below_profile" });
    expect(await listManagedWanted(container)).toEqual([{
      kind: "movie",
      id: "movie-auto",
      itemKey: "movie-auto",
      query: "Automatic Movie 2026",
      versionId: "default",
      versionName: "Default",
    }]);
    expect(await runAutomaticAcquisition(container, decisions, jobs, bus)).toMatchObject({ searched: 1, grabbed: 1 });
    expect(dispatched).toEqual(["Automatic Movie 2026 1080p"]);
    expect((await jobs.list())[0]).toMatchObject({ itemKey: "movie-auto", providerJobId: "tn-auto" });
    expect((await decisions.listForItem("movie-auto"))[0]).toMatchObject({ mode: "automatic", outcome: "accepted", guid: "auto-accepted" });
    const snapshots = await bus.read({ typePrefix: "dev.tantalar.event.release.decision.recorded" });
    expect(snapshots.map((event) => event.payload.mode)).toEqual(["interactive", "automatic"]);
    expect(snapshots[0]?.payload.assessments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        accepted: false,
        reasons: [{ code: "quality_below_profile", message: "Rejected: quality below the profile minimum" }],
      }),
      expect.objectContaining({
        accepted: true,
        reasons: expect.arrayContaining([
          { code: "preferred_quality", message: "Quality matches the monitoring profile" },
          { code: "best_quality_available", message: "Best quality available (1080p)" },
        ]),
      }),
    ]));
    expect(JSON.stringify(snapshots)).not.toContain("magnet:");
    expect(JSON.stringify(snapshots)).not.toContain("auto-accepted");
  });

  it("runs a title's automatic search only for a monitored wanted title and never grabs twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-auto-search-title-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const jobs = new DownloadJobStore(db);
    const decisions = new ReleaseDecisionStore(db);
    const bus = new EventBus(db);
    const container = new ServiceContainer();
    let monitored = false;
    let wanted = [{ movieId: "movie-title", query: "Title Movie 2026" }];
    container.register({
      pluginId: "movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async (operation) => operation === "scan"
        ? { wanted }
        : operation === "get-movie"
          ? { movieId: "movie-title", title: "Title Movie", year: 2026, monitored, availableAt: "2020-01-01",
              minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] } }
          : { acquired: true },
    });
    container.register({
      pluginId: "indexer",
      capability: "dev.tantalar.capability.indexer",
      invoke: async () => ({ releases: [{
        guid: "title-accepted", title: "Title Movie 2026 1080p", kind: "torrent",
        downloadUrl: "magnet:?xt=urn:btih:4444444444444444444444444444444444444444",
        sizeBytes: 2_000, publishedAt: "2026-08-26T12:00:00.000Z", seeders: 20, categories: [1000], indexerId: "indexer",
      }] }),
    });
    const dispatched: string[] = [];
    container.register({
      pluginId: "dev.tantalar.plugin.torrent-native",
      capability: "dev.tantalar.capability.download-client",
      invoke: async (_operation, payload) => {
        dispatched.push(String(payload.title));
        return { downloadId: "tn-title", itemKey: "movie-title", state: "queued", progressPercent: 0, sizeBytes: 2_000 };
      },
    });
    const run = () => autoSearchManaged(container, decisions, jobs, bus, undefined, "movie", "movie-title");

    expect(await run()).toEqual({ refused: "unmonitored", attempts: [], remaining: 0 });
    expect(dispatched).toEqual([]);
    monitored = true;
    expect(await run()).toMatchObject({ attempts: [{ outcome: "grabbed", release: { title: "Title Movie 2026 1080p" } }], remaining: 0 });
    expect(await run()).toMatchObject({ attempts: [{ outcome: "active" }] });
    expect(dispatched).toEqual(["Title Movie 2026 1080p"]);
    expect(await jobs.list()).toHaveLength(1);
    wanted = [];
    expect(await run()).toEqual({ refused: "nothing-wanted", attempts: [], remaining: 0 });
  });

  it.each(["no indexer", "no indexer with automatic search"])("says that an indexer is missing with %s", async (setup) => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-auto-search-none-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const container = new ServiceContainer();
    container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
      invoke: async (operation) => operation === "scan" ? { wanted: [{ movieId: "movie-title", query: "Title Movie 2026" }] }
        : { movieId: "movie-title", title: "Title Movie", year: 2026, monitored: true, availableAt: "2020-01-01", minimumAvailability: "released", profile: { name: "hd", preferredQualities: ["1080p"] } } });
    // Each enabled indexer is behind one provider of the server.
    if (setup !== "no indexer") container.register({ pluginId: "dev.tantalar.core.configured-indexers", capability: "dev.tantalar.capability.indexer",
      invoke: async (operation) => operation === "status" ? { enabled: true, automatic: false } : { releases: [] } });
    expect(await autoSearchManaged(container, new ReleaseDecisionStore(db), new DownloadJobStore(db), new EventBus(db), undefined, "movie", "movie-title"))
      .toEqual({ refused: "no-indexer", attempts: [], remaining: 0 });
  });

  describe("after a failed download", () => {
    const INCOMPLETE = "The download is incomplete and has no PAR2 recovery files. Search for another release.";
    const [one, two, three] = ["ONE", "TWO", "THREE"].map(group => `Fixture.Movie.2024.1080p.WEB-${group}`) as [string, string, string];
    let jobs: DownloadJobStore, decisions: ReleaseDecisionStore, titles: string[], client: string[];
    /** The download that the client still holds, or gives back for each add. */
    let held: string | null, fixedId: string | null;
    let run: () => Promise<{ outcome: string; reason?: string }>;
    const queue = async () => (await jobs.list()).map(job => `${job.title} ${job.state}`);
    const fail = async (reason = INCOMPLETE) => jobs.markFailed((await jobs.list())[0]!.jobId, reason);

    beforeEach(async () => {
      db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
      await migrate(db);
      jobs = new DownloadJobStore(db);
      decisions = new ReleaseDecisionStore(db);
      titles = [one]; client = []; held = null; fixedId = null;
      const bus = new EventBus(db), container = new ServiceContainer();
      container.register({ pluginId: "movies", capability: "dev.tantalar.capability.automation.movies",
        invoke: async operation => operation === "scan" ? { wanted: [{ movieId: "movie-1", query: "Fixture Movie 2024" }] }
          : { movieId: "movie-1", title: "Fixture Movie", year: 2024, monitored: true, minimumAvailability: "announced" } });
      container.register({ pluginId: "indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({
        releases: titles.map(title => ({ guid: title, title, kind: "nzb", downloadUrl: `https://fixture.invalid/${title}.nzb`,
          sizeBytes: 1000, publishedAt: "2026-12-01T00:00:00Z", categories: [2000], indexerId: "indexer" })),
      }) });
      let sequence = 0;
      container.register({ pluginId: "dev.tantalar.plugin.usenet-native", capability: "dev.tantalar.capability.download-client",
        invoke: async (operation, payload) => {
          const downloadId = operation === "add" ? fixedId ?? held ?? `nzb-${++sequence}` : String(payload.downloadId);
          if (held === downloadId && operation === "remove") held = null;
          client.push(`${operation} ${downloadId}${payload.keepFiles === false ? " with files" : ""}`);
          return operation === "add" ? { downloadId, itemKey: "movie-1", state: "queued", progressPercent: 0, sizeBytes: 1000 } : { removed: true };
        } });
      run = async () => (await autoSearchManaged(container, decisions, jobs, bus, undefined, "movie", "movie-1")).attempts[0]!;
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await run()).toMatchObject({ outcome: "active" });
    });

    it("downloads another release in place of a failed one", async () => {
      await fail();
      titles = [one, two];
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await queue()).toEqual([`${two} queued`]);
      expect(client).toEqual(["add nzb-1", "add nzb-2", "remove nzb-1 with files"]);
      expect(await jobs.list({ includeHistory: true })).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: one, state: "failed", removed: true, failureReason: INCOMPLETE })]));
      // Replacement never blocks a release.
      expect(await decisions.listBlocklist()).toEqual([]);
    });

    it("says that each release failed before, and offers them again after a person removes the entry", async () => {
      await fail();
      expect(await run()).toMatchObject({ outcome: "refused", reason: expect.stringContaining("Each suitable release failed before.") });
      titles = [one, two];
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      await fail();
      expect(await run()).toMatchObject({ outcome: "refused", reason: expect.stringContaining("Each suitable release failed before.") });
      expect(await queue()).toEqual([`${two} failed`]);
      await jobs.remove((await jobs.list())[0]!.jobId);
      titles = [one];
      expect(await run()).toMatchObject({ outcome: "grabbed" });
    });

    it.each([
      "The Usenet connection timed out or closed after retries. Retry to resume the saved download.",
      "The Usenet server rejected authentication. Check credentials and the provider connection limit, then retry.",
      "Post-processing tools are unavailable. Install par2cmdline and 7-Zip, then restart Tantalar.",
      "The download exceeded its storage limit. Check free space and download limits, then retry.",
      "The download provider failed. Check its connection and settings, then retry.",
      "Saved progress belongs to more than one download. Keep the files, remove the queue entry and search again.",
    ])("leaves the download for Retry: %s", async reason => {
      await fail(reason);
      titles = [one, two];
      expect(await run()).toMatchObject({ outcome: "skipped", reason: expect.stringContaining("Retry it in Downloads") });
      expect(await queue()).toEqual([`${one} failed`]);
      expect(client).toEqual(["add nzb-1"]);
    });

    it.each([
      "A Usenet article is missing on all configured servers. Search for another release or add a fill server.",
      "Downloaded data failed its integrity check. Retry or search for another release.",
      "This archive requires a password. Search for an unencrypted release.",
      "The download client no longer has this download. Remove it from the queue, then search for another release.",
    ])("takes another release: %s", async reason => {
      await fail(reason);
      titles = [one, two];
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await queue()).toEqual([`${two} queued`]);
    });

    // Remove in Tantalar does not give this state. No download program of Tantalar reports it, but one of another maker can.
    it("downloads the title again when the download program reports that a person stopped the download there", async () => {
      await jobs.updateProgress((await jobs.list())[0]!.jobId, { state: "cancelled" });
      titles = [one, two];
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await queue()).toHaveLength(1);
      expect(await queue()).toEqual([expect.stringMatching(/ queued$/)]);
    });

    it("drops the failed download that the client gives back for a new release", async () => {
      await fail();
      titles = [one, three];
      held = "nzb-1";
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await queue()).toEqual([`${three} queued`]);
      expect(client.slice(1)).toEqual(["add nzb-1", "remove nzb-1 with files", "add nzb-2"]);
    });

    it("starts the entry again when the client always gives the same download identity", async () => {
      await fail();
      titles = [two];
      fixedId = "nzb-1";
      expect(await run()).toMatchObject({ outcome: "grabbed" });
      expect(await queue()).toEqual([`${two} queued`]);
      expect(await jobs.list({ includeHistory: true })).toHaveLength(1);
      expect(client.at(-1)).toBe("add nzb-1");
    });
  });

  it("keeps every failing policy reason when availability rejects a candidate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-unavailable-acquisition-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
    await migrate(db);
    const decisions = new ReleaseDecisionStore(db);
    const container = new ServiceContainer();
    container.register({
      pluginId: "movies",
      capability: "dev.tantalar.capability.automation.movies",
      invoke: async () => ({
        movieId: "movie-future",
        title: "Future Movie",
        year: 2999,
        availableAt: "2999-01-01",
        minimumAvailability: "released",
        profile: {
          name: "restricted",
          preferredQualities: ["1080p"],
          maxSizeBytes: 1_000,
          minSeeders: 10,
          preferredLanguages: ["en"],
        },
      }),
    });
    container.register({
      pluginId: "indexer",
      capability: "dev.tantalar.capability.indexer",
      invoke: async () => ({
        releases: [{
          guid: "unavailable-bad",
          title: "Future Movie 2999 720p",
          kind: "torrent",
          downloadUrl: "magnet:?xt=urn:btih:3333333333333333333333333333333333333333",
          sizeBytes: 2_000,
          publishedAt: "2026-08-26T12:00:00.000Z",
          seeders: 1,
          language: "de",
          categories: [1000],
          indexerId: "indexer",
        }],
      }),
    });

    const result = await searchManagedReleases(container, decisions, "movie", "movie-future", "automatic");

    expect(result.verdict.assessments).toEqual([{
      guid: "unavailable-bad",
      accepted: false,
      reasons: [
        "size_exceeds_limit",
        "seeders_below_minimum",
        "quality_below_profile",
        "language_not_allowed",
        "availability_not_met",
      ],
    }]);
    expect(result.verdict.rejected).toEqual([{
      guid: "unavailable-bad",
      reason: "size_exceeds_limit",
    }]);
  });
});

afterAll(() => cleanupTempDirectories());
