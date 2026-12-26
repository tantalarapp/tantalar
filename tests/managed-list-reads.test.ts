import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibraryRepository, MediaCatalogRepository, PluginDocumentStore } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { MANAGED_ARTWORK_OWNER } from "../apps/server/src/managed-artwork.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";

// The real movies and series plugins run. Only the metadata provider is a fake that counts its calls.
const METADATA = "dev.tantalar.capability.metadata-provider";
const MOVIES = "dev.tantalar.capability.automation.movies";
const SERIES = "dev.tantalar.capability.automation.series";
const TITLES = 30;
const calls: string[] = [];
let batch = true, broken = false;
/** The state that the provider names. Null: it names none, so the server keeps no list. */
let revision: number | null = null;
let rating = 7.5;
let kernel: Kernel, root: string, address: string, headers: Record<string, string>;

const snapshot = (kind: string, externalId: string) => {
  const number = Number(externalId.slice(5));
  // Every tenth title has no saved data.
  return number % 10 === 0 ? null : { kind, externalId, provider: "tmdb", name: `${kind} ${number}`, year: 2000, source: "hosted", locale: "en-US", fetchedAt: "2026-12-25T00:00:00.000Z",
    overview: `About ${number}`, genres: [number % 2 ? "Drama" : "Comedy"], actors: [`Actor ${number}`], directors: [`Director ${number}`],
    cast: [{ name: `Actor ${number}`, profilePath: "/face.jpg" }], rating, voteCount: 10, posterPath: `/p${number}.jpg`, backdropPath: null, releaseDate: "2000-01-01", externalIds: {} };
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-managed-list-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  await kernel.supervisor.unmount("dev.tantalar.plugin.metadata-tmdb-tvdb");
  kernel.container.register({ pluginId: "dev.tantalar.plugin.fixture-metadata", capability: METADATA, invoke: async (operation, payload) => {
    if (operation === "revision") return { revision: revision === null ? null : `state-${revision}` };
    calls.push(operation);
    if (broken) throw new Error("the provider does not answer");
    if (operation === "details-batch" && batch) {
      return { snapshots: Object.fromEntries((payload.items as Array<{ kind: string; externalId: string }>).flatMap(({ kind, externalId }) => {
        const metadata = snapshot(kind, externalId);
        return metadata ? [[`${kind}:${externalId}`, { found: true, metadata }]] : [];
      })) };
    }
    if (operation === "details-batch") throw new Error("unknown operation details-batch");
    if (operation !== "details") return {};
    const metadata = snapshot(String(payload.kind), String(payload.externalId));
    return metadata ? { found: true, metadata, episodes: [] } : { found: false, episodes: [] };
  } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  for (let number = 1; number <= TITLES; number++) {
    // Films and shows of the provider can have the same number.
    await kernel.container.resolve(MOVIES).invoke("add-movie", { title: `Film ${number}`, year: 2000, provider: "tmdb", externalId: `tmdb-${number}`, monitored: true });
    if (number <= 5) await kernel.container.resolve(SERIES).invoke("add-series", { name: `Show ${number}`, provider: "tmdb", externalId: `tmdb-${number}`, seasons: 1, episodesPerSeason: 1 });
  }
  // A local title has no provider.
  await kernel.container.resolve(MOVIES).invoke("add-movie", { title: "Holiday", year: 2019 });
}, 60_000);
afterAll(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
}, 60_000);

const get = async (path: string) => {
  const answer = await fetch(`${address}/api/v1/acquisition/${path}`, { headers });
  expect(answer.status).toBe(200);
  return await answer.json() as any;
};

