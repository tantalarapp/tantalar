/**
 * The video format of releases and files: from the names, from saved measurements, and in each answer of the server.
 * Real kernel, plugins, HTTP routes and SQLite database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { detectFileVideoCodec, detectVideoCodec } from "@tantalar/contracts";
import { DownloadJobStore, LibraryRepository, PluginDocumentStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { createListRevision } from "../apps/server/src/kept-lists.js";
import { fileVideoCodec, type MediaProbeDetail } from "../apps/server/src/media-probe.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const video = (codec: string | undefined, isDefault = false) => ({ index: 0, type: "video" as const, isDefault, isForced: false, ...(codec ? { codec } : {}) });
const detail = (...streams: MediaProbeDetail["streams"]): MediaProbeDetail => ({ streams });

describe("detectVideoCodec", () => {
  it.each([
    "Film.2024.1080p.WEB-DL.HEVC-GROUP", "Film 2024 H.265", "Film 2024 H 265", "Film.2024.h265", "Film_2024_x265_10bit", "Film.2024.X265-GROUP",
    "Film.2024.x.265", "Film.2024.HEVC10.mkv", "Film [HEVC x265 10bit].mkv", "Film.2024.x265-10bit", "film-hvc1.mp4",
  ])("reads HEVC from %s", name => expect(detectVideoCodec(name)).toBe("hevc"));
  it.each([
    "Film.2024.1080p.BluRay.AVC.REMUX", "Film 2024 H.264", "Film 2024 h 264", "Film.2024.H264-GROUP", "Film_2024_x264_", "Film (2024) [x264].mkv",
    "Film.2024.AVC1.mp4", "Film H.264 AVC x264", "Film.2024.DDP5.1x264-GROUP",
  ])("reads H.264 from %s", name => expect(detectVideoCodec(name)).toBe("h264"));
  it.each([
    "", "Film.2024.2160p.UHD.BluRay.HDR", "Film.2024.1080p.WEB-DL", "Film.2024.AV1-GROUP", "Film.2024.VP9", "Film.2003.XviD", "Film.2024.x266",
    // More than one format.
    "Film.2024.x264.x265", "Film HEVC from AVC source", "Film.2024.HEVC.and.AV1", "Film.MPEG-2.H.264", "Film.MPEG.2.H.264", "Film.VC.1.x264",
    // Not a format of their own.
    "AVCHD disc", "Film.2024.max265", "Film 1x264", "Film.x2650", "Film.2024.NVENC", "Éhevc", "Film H.2640",
  ])("gives no format for %j", name => expect(detectVideoCodec(name)).toBeUndefined());
});

describe("detectFileVideoCodec", () => {
  it.each([
    ["Film.2024.1080p.WEB-DL.AV1-GROUP.mkv", "av1"], ["Film (2024) [av1 10bit].mkv", "av1"], ["film_av01_.mp4", "av1"], ["Film.2024.DDP5.1AV1.mkv", "av1"], ["Film AV1 av01.mkv", "av1"],
    ["Film 2024 VP9.webm", "vp9"], ["film-vp09.mp4", "vp9"], ["Film.VP8.webm", "vp8"], ["film.vp08.webm", "vp8"],
    ["Film x265.mkv", "hevc"], ["Film H.264.mkv", "h264"],
  ])("reads %s as %s", (name, codec) => expect(detectFileVideoCodec(name)).toBe(codec));
  it.each([
    "", "Film.2024.2160p.WEB-DL.webm", "Film AV1 x265.mkv", "Film av01 x265.mkv", "Film AV1 x264.mkv", "Film VP8 VP9.webm", "Film AV1 VP9.mkv", "Film AV1 XviD.mkv", "Film VC-1.mkv", "Film x266.mkv",
    "Film AV10.mkv", "Film AV001.mkv", "Film AV 1.mkv", "Film VP-9.mkv", "Film VP90.mkv", "Film MVP9.mkv", "FilmAV1.mkv", "Film AV1an.mkv",
  ])("gives no format for %j", name => expect(detectFileVideoCodec(name)).toBeUndefined());
  it("leaves the format of a release name as it is", () => {
    for (const name of ["Film.2024.AV1-GROUP", "Film.2024.VP9", "Film.2024.VP8", "Film.2024.av01"]) expect(detectVideoCodec(name), name).toBeUndefined();
  });
});

describe("fileVideoCodec", () => {
  it("prefers the measured format to the file name", () => {
    expect(fileVideoCodec(detail(video("hevc")), "/media/Film x264.mkv")).toBe("hevc");
    expect(fileVideoCodec(detail(video("h264")), "/media/Film x265.mkv")).toBe("h264");
    for (const codec of ["av1", "vp9", "vp8"]) expect(fileVideoCodec(detail(video(codec)), "/media/Film x265.mkv")).toBe(codec);
    expect(fileVideoCodec(detail(video("hevc")), "/media/Film AV1.mkv")).toBe("hevc");
    // A measured format without a name here is not the one of the file name.
    for (const codec of ["mpeg2video", "vc1", "unknown"]) expect(fileVideoCodec(detail(video(codec)), "/media/Film AV1.mkv"), codec).toBeUndefined();
  });
  it("reads the file name only without a measured format, and never the folder", () => {
    expect(fileVideoCodec(undefined, "/media/Film x265.mkv")).toBe("hevc");
    expect(fileVideoCodec(detail(), "/media/Film x265.mkv")).toBe("hevc");
    expect(fileVideoCodec(detail(video(undefined)), "/media/Film x265.mkv")).toBe("hevc");
    expect(fileVideoCodec(undefined, "/media/x265/Film.mkv")).toBeUndefined();
    expect(fileVideoCodec(undefined, "/media/Film AV1.mkv")).toBe("av1");
    expect(fileVideoCodec(detail(), "/media/Film VP9.webm")).toBe("vp9");
    expect(fileVideoCodec(undefined, "/media/AV1/Film.mkv")).toBeUndefined();
  });
  it("takes the format of the imported release only without a measured format and without a label in the file name", () => {
    expect(fileVideoCodec(undefined, "/media/Film (2024).mkv", "hevc")).toBe("hevc");
    expect(fileVideoCodec(detail(), "/media/Film (2024).mkv", "h264")).toBe("h264");
    expect(fileVideoCodec(detail(video("av1")), "/media/Film (2024).mkv", "hevc")).toBe("av1");
    expect(fileVideoCodec(detail(video("h264")), "/media/Film (2024).mkv", "hevc")).toBe("h264");
    expect(fileVideoCodec(undefined, "/media/Film x264.mkv", "hevc")).toBe("h264");
    for (const [label, codec] of [["AV1", "av1"], ["av01", "av1"], ["VP9", "vp9"], ["vp08", "vp8"]]) expect(fileVideoCodec(undefined, `/media/Film ${label}.mkv`, "hevc"), label).toBe(codec);
    for (const label of ["x264 x265", "AV1 x265", "av01 vp09", "XviD"]) expect(fileVideoCodec(undefined, `/media/Film ${label}.mkv`, "hevc"), label).toBeUndefined();
  });
  it("takes the picture of the file when it has more video streams", () => {
    expect(fileVideoCodec(detail(video("h264"), video("hevc", true)), "Film.mkv")).toBe("hevc");
    expect(fileVideoCodec(detail(video("hevc"), video("hevc")), "Film.mkv")).toBe("hevc");
    expect(fileVideoCodec(detail(video("h264"), video("hevc")), "Film x265.mkv")).toBeUndefined();
    expect(fileVideoCodec(detail(video("h264"), video("av1", true)), "Film.mkv")).toBe("av1");
    expect(fileVideoCodec(detail(video("av1"), video("vp9")), "Film AV1.mkv")).toBeUndefined();
    expect(fileVideoCodec(detail(video(undefined, true), video("hevc")), "Film.mkv")).toBeUndefined();
    expect(fileVideoCodec(detail({ ...video("mjpeg", true), type: "other" }, video("hevc")), "Film.mkv")).toBe("hevc");
  });
});

describe("answers of the server", () => {
  const SERVING = "dev.tantalar.capability.serving", MOVIES = "dev.tantalar.capability.automation.movies", SERIES = "dev.tantalar.capability.automation.series";
  let kernel: Kernel, url: string, headers: Record<string, string>, films: string, shows: string, movieId: string, otherId: string, seriesId: string;
  const get = async (path: string) => {
    const response = await fetch(`${url}/api/v1${path}`, { headers });
    const text = await response.text();
    expect(response.status, text.slice(0, 300)).toBe(200);
    return JSON.parse(text) as Record<string, any>;
  };
  const invoke = (capability: string, operation: string, payload: Record<string, unknown>) =>
    kernel.container.resolve(capability).invoke(operation, payload) as Promise<any>;
  const mount = (id: string, capability: string, folder: string) => kernel.supervisor.mount({ id, version: "0.1.0", protocolVersion: 1, provides: [capability],
    requires: [], subscriptions: [], entry: { command: `node ${resolve(`plugins/${folder}/dist/plugin.js`)}` } }, {});
  /** A file of the catalog. `measured` is the saved measurement of an earlier scan. */
  const add = async (fileId: string, libraryId: string, itemKey: string, path: string, measured?: string) => {
    const now = new Date().toISOString();
    await kernel.db.insertInto("media_catalog").values({ fileId, libraryId, itemKey, versionId: "default", path, quality: "1080p", method: "existing",
      sourceHash: `hash-${fileId}`, importedAt: now, updatedAt: now }).execute();
    if (measured) await new PluginDocumentStore(kernel.db).put("dev.tantalar.core.probes.v1", fileId, { fingerprint: "saved", sizeBytes: 1,
      summary: { videoCodec: measured, audioCodec: "aac", audioTracks: [] }, detail: { streams: [video(measured, true)] } });
  };
  const codecs = (rows: Array<Record<string, any>>, key = "fileId") => Object.fromEntries(rows.map(row => [row[key], row.videoCodecs ?? row.videoCodec]));

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-video-codec-"));
    kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, database: { dialect: "sqlite", sqlite: { path: join(dir, "test.db") } } } });
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-codec-1", "admin"));
    headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    const libraries = new LibraryRepository(kernel.db);
    films = (await libraries.create({ name: "Films", kind: "movie", rootPath: "/media/films" })).id;
    shows = (await libraries.create({ name: "Shows", kind: "series", rootPath: "/media/shows" })).id;
    await mount("dev.tantalar.plugin.movies", MOVIES, "movies");
    await mount("dev.tantalar.plugin.series", SERIES, "series");
    movieId = (await invoke(MOVIES, "add-movie", { title: "Two Copies", year: 2024 })).movieId;
    otherId = (await invoke(MOVIES, "add-movie", { title: "Other Format", year: 2024 })).movieId;
    seriesId = (await invoke(SERIES, "add-series", { name: "Fixture Show", seasons: 1, episodesPerSeason: 2 })).seriesId;
    await add("copy-a", films, movieId, "/media/films/Two Copies x264.mkv", "hevc");
    await add("copy-b", films, movieId, "/media/films/Two Copies (2024) BluRay REMUX H.264.mkv");
    await add("other", films, otherId, "/media/films/Other Format x265.mkv", "av1");
    await add("named", films, "existing:named", "/media/films/Named x265.mkv");
    await add("episode-1", shows, `${seriesId}:S01E01`, "/media/shows/Fixture Show/Fixture Show S01E01.mkv", "h264");
    await add("episode-2", shows, `${seriesId}:S01E02`, "/media/shows/Fixture Show/Fixture Show S01E02 BluRay REMUX.mkv", "hevc");
    await add("web-1", shows, "existing:web-1", "/media/shows/Web Show/Season 1/Web Show S01E01.webm", "vp9");
    await add("web-2", shows, "existing:web-2", "/media/shows/Web Show/Season 1/Web Show S01E02 AV1.mkv");
    await add("web-3", shows, "existing:web-3", "/media/shows/Web Show/Season 1/Web Show S01E03 AV1 x265.mkv");
    await add("web-4", shows, "existing:web-4", "/media/shows/Web Show/Season 1/Web Show S01E04 VP8.webm");
    const jobs = new DownloadJobStore(kernel.db);
    for (const [index, title] of ["Queued.2024.1080p.x265", "Queued.2024.1080p.BluRay.REMUX.AVC", "Queued.2024.1080p"].entries()) {
      await jobs.create({ itemKey: `movie-queued-${index}`, title, source: "torrent", providerPluginId: "fixture", providerJobId: `job-${index}`, sourceRef: `sha256:${String(index).repeat(64)}` });
    }
    kernel.container.register({ pluginId: "fixture-indexer", capability: "dev.tantalar.capability.indexer", invoke: async () => ({ releases: ["HEVC", "BluRay REMUX x264", "WEB"].map((word, index) => ({
      guid: `release-${index}`, title: `Two Copies 2024 2160p ${word}`, kind: "torrent", sizeBytes: 5_000_000_000, publishedAt: "2024-01-01T00:00:00.000Z",
      categories: [2000], indexerId: "fixture", downloadUrl: `magnet:?xt=urn:btih:${String(index + 1).repeat(40)}`, seeders: 5 })) }) });
    await mount("dev.tantalar.plugin.serving", SERVING, "serving");
    url = await kernel.listen("127.0.0.1", 0);
    // The server gives the catalog to the module after its start.
    await vi.waitFor(async () => expect((await get("/library")).items).toHaveLength(10), { timeout: 8_000, interval: 100 });
  }, 60_000);
  afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });

  it("names the format of each library file", async () => {
    const files = { "copy-a": "hevc", "copy-b": "h264", other: "av1", named: "hevc", "episode-1": "h264", "episode-2": "hevc",
      "web-1": "vp9", "web-2": "av1", "web-3": undefined, "web-4": "vp8" };
    expect(codecs((await get("/library")).items)).toEqual(files);
    expect(codecs((await get("/catalog")).items)).toEqual(files);
    expect(codecs((await get("/catalog/page")).items)).toEqual(files);
    expect((await get("/catalog/items/copy-a")).item.videoCodec).toBe("hevc");
    expect(codecs((await get("/library?seriesOf=episode-1")).items)).toEqual({ "episode-1": "h264", "episode-2": "hevc" });
    expect(codecs((await get(`/acquisition/managed/movie/${movieId}`)).files)).toEqual({ "copy-a": "hevc", "copy-b": "h264" });
  });

  it("filters the files before paging", async () => {
    expect(await get("/catalog/page?videoCodec=hevc&sort=path&dir=asc&pageSize=1&page=2")).toMatchObject({ total: 3, items: [{ fileId: "copy-a" }] });
    expect((await get("/catalog/page?videoCodec=h264")).total).toBe(2);
    expect(await get("/catalog/page?videoCodec=av1&sort=path&dir=asc")).toMatchObject({ total: 2, items: [{ fileId: "other" }, { fileId: "web-2" }] });
    expect((await get("/catalog/page?videoCodec=vp9")).total).toBe(1);
  });

  it("lists, filters and counts the formats of films and shows", async () => {
    const list = await get("/library?explorer=1");
    expect(list.facets.videoCodec).toEqual(["av1", "h264", "hevc", "vp8", "vp9"]);
    expect(await get("/library?explorer=1&filter_kind=movie&filter_videoCodec=av1")).toMatchObject({ total: 1, items: [{ fileId: "other", videoCodec: "av1" }] });
    const film = list.items.find((item: { itemKey: string }) => item.itemKey === movieId);
    expect(film.videoCodecs).toEqual(["h264", "hevc"]);
    expect(film).not.toHaveProperty("videoCodec");
    expect(list.items.find((item: { fileId: string }) => item.fileId === "named").videoCodec).toBe("hevc");
    for (const codec of ["hevc", "h264"]) {
      expect((await get(`/library?explorer=1&filter_kind=movie&filter_videoCodec=${codec}`)).items.map((item: { itemKey: string }) => item.itemKey)).toContain(movieId);
      expect(await get(`/library?explorer=1&group=series&filter_videoCodec=${codec}`)).toMatchObject({ total: 1, facets: { videoCodec: ["av1", "h264", "hevc", "vp8", "vp9"] }, items: [{ videoCodecs: ["h264", "hevc"] }] });
    }
    expect((await get("/library?explorer=1&group=series")).items[0]).not.toHaveProperty("videoCodec");
    // The code is not a word of a title.
    expect((await get("/library?explorer=1&search=hevc")).total).toBe(0);
  });

  it("lists and filters the formats of managed titles", async () => {
    const list = await get("/acquisition/managed?explorer=1");
    expect(codecs(list.items, "id")).toEqual({ [movieId]: ["h264", "hevc"], [otherId]: ["av1"], [seriesId]: ["h264", "hevc"] });
    expect(list.facets.videoCodec).toEqual(["av1", "h264", "hevc"]);
    expect((await get("/acquisition/managed?explorer=1&filter_videoCodec=hevc")).total).toBe(2);
    expect(await get("/acquisition/managed?explorer=1&filter_videoCodec=av1")).toMatchObject({ total: 1, items: [{ id: otherId }] });
    expect(await get(`/acquisition/managed/movie/${otherId}/files?filter_videoCodec=av1`)).toMatchObject({ total: 1, facets: { videoCodec: ["av1"] }, items: [{ fileId: "other", videoCodec: "av1" }] });
    expect((await get(`/acquisition/managed/movie/${otherId}/summary`)).item.videoCodecs).toEqual(["av1"]);
    expect((await get("/acquisition/managed?explorer=1&search=hevc")).total).toBe(0);
  });

  it("names the format of downloads and releases from their names", async () => {
    const queue = await get("/queue?page=1");
    expect(codecs(queue.jobs, "title")).toEqual({ "Queued.2024.1080p.x265": "hevc", "Queued.2024.1080p.BluRay.REMUX.AVC": "h264", "Queued.2024.1080p": undefined });
    expect(queue.facets.videoCodec).toEqual(["h264", "hevc"]);
    expect(await get("/queue?page=1&filter_videoCodec=hevc")).toMatchObject({ total: 1, jobs: [{ title: "Queued.2024.1080p.x265" }] });
    expect(codecs((await get(`/acquisition/managed/movie/${movieId}/releases`)).releases, "title"))
      .toEqual({ "Two Copies 2024 2160p HEVC": "hevc", "Two Copies 2024 2160p BluRay REMUX x264": "h264", "Two Copies 2024 2160p WEB": undefined });
  });

  it("names the format of each playback version", async () => {
    expect(codecs((await get("/library/copy-a/versions")).versions)).toEqual({ "copy-a": "hevc", "copy-b": "h264" });
  });

  it("shows a viewer only the formats of the granted libraries", async () => {
    const admin = headers, id = await kernel.auth.createUser("viewer", "password-codec-2", "viewer");
    const granted = await fetch(`${url}/api/v1/users/${id}/libraries`, { method: "PUT", headers: { ...admin, "content-type": "application/json" }, body: JSON.stringify({ libraryIds: [films] }) });
    expect(granted.status).toBe(200);
    // One of the two copies moves to a library that this viewer may not see.
    const hide = (libraryId: string) => invoke(SERVING, "register-entry", { fileId: "copy-b", itemKey: movieId, versionId: "default", title: "Two Copies", kind: "movie", libraryId,
      container: "mkv", videoCodec: "unknown", audioCodec: "unknown", audioTracks: [], sizeBytes: 0, subtitles: [], quality: "1080p" });
    await hide(shows);
    try {
      const session = await kernel.auth.createSession(id);
      headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
      const list = await get("/library?explorer=1");
      expect(codecs(list.items)).toEqual({ "copy-a": "hevc", other: "av1", named: "hevc" });
      expect(list.facets.videoCodec).toEqual(["av1", "hevc"]);
      expect(list.facets.bluRayRemux).toEqual([]);
      expect(codecs((await get("/library/copy-a/versions")).versions)).toEqual({ "copy-a": "hevc" });
    } finally { headers = admin; await hide(films); }
  });

  it("makes a new revision of the lists after a new measurement", async () => {
    let probes = 0;
    const revision = createListRevision(kernel.db, kernel.container, () => probes);
    kernel.container.register({ pluginId: "fixture-metadata", capability: "dev.tantalar.capability.metadata-provider", invoke: async () => ({ revision: "1" }) });
    const first = await revision();
    expect(first).not.toBeNull();
    expect(await revision()).toBe(first);
    probes++;
    expect(await revision()).not.toBe(first);
  });

  it("marks files, titles, downloads and releases of a Blu-ray remux, and leaves the field out of the others", async () => {
    const remuxes = (rows: Array<Record<string, any>>, key = "fileId") => rows.filter(row => "bluRayRemux" in row).map(row => { expect(row.bluRayRemux).toBe(true); return row[key]; }).sort();
    const files = ["copy-b", "episode-2"];
    for (const path of ["/library", "/catalog", "/catalog/page"]) expect(remuxes((await get(path)).items), path).toEqual(files);
    expect((await get("/catalog/items/copy-b")).item.bluRayRemux).toBe(true);
    expect((await get("/catalog/items/copy-a")).item).not.toHaveProperty("bluRayRemux");
    expect(remuxes((await get("/library?seriesOf=episode-1")).items)).toEqual(["episode-2"]);
    expect(remuxes((await get(`/acquisition/managed/movie/${movieId}`)).files)).toEqual(["copy-b"]);
    expect(remuxes((await get("/library/copy-a/versions")).versions)).toEqual(["copy-b"]);
    expect(remuxes((await get(`/acquisition/managed/movie/${movieId}/releases`)).releases, "title")).toEqual(["Two Copies 2024 2160p BluRay REMUX x264"]);

    // A card for more files has the field when one of them has it.
    const list = await get("/library?explorer=1");
    expect(list.facets.bluRayRemux).toEqual(["true"]);
    expect(remuxes(list.items.filter((item: { kind: string }) => item.kind === "movie"), "itemKey")).toEqual([movieId]);
    expect(remuxes((await get("/library?explorer=1&filter_kind=movie&filter_bluRayRemux=true")).items, "itemKey")).toEqual([movieId]);
    expect(await get("/library?explorer=1&group=series&filter_bluRayRemux=true")).toMatchObject({ total: 1, facets: { bluRayRemux: ["true"] }, items: [{ bluRayRemux: true }] });
    expect(remuxes((await get("/library?view=discover")).items.filter((item: { kind: string }) => item.kind === "series"), "title")).toHaveLength(1);
    const managed = await get("/acquisition/managed?explorer=1&filter_bluRayRemux=true");
    expect(managed.facets.bluRayRemux).toEqual(["true"]);
    expect(managed.items.map((item: { id: string }) => item.id).sort()).toEqual([movieId, seriesId].sort());
    const queue = await get("/queue?page=1&filter_bluRayRemux=true");
    expect(queue).toMatchObject({ total: 1, facets: { bluRayRemux: ["true"] }, jobs: [{ title: "Queued.2024.1080p.BluRay.REMUX.AVC", bluRayRemux: true }] });
    // The value is not a word of a title.
    for (const path of ["/library?explorer=1", "/acquisition/managed?explorer=1", "/queue?page=1"]) expect((await get(`${path}&search=true`)).total, path).toBe(0);
  });

  it("filters the Blu-ray remuxes before paging", async () => {
    expect(await get("/catalog/page?bluRayRemux=true&sort=path&dir=asc&pageSize=1&page=2")).toMatchObject({ total: 2, items: [{ fileId: "episode-2" }] });
    expect((await get("/catalog/page?bluRayRemux=true&videoCodec=h264")).total).toBe(1);
  });

  it("groups AV1, VP9 and VP8 files, from a measurement or from the file name", async () => {
    for (const codec of ["av1", "vp8", "vp9"]) {
      expect(await get(`/library?explorer=1&group=series&filter_videoCodec=${codec}`), codec)
        .toMatchObject({ total: 1, facets: { videoCodec: ["av1", "h264", "hevc", "vp8", "vp9"] }, items: [{ videoCodecs: ["av1", "vp8", "vp9"] }] });
    }
  });

  it("follows a renamed file in the kept lists", async () => {
    const named = async () => (await get("/library?explorer=1")).items.find((item: { fileId: string }) => item.fileId === "named").videoCodec;
    expect(await named()).toBe("hevc");
    await kernel.db.updateTable("media_catalog").set({ path: "/media/films/Named x264.mkv" }).where("fileId", "=", "named").execute();
    expect(await named()).toBe("h264");
    await kernel.db.updateTable("media_catalog").set({ path: "/media/films/Named x265.mkv" }).where("fileId", "=", "named").execute();
  });
});