it("reads the saved data and the tags of every title at once", async () => {
  const { items } = await get("managed");
  expect(items).toHaveLength(TITLES + 6);
  const [film, show] = [items.find((item: any) => item.title === "Film 3"), items.find((item: any) => item.title === "Show 3")];
  for (const [item, tags] of [[film, ["kids"]], [show, ["weekend", "family"]]] as const) {
    expect((await fetch(`${address}/api/v1/acquisition/managed/${item.kind}/${encodeURIComponent(item.id)}/tags`, { method: "PUT", headers, body: JSON.stringify({ tags }) })).status).toBe(200);
  }
  const paths = ["managed", "managed?explorer=1&page=1&pageSize=10&search=actor%203", "managed?explorer=1&page=2&pageSize=10&filter_genres=drama", "managed?explorer=1&page=1&filter_tags=kids"];
  const answers = [];
  for (const path of paths) {
    calls.length = 0;
    answers.push(await get(path));
    expect(calls, path).toEqual(["details-batch", "details-batch"]);
  }
  expect(answers[0].items.find((item: any) => item.id === film.id)).toMatchObject({ kind: "movie", tags: ["kids"], metadataSnapshot: { name: "movie 3", genres: ["Drama"] } });
  expect(answers[0].items.find((item: any) => item.id === show.id)).toMatchObject({ kind: "series", metadataSnapshot: { name: "series 3" } });
  expect(answers[0].items.find((item: any) => item.title === "Film 10")).not.toHaveProperty("metadataSnapshot");
  expect(answers[0].items.find((item: any) => item.title === "Holiday")).not.toHaveProperty("metadataSnapshot");
  expect(answers[1].items.map((item: any) => item.title)).toContain("Film 3");
  expect(answers[3].items.map((item: any) => item.id)).toEqual([film.id]);
  // Headshot addresses stay on the server.
  expect(JSON.stringify(answers)).not.toContain("face.jpg");
  // A provider without the batch call answers for one title at a time, as every provider did before.
  batch = false;
  try { for (const [index, path] of paths.entries()) expect(await get(path)).toEqual(answers[index]); } finally { batch = true; }
});

it("shows the same version names and badges for all wanted films together", async () => {
  const profiles = new VersionProfiles(kernel.db);
  const saved = await profiles.save({ name: "Travel copy", qualityProfile: defaultQualityConfiguration().profiles[1]! });
  const libraryId = (await new LibraryRepository(kernel.db).create({ name: "Films", rootPath: root, kind: "movie" })).id;
  // One film has a file of another version, one has a download of it, and one had such a download before.
  await new MediaCatalogRepository(kernel.db).put({ libraryId, itemKey: "movie-file", versionId: saved.id, path: join(root, "b.mkv"), quality: "720p", method: "existing", sourceHash: "b" });
  for (const [itemKey, removed] of [["movie-download", 0], ["movie-past", 1]] as const) {
    await kernel.db.insertInto("download_jobs").values({ jobId: `job-${itemKey}`, itemKey, versionId: saved.id, title: itemKey, source: "usenet",
      providerPluginId: "fixture", providerJobId: `provider-${itemKey}`, state: "queued", progressPercent: 0, sizeBytes: 1, receivedBytes: 0, etaAt: null,
      warnings: "[]", retryCount: 0, sourceRef: `sha256:${"a".repeat(64)}`, failureReason: null, removed, priority: 0, importHandoffPath: null,
      correlationId: null, createdAt: "2026-12-25", updatedAt: "2026-12-25" }).execute();
  }
  const wanted = [["movie-plain", "default"], ["movie-file", "default"], ["movie-download", "default"], ["movie-past", "default"],
    ["movie-two", "default"], ["movie-two", saved.id], ["movie-gone", "removed-profile"]].map(([itemKey, versionId]) => ({ itemKey: itemKey!, versionId: versionId! }));
  const all = await profiles.presentations(wanted);
  for (const row of wanted) {
    const wantedIds = wanted.filter(other => other.itemKey === row.itemKey).map(other => other.versionId);
    expect(all(row.itemKey, row.versionId), row.itemKey).toEqual(await profiles.presentation(row.itemKey, row.versionId, wantedIds));
  }
  expect(wanted.map(row => all(row.itemKey, row.versionId).showVersionBadge)).toEqual([false, true, true, false, true, true, true]);
  expect(all("movie-two", saved.id).versionName).toBe("Travel copy");
  const { items } = await get("wanted");
  expect(items.filter((item: any) => item.kind === "movie")).toHaveLength(TITLES + 1);
  expect(items[0]).toMatchObject({ kind: "movie", versionName: "Default", showVersionBadge: false });
});

it("answers from the kept list until an input changes, and then as a new computation", async () => {
  const movies = kernel.container.resolve(MOVIES), series = kernel.container.resolve(SERIES);
  const { items } = await get("managed");
  const film = items.find((item: any) => item.title === "Film 7"), show = items.find((item: any) => item.title === "Show 2");
  const catalog = new MediaCatalogRepository(kernel.db);
  const libraryId = (await new LibraryRepository(kernel.db).create({ name: "Kept", rootPath: join(root, "kept"), kind: "mixed" })).id;
  const put = async (itemKey: string) => (await catalog.put({ libraryId, itemKey, path: join(root, "kept", "one.mkv"), quality: "720p", method: "existing", sourceHash: "one" })).record.fileId;
  const send = async (path: string, method: string, body?: unknown) => {
    const answer = await fetch(`${address}/api/v1/acquisition/managed/${path}`, { method, headers, body: JSON.stringify(body ?? {}) });
    expect(answer.ok, `${method} ${path}`).toBe(true);
  };
  let fileId = "";
  const changes: Record<string, () => Promise<unknown>> = {
    "a new film": () => movies.invoke("add-movie", { title: "Late Film", year: 2021, provider: "tmdb", externalId: "tmdb-77" }),
    "a changed film": () => movies.invoke("update-movie", { movieId: film.id, title: "Renamed Film" }),
    "a film that has its copy": () => movies.invoke("mark-acquired", { movieId: film.id, versionId: "default", guid: "file:x" }),
    "a removed film": () => movies.invoke("delete-movie", { movieId: items.find((item: any) => item.title === "Film 8").id }),
    "a changed show": () => series.invoke("set-monitoring", { seriesId: show.id, monitored: false }),
    "new tags": () => send(`movie/${encodeURIComponent(film.id)}/tags`, "PUT", { tags: ["late"] }),
    "an uploaded poster": () => new PluginDocumentStore(kernel.db).put(MANAGED_ARTWORK_OWNER, `movie:${film.id}:poster`, { data: "x" }),
    "a new file": async () => { fileId = await put("existing:unknown"); },
    "a matched file": () => kernel.db.updateTable("media_catalog").set({ itemKey: film.id }).where("fileId", "=", fileId).execute(),
    "another quality": () => kernel.db.updateTable("media_catalog").set({ quality: "2160p" }).where("fileId", "=", fileId).execute(),
    "a removed file": () => kernel.db.deleteFrom("media_catalog").where("fileId", "=", fileId).execute(),
    "new saved data": async () => { rating = 8.1; revision!++; },
  };
  const paths = ["managed", "managed?view=identities", "managed?explorer=1&page=1&pageSize=20&search=film", "managed?explorer=1&page=2&pageSize=10&sort=title&desc=true"];
  const answers = () => Promise.all(paths.map(get));
  revision = 1;
  try {
    let before = await answers();
    for (const [name, change] of Object.entries(changes)) {
      calls.length = 0;
      expect(await answers(), name).toEqual(before);
      expect(calls, `${name}: the kept list needs no new read`).toEqual([]);
      await change();
      const kept = await answers(), saved = revision;
      revision = null;
      const computed = await answers();
      revision = saved;
      expect(kept, name).toEqual(computed);
      expect(kept, `${name} is visible`).not.toEqual(before);
      before = kept;
    }
    // A list with a failed read is not kept.
    broken = true;
    revision!++;
    const partial = await get("managed?explorer=1&page=1");
    broken = false;
    expect(partial.items.some((item: any) => item.metadataSnapshot)).toBe(false);
    expect(partial.facets.genres).toEqual([]);
    const complete = await get("managed?explorer=1&page=1");
    expect(complete.items.some((item: any) => item.metadataSnapshot)).toBe(true);
    expect(complete.facets.genres).toEqual(["Comedy", "Drama"]);
  } finally { revision = null; broken = false; }
});
