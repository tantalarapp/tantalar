import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DownloadJobStore, MediaCatalogRepository, type MediaCatalogRecord } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { DuplicateRecycle } from "../apps/server/src/duplicate-recycle.js";
import { LibraryService } from "../apps/server/src/library.js";

let root: string, media: string, kernel: Kernel, address: string, libraryId: string;
let headers: Record<string, string>;
let catalog: MediaCatalogRepository;
let counter = 0;

const post = (url: string, body: object, extra: Record<string, string> = headers) => fetch(`${address}/api/v1/${url}`, {
  method: "POST", headers: { ...extra, "content-type": "application/json" }, body: JSON.stringify(body),
});
const movies = () => kernel.container.resolve("dev.tantalar.capability.automation.movies");
async function movie(title: string) {
  const { movieId } = await movies().invoke("add-movie", { title, year: 2026, provider: "tmdb", externalId: `tmdb-${++counter}`, monitored: true, destinationLibraryId: libraryId }) as { movieId: string };
  return movieId;
}
async function file(name: string, itemKey: string, options: { method?: "copy" | "existing"; sourceHash?: string; path?: string; versionId?: string } = {}) {
  const path = options.path ?? join(media, name);
  if (!options.path) await writeFile(path, `bytes of ${name}`);
  return (await catalog.put({ libraryId, itemKey, path, versionId: options.versionId ?? "default", method: options.method ?? "existing", quality: "2160p", sourceHash: options.sourceHash ?? `hash-${name}` })).record;
}
const acquire = (movieId: string, installed: MediaCatalogRecord) => movies().invoke("mark-acquired", { movieId, guid: `file:${installed.fileId}` });
async function preview(fileId: string, keepFileId?: string) {
  const response = await post("catalog/duplicates/preview", { fileId, ...(keepFileId ? { keepFileId } : {}) });
  return { status: response.status, body: await response.json() };
}
async function refused(fileId: string, pattern: RegExp, keepFileId?: string) {
  const result = await preview(fileId, keepFileId);
  expect(result.status).toBe(409);
  expect(result.body.error).toMatch(pattern);
}
async function binEntries() {
  return readdir(join(media, ".tantalar-recycle")).catch(() => [] as string[]);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-duplicate-bin-"));
  media = join(root, "movies");
  await mkdir(media);
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
  kernel.scheduler.stop();
  await kernel.scheduler.drain();
  ({ library: { id: libraryId } } = await (await post("libraries", { name: "Movies", rootPath: media, kind: "movie" })).json());
  catalog = new MediaCatalogRepository(kernel.db);
}, 60_000);
afterAll(async () => {
  await kernel?.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("duplicate recycle", () => {
  it("recycles an unmatched extra named like the installed movie, with its bytes and metadata", async () => {
    const movieId = await movie("The Odyssey");
    const installed = await file("The Odyssey (2026) 2160p.mkv", movieId);
    const extra = await file("The Odyssey (2026) Bluray-2160p Proper.mkv", "existing:odyssey-extra");
    await acquire(movieId, installed);
    const old = new Date("2025-01-02T03:04:05Z");
    await utimes(extra.path, old, old);
    const before = await lstat(extra.path, { bigint: true });

    const { status, body } = await preview(extra.fileId);
    expect(status).toBe(200);
    expect(body).toEqual({
      remove: { fileId: extra.fileId, path: "The Odyssey (2026) Bluray-2160p Proper.mkv", quality: "2160p", sizeBytes: Number(before.size) },
      keep: { fileId: installed.fileId, path: "The Odyssey (2026) 2160p.mkv", quality: "2160p", sizeBytes: expect.any(Number) },
      reason: "name", token: expect.stringMatching(/^[a-f0-9-]{36}$/), recycleBinDays: 7, canSwap: false, transfer: false,
    });
    // Recycle needs CSRF and the confirmed pair.
    expect((await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: installed.fileId, token: body.token }, { cookie: headers.cookie! })).status).toBe(403);
    expect((await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: extra.fileId, token: body.token })).status).toBe(409);

    const done = await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: installed.fileId, token: body.token });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ recycled: true, warnings: [] });
    await expect(lstat(extra.path)).rejects.toMatchObject({ code: "ENOENT" });
    const [entry] = await binEntries();
    const moved = await lstat(join(media, ".tantalar-recycle", entry!, "file"), { bigint: true });
    expect([moved.ino, moved.size, moved.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    expect(await readFile(join(media, ".tantalar-recycle", entry!, "file"), "utf8")).toBe("bytes of The Odyssey (2026) Bluray-2160p Proper.mkv");
    expect(JSON.parse(await readFile(join(media, ".tantalar-recycle", entry!, "entry.json"), "utf8"))).toMatchObject({ originalPath: "The Odyssey (2026) Bluray-2160p Proper.mkv" });
    expect(await catalog.get(extra.fileId)).toBeFalsy();
    expect(await readFile(installed.path, "utf8")).toBe("bytes of The Odyssey (2026) 2160p.mkv");
    expect(await movies().invoke("get-movie", { movieId })).toMatchObject({ acquiredGuid: `file:${installed.fileId}` });
    const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "catalog.duplicate.recycled").where("targetId", "=", extra.fileId).executeTakeFirst();
    expect(JSON.parse(audit!.detail)).toMatchObject({ keepFileId: installed.fileId, reason: "name", libraryId, recycleEntryId: entry });
    // The recycle-bin preview lists the file for cleanup.
    const bin = await (await post("jobs/file-preview", { libraryId, kind: "recycle" })).json();
    expect(bin.entries).toEqual([expect.objectContaining({ id: entry, name: "The Odyssey (2026) Bluray-2160p Proper.mkv" })]);
    // A token approves one attempt.
    expect((await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: installed.fileId, token: body.token })).status).toBe(409);
  });

  it("recycles an additional matched copy and keeps the primary file", async () => {
    const movieId = await movie("Copy Keeper");
    const installed = await file("Copy Keeper (2026) 2160p x264.mkv", movieId);
    const copy = await file("Copy Keeper (2026) BluRay Remux HEVC.mkv", movieId);
    await acquire(movieId, installed);
    await refused(installed.fileId, /primary file/, copy.fileId);
    await refused(installed.fileId, /primary file|No related copy/);
    // Both rows have Compare. Even from the primary row the proposal must preserve the primary.
    const fromPrimary = await (await post("catalog/duplicates/preview", { fileId: installed.fileId, compare: true })).json();
    expect(fromPrimary).toMatchObject({ canSwap: false, remove: { fileId: copy.fileId }, keep: { fileId: installed.fileId } });
    expect((await post("catalog/duplicates/recycle", {
      fileId: installed.fileId, keepFileId: copy.fileId, token: fromPrimary.token,
    })).status).toBe(409);
    const { status, body } = await preview(copy.fileId);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      reason: "item", canSwap: false,
      keep: { fileId: installed.fileId, videoCodec: "h264" },
      remove: { fileId: copy.fileId, videoCodec: "hevc", bluRayRemux: true },
    });
    expect(body.keep).not.toHaveProperty("bluRayRemux");
    const done = await post("catalog/duplicates/recycle", { fileId: copy.fileId, keepFileId: installed.fileId, token: body.token });
    expect(done.status).toBe(200);
    expect(await catalog.get(installed.fileId)).toBeTruthy();
    expect(await catalog.get(copy.fileId)).toBeFalsy();
  });

  it("offers a choice of which unmatched copy to keep", async () => {
    const first = await file("Two Versions (2026) 1080p.mkv", "existing:one");
    const second = await file("Two Versions (2026) 2160p.mkv", "existing:two");
    expect((await preview(first.fileId)).body).toMatchObject({ canSwap: true, keep: { fileId: second.fileId } });
    expect((await preview(second.fileId, first.fileId)).body).toMatchObject({ canSwap: true, keep: { fileId: first.fileId } });
  });

  it("recycles an unmatched episode with the exact episode marker of a matched episode", async () => {
    const season = join(media, "Harbor Lights", "Season 01");
    await mkdir(season, { recursive: true });
    await writeFile(join(season, "Harbor Lights S01E02.mkv"), "episode");
    await writeFile(join(season, "Harbor.Lights.S01E02.PROPER.mkv"), "episode proper");
    await writeFile(join(season, "Harbor Lights S01E03.mkv"), "next episode");
    const matched = await file("", "series-harbor:S01E02", { path: join(season, "Harbor Lights S01E02.mkv") });
    const extra = await file("", "existing:harbor-proper", { path: join(season, "Harbor.Lights.S01E02.PROPER.mkv") });
    const next = await file("", "existing:harbor-next", { path: join(season, "Harbor Lights S01E03.mkv") });
    await refused(next.fileId, /no suspected duplicate/, matched.fileId);
    await refused(matched.fileId, /matched file/);
    const { status, body } = await preview(extra.fileId);
    expect(status).toBe(200);
    expect(body).toMatchObject({ reason: "name", keep: { fileId: matched.fileId } });
    expect((await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: matched.fileId, token: body.token })).status).toBe(200);
    expect(await catalog.get(matched.fileId)).toBeTruthy();
    expect(await readFile(join(season, "Harbor Lights S01E03.mkv"), "utf8")).toBe("next episode");
  });

  it("keeps a matched file when its only peer is unmatched", async () => {
    const movieId = await movie("Lone Match");
    const matched = await file("Lone Match (2026) 2160p.mkv", movieId);
    const extra = await file("Lone Match (2026) Proper.mkv", "existing:lone-extra");
    await acquire(movieId, matched);
    await refused(matched.fileId, /primary file|matched file/);
    await refused(matched.fileId, /primary file|matched file/, extra.fileId);
    expect(await readFile(matched.path, "utf8")).toContain("Lone Match");
  });

  it("fails closed without an established primary file", async () => {
    const movieId = await movie("No Primary");
    const a = await file("No Primary (2026) 2160p.mkv", movieId);
    const b = await file("No Primary (2026) Remux.mkv", movieId);
    await refused(b.fileId, /could not be confirmed/, a.fileId);
    await refused(b.fileId, /could not be confirmed/);
  });

  it("never removes the last file of a title through a content match of another title", async () => {
    const first = await movie("Content One"), second = await movie("Content Two");
    const a = await file("Content One (2026).mkv", first, { method: "copy", sourceHash: "same-content" });
    const b = await file("Content Two (2026).mkv", second, { method: "copy", sourceHash: "same-content" });
    await acquire(first, a);
    await acquire(second, b);
    await refused(b.fileId, /last file/, a.fileId);
    await refused(b.fileId, /last file|primary/);
  });

  it("refuses files that are not related copies", async () => {
    const movieId = await movie("Unrelated");
    const installed = await file("Unrelated (2026).mkv", movieId);
    await acquire(movieId, installed);
    const other = await file("Something Else (2019).mkv", "existing:something-else");
    await refused(other.fileId, /no suspected duplicate/);
    await refused(other.fileId, /no suspected duplicate/, installed.fileId);
  });

  it("refuses a stale file and a swapped peer before anything moves", async () => {
    const movieId = await movie("Stale Pair");
    const installed = await file("Stale Pair (2026) 2160p.mkv", movieId);
    const extra = await file("Stale Pair (2026) Proper.mkv", "existing:stale-extra");
    await acquire(movieId, installed);
    const first = await preview(extra.fileId);
    expect(first.status).toBe(200);
    await writeFile(extra.path, "changed bytes after review");
    const stale = await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: installed.fileId, token: first.body.token });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/changed since the preview/);
    expect(await readFile(extra.path, "utf8")).toBe("changed bytes after review");

    const second = await preview(extra.fileId);
    // Another file takes the kept file's name: a new inode.
    await writeFile(`${installed.path}.new`, "replacement");
    await rename(`${installed.path}.new`, installed.path);
    const swapped = await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: installed.fileId, token: second.body.token });
    expect(swapped.status).toBe(409);
    expect(await readFile(extra.path, "utf8")).toBe("changed bytes after review");
    expect(await catalog.get(extra.fileId)).toBeTruthy();
  });

  it("refuses a symlink and two names of one file", async () => {
    const movieId = await movie("Alias Case");
    const installed = await file("Alias Case (2026) 2160p.mkv", movieId);
    await acquire(movieId, installed);
    await symlink(installed.path, join(media, "Alias Case (2026) Link.mkv"));
    const linked = await file("Alias Case (2026) Link.mkv", "existing:alias-link", { path: join(media, "Alias Case (2026) Link.mkv") });
    await refused(linked.fileId, /symlink/);
    await link(installed.path, join(media, "Alias Case (2026) Hard.mkv"));
    const hard = await file("Alias Case (2026) Hard.mkv", "existing:alias-hard", { path: join(media, "Alias Case (2026) Hard.mkv") });
    await refused(hard.fileId, /same file/, installed.fileId);
    expect(await readFile(installed.path, "utf8")).toContain("Alias Case");
  });

  it("refuses during active playback and while the library lock is held", async () => {
    const movieId = await movie("Busy Pair");
    const installed = await file("Busy Pair (2026) 2160p.mkv", movieId);
    const extra = await file("Busy Pair (2026) Proper.mkv", "existing:busy-extra");
    await acquire(movieId, installed);
    const resolve = kernel.container.resolve.bind(kernel.container);
    const has = kernel.container.hasProviders.bind(kernel.container);
    const playing = vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => capability === "dev.tantalar.capability.serving"
      ? { pluginId: "fixture", invoke: async () => ({ sessions: [{ fileId: extra.fileId }] }) } : resolve(capability)) as never);
    const hasServing = vi.spyOn(kernel.container, "hasProviders").mockImplementation((capability: string) => capability === "dev.tantalar.capability.serving" || has(capability));
    try { await refused(extra.fileId, /active playback/); }
    finally { playing.mockRestore(); hasServing.mockRestore(); }

    const library = { get: async () => ({ id: libraryId, rootPath: media, enabled: true }), list: async () => [{ id: libraryId, rootPath: media, enabled: true }],
      exclusive: async () => { throw Object.assign(new Error("Library file work is already running. Retry after it finishes."), { statusCode: 409 }); },
      forgetCatalogEntry: async () => undefined };
    const service = new DuplicateRecycle(kernel.db, library as never, kernel.container);
    const { token } = await service.preview(extra.fileId);
    await expect(service.recycle(extra.fileId, installed.fileId, token)).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(extra.path, "utf8")).toContain("Busy Pair");
    expect(await catalog.get(extra.fileId)).toBeTruthy();
  });

  it("protects a path in overlapping libraries even when the second scan follows preview", async () => {
    const dir = join(media, "nested");
    await mkdir(dir);
    const keep = await file("Overlap (2026) 2160p.mkv", "existing:overlap-keep", { path: join(dir, "Overlap (2026) 2160p.mkv") });
    const extra = await file("Overlap (2026) Proper.mkv", "existing:overlap-extra", { path: join(dir, "Overlap (2026) Proper.mkv") });
    await writeFile(keep.path, "keep");
    await writeFile(extra.path, "primary");
    const plan = await preview(extra.fileId, keep.fileId);
    expect(plan.status).toBe(200);
    const { library } = await (await post("libraries", { name: "Nested", rootPath: dir, kind: "movie" })).json();
    const other = (await catalog.put({ libraryId: library.id, itemKey: "movie-overlap", path: extra.path,
      method: "existing", quality: "2160p", sourceHash: "other-hash" })).record;
    const result = await post("catalog/duplicates/recycle", { fileId: extra.fileId, keepFileId: keep.fileId, token: plan.body.token });
    expect(result.status).toBe(409);
    await refused(extra.fileId, /another catalog entry/i, keep.fileId);
    expect(await readFile(extra.path, "utf8")).toBe("primary");
    expect(await catalog.get(other.fileId)).toBeTruthy();
    expect(await catalog.get(extra.fileId)).toBeTruthy();
  });

  it("expires unused reviews and preserves other owners' documents", async () => {
    const first = await file("Old Review (2026) 1080p.mkv", "existing:old-one");
    const second = await file("Old Review (2026) 2160p.mkv", "existing:old-two");
    const plan = await preview(first.fileId, second.fileId);
    const old = "2001-01-01T00:00:00.000Z";
    const db = kernel.db;
    await db.updateTable("plugin_documents").set({ updatedAt: old }).where("docKey", "=", plan.body.token).execute();
    await db.insertInto("plugin_documents").values({ pluginId: "fixture", docKey: plan.body.token, doc: "{}", updatedAt: old }).execute();
    expect((await preview(first.fileId)).status).toBe(200);
    const remaining = await db.selectFrom("plugin_documents").select("pluginId").where("docKey", "=", plan.body.token).execute();
    expect(remaining).toEqual([{ pluginId: "fixture" }]);
    expect((await post("catalog/duplicates/recycle", { fileId: first.fileId, keepFileId: second.fileId, token: plan.body.token })).status).toBe(409);
  });

  it("protects the handoff of a download and refuses an importer that reports busy", async () => {
    const first = await file("Busy Import (2026) 1080p.mkv", "existing:busy-one");
    const second = await file("Busy Import (2026) 2160p.mkv", "existing:busy-two");
    const jobs = new DownloadJobStore(kernel.db);
    const { record } = await jobs.create({ itemKey: "movie-busy", title: "Busy Import", source: "usenet",
      providerPluginId: "fixture", providerJobId: "busy", sourceRef: `sha256:${"f".repeat(64)}` });
    await jobs.updateProgress(record.jobId, { state: "completed", progressPercent: 100, sizeBytes: 1, receivedBytes: 1 });
    await jobs.recordImportHandoff(record.jobId, first.path);
    await refused(first.fileId, /download still uses/, second.fileId);
    await jobs.remove(record.jobId);
    const plan = await preview(first.fileId, second.fileId);
    const resolve = kernel.container.resolve.bind(kernel.container);
    const busy = vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => capability === "dev.tantalar.capability.importer"
      ? { pluginId: "dev.tantalar.plugin.library", invoke: async () => ({ busy: true }) } : resolve(capability)) as never);
    try {
      const result = await post("catalog/duplicates/recycle", { fileId: first.fileId, keepFileId: second.fileId, token: plan.body.token });
      expect(result.status).toBe(409);
      expect((await result.json()).error).toMatch(/import is running/);
    } finally { busy.mockRestore(); }
    expect(await readFile(first.path, "utf8")).toContain("Busy Import");
  });

  it("reports a changed catalog match after a successful move", async () => {
    const first = await file("Race (2026) 1080p.mkv", "existing:race-one");
    const second = await file("Race (2026) 2160p.mkv", "existing:race-two");
    const plan = await preview(first.fileId, second.fileId);
    const resolve = kernel.container.resolve.bind(kernel.container);
    const importer = resolve("dev.tantalar.capability.importer");
    const changed = vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => capability === "dev.tantalar.capability.importer"
      ? { pluginId: importer.pluginId, invoke: async (method: string, input: unknown) => {
        const result = await importer.invoke(method, input);
        if (method === "recycle-file") await kernel.db.updateTable("media_catalog").set({ itemKey: "movie-race" }).where("fileId", "=", first.fileId).execute();
        return result;
      } } : resolve(capability)) as never);
    try {
      const result = await post("catalog/duplicates/recycle", { fileId: first.fileId, keepFileId: second.fileId, token: plan.body.token });
      expect(await result.json()).toMatchObject({ recycled: true, warnings: [expect.stringMatching(/matched again/)] });
    } finally { changed.mockRestore(); }
    expect(await catalog.get(first.fileId)).toBeFalsy();
    expect(await readFile(second.path, "utf8")).toContain("Race");
  });
});

describe("choosing the copy to keep", () => {
  const choose = async (fileId: string, keepFileId: string) => {
    const response = await post("catalog/duplicates/preview", { fileId, keepFileId, transfer: true });
    return { status: response.status, body: await response.json() };
  };
  const confirm = (plan: { remove: { fileId: string }; keep: { fileId: string }; token: string }, transfer = true) =>
    post("catalog/duplicates/recycle", { fileId: plan.remove.fileId, keepFileId: plan.keep.fileId, token: plan.token, ...(transfer ? { transfer } : {}) });
  const primaryOf = async (movieId: string) => (await movies().invoke("get-movie", { movieId }) as { acquiredGuid: string | null }).acquiredGuid;
  const intact = async (...rows: MediaCatalogRecord[]) => {
    for (const row of rows) {
      expect(await readFile(row.path, "utf8")).toContain("bytes of");
      expect(await catalog.get(row.fileId)).toMatchObject({ itemKey: row.itemKey, versionId: row.versionId });
    }
  };

  it("keeps the unmatched copy, moves the title and primary file to it, and recycles the old primary", async () => {
    const movieId = await movie("This Is the End");
    const primary = await file("This Is the End (2026) WEBRip-2160p-TranscodeCacheFile-AbCd1234_.mkv", movieId);
    const plain = await file("This Is the End (2026) WEBRip-2160p.mkv", "existing:end-plain");
    await acquire(movieId, primary);
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default", "remux"] });
    await movies().invoke("mark-acquired", { movieId, versionId: "remux", guid: "file:other-version" });
    // The proposal from either row keeps the primary file and offers the other file.
    const proposal = await (await post("catalog/duplicates/preview", { fileId: plain.fileId, compare: true, transfer: true })).json();
    expect(proposal).toMatchObject({ remove: { fileId: plain.fileId }, keep: { fileId: primary.fileId }, canSwap: true, transfer: false });
    // An older client never asks for a transfer and keeps the earlier refusal.
    await refused(primary.fileId, /primary file|matched file/, plain.fileId);

    const plan = await choose(primary.fileId, plain.fileId);
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ remove: { fileId: primary.fileId }, keep: { fileId: plain.fileId }, canSwap: true, transfer: true });
    // The preview writes nothing.
    await intact(primary, plain);
    expect(await primaryOf(movieId)).toBe(`file:${primary.fileId}`);
    // The reviewed intent must come with the confirmation.
    expect((await confirm(plan.body, false)).status).toBe(409);
    await intact(primary, plain);

    const again = await choose(primary.fileId, plain.fileId);
    const done = await confirm(again.body);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ recycled: true, warnings: [] });
    await expect(lstat(primary.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await catalog.get(primary.fileId)).toBeFalsy();
    expect(await catalog.get(plain.fileId)).toMatchObject({ itemKey: movieId, versionId: "default", path: plain.path });
    expect(await readFile(plain.path, "utf8")).toContain("WEBRip-2160p.mkv");
    const record = await movies().invoke("get-movie", { movieId }) as { acquiredGuid: string; versionAcquisitions: Record<string, { acquiredGuid: string }> };
    expect(record.acquiredGuid).toBe(`file:${plain.fileId}`);
    expect(record.versionAcquisitions.remux).toMatchObject({ acquiredGuid: "file:other-version" });
    const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "catalog.duplicate.recycled").where("targetId", "=", primary.fileId).executeTakeFirst();
    expect(JSON.parse(audit!.detail)).toMatchObject({ keepFileId: plain.fileId, movieId, titleMoved: true, primaryReplaced: true, previousPrimary: `file:${primary.fileId}` });
  });

  it("keeps the other matched copy in both directions and makes it primary", async () => {
    const movieId = await movie("Both Ways");
    const a = await file("Both Ways (2026) 2160p.mkv", movieId);
    const b = await file("Both Ways (2026) Remux.mkv", movieId);
    await acquire(movieId, a);
    // Switching back and forth only previews.
    const forward = await choose(a.fileId, b.fileId);
    const back = await choose(b.fileId, a.fileId);
    expect(forward.body).toMatchObject({ transfer: true, canSwap: true });
    expect(back.body).toMatchObject({ transfer: false, canSwap: true });
    await intact(a, b);
    expect(await primaryOf(movieId)).toBe(`file:${a.fileId}`);
    // The earlier preview of the other direction still works as reviewed.
    expect((await confirm(forward.body)).status).toBe(200);
    expect(await primaryOf(movieId)).toBe(`file:${b.fileId}`);
    expect(await catalog.get(b.fileId)).toMatchObject({ itemKey: movieId });
    expect(await catalog.get(a.fileId)).toBeFalsy();
    // The spent opposite review cannot remove the new primary.
    expect((await confirm(back.body, false)).status).toBe(409);
    expect(await readFile(b.path, "utf8")).toContain("Remux");
  });

  it("assigns the title of an extra copy without changing the primary of either version", async () => {
    const movieId = await movie("Version Choice");
    const version = { versionId: "remux" };
    const primary = await file("Version Choice (2026) Remux.mkv", movieId, version);
    const extra = await file("Version Choice (2026) 2160p.mkv", movieId, version);
    const plain = await file("Version Choice (2026) Proper.mkv", "existing:remux-plain", version);
    await movies().invoke("update-movie", { movieId, wantedVersionProfileIds: ["default", "remux"] });
    await movies().invoke("mark-acquired", { movieId, guid: "file:default-version" });
    await movies().invoke("mark-acquired", { movieId, ...version, guid: `file:${primary.fileId}` });
    const plan = await choose(extra.fileId, plain.fileId);
    expect(plan.body.transfer).toBe(true);
    expect((await confirm(plan.body)).status).toBe(200);
    await intact(primary, { ...plain, itemKey: movieId });
    expect(await catalog.get(extra.fileId)).toBeNull();
    const check = async (id: string) => expect(await movies().invoke("get-movie", { movieId })).toMatchObject({
      acquiredGuid: "file:default-version", versionAcquisitions: { remux: { acquiredGuid: `file:${id}` } },
    });
    await check(primary.fileId);
    expect((await confirm((await choose(primary.fileId, plain.fileId)).body)).status).toBe(200);
    await check(plain.fileId);
  });

  it("keeps the saved position of each viewer when the title moves to an unmatched file", async () => {
    const movieId = await movie("Position Choice");
    const primary = await file("Position Choice (2026) 2160p.mkv", movieId);
    const plain = await file("Position Choice (2026) Proper.mkv", "existing:position-choice");
    await acquire(movieId, primary);
    const serving = kernel.container.resolve("dev.tantalar.capability.serving");
    for (const { fileId, itemKey } of [primary, plain]) {
      await serving.invoke("register-entry", { fileId, itemKey, title: "Position Choice", kind: "movie", libraryId, container: "mkv", videoCodec: "h264", audioCodec: "aac", subtitles: [], sizeBytes: 1 });
    }
    await serving.invoke("set-viewer", { userId: "position-viewer", libraries: [libraryId] });
    await serving.invoke("set-resume", { userId: "position-viewer", fileId: primary.fileId, positionMs: 1_200_000, durationMs: 6_000_000 });
    expect((await confirm((await choose(primary.fileId, plain.fileId)).body)).status).toBe(200);
    const { resumePoint } = await serving.invoke("resume-point", { userId: "position-viewer", fileId: plain.fileId }) as { resumePoint: { positionMs: number } | null };
    expect(resumePoint?.positionMs).toBe(1_200_000);
  });

  it("refuses a stale primary and a changed kept file before anything moves", async () => {
    const movieId = await movie("Stale Choice");
    const primary = await file("Stale Choice (2026) 2160p.mkv", movieId);
    const plain = await file("Stale Choice (2026) Proper.mkv", "existing:stale-choice");
    const third = await file("Stale Choice (2026) Remux.mkv", movieId);
    await acquire(movieId, primary);
    const plan = await choose(primary.fileId, plain.fileId);
    await movies().invoke("mark-acquired", { movieId, guid: `file:${third.fileId}` });
    const stale = await confirm(plan.body);
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/changed since the preview/);
    await intact(primary, plain, third);
    expect(await primaryOf(movieId)).toBe(`file:${third.fileId}`);

    await movies().invoke("mark-acquired", { movieId, guid: `file:${primary.fileId}` });
    const second = await choose(primary.fileId, plain.fileId);
    await kernel.db.updateTable("media_catalog").set({ itemKey: "existing:renamed" }).where("fileId", "=", plain.fileId).execute();
    expect((await confirm(second.body)).status).toBe(409);
    await intact(primary, { ...plain, itemKey: "existing:renamed" });
    expect(await primaryOf(movieId)).toBe(`file:${primary.fileId}`);
  });

  it("keeps both files and the primary when the movies plugin fails, and finishes when only its answer was lost", async () => {
    const movieId = await movie("Plugin Fault");
    const primary = await file("Plugin Fault (2026) 2160p.mkv", movieId);
    const plain = await file("Plugin Fault (2026) Proper.mkv", "existing:plugin-fault");
    await acquire(movieId, primary);
    const resolve = kernel.container.resolve.bind(kernel.container);
    const fault = (lost: boolean) => vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => {
      const provider = resolve(capability);
      return capability === "dev.tantalar.capability.automation.movies" ? { pluginId: provider.pluginId, invoke: async (method: string, input: unknown) => {
        if (method !== "replace-acquired") return provider.invoke(method, input);
        if (lost) await provider.invoke(method, input);
        throw new Error("fixture plugin outage");
      } } : provider;
    }) as never);
    const plan = await choose(primary.fileId, plain.fileId);
    let spy = fault(false);
    try {
      const failed = await confirm(plan.body);
      expect(failed.status).toBe(409);
      expect((await failed.json()).error).toMatch(/Both files were kept.*matched to the movie as another copy/);
    } finally { spy.mockRestore(); }
    // A timed-out call can still save later, so the kept row keeps the title it may need.
    await intact(primary, { ...plain, itemKey: movieId });
    expect(await primaryOf(movieId)).toBe(`file:${primary.fileId}`);
    const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "catalog.duplicate.title-moved").where("targetId", "=", plain.fileId).executeTakeFirst();
    expect(JSON.parse(audit!.detail)).toMatchObject({ movieId, titleMoved: true, primaryReplaced: false });

    // The retry finds a matched copy and changes only the primary file.
    const retry = await choose(primary.fileId, plain.fileId);
    expect(retry.body).toMatchObject({ transfer: true });
    spy = fault(true);
    try { expect((await confirm(retry.body)).status).toBe(200); }
    finally { spy.mockRestore(); }
    expect(await primaryOf(movieId)).toBe(`file:${plain.fileId}`);
    expect(await catalog.get(plain.fileId)).toMatchObject({ itemKey: movieId });
  });

  it.each([true, false])("audits an unknown primary when the replacement and readback lose their responses (assign %s)", async assign => {
    const title = `Unknown Result ${assign}`;
    const movieId = await movie(title);
    const primary = await file(`${title} (2026) 2160p.mkv`, movieId);
    const plain = await file(`${title} (2026) Proper.mkv`, assign ? "existing:unknown-result" : movieId);
    await acquire(movieId, primary);
    const plan = await choose(primary.fileId, plain.fileId);
    const resolve = kernel.container.resolve.bind(kernel.container);
    let replaced = false;
    const spy = vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => {
      const provider = resolve(capability);
      return capability === "dev.tantalar.capability.automation.movies" ? { pluginId: provider.pluginId, invoke: async (method: string, input: unknown) => {
        if (replaced && method === "get-movie") throw new Error("readback unavailable");
        const answer = await provider.invoke(method, input);
        if (method === "replace-acquired") { replaced = true; throw new Error("lost response"); }
        return answer;
      } } : provider;
    }) as never);
    try { expect((await confirm(plan.body)).status).toBe(503); }
    finally { spy.mockRestore(); }
    await intact(primary, { ...plain, itemKey: movieId });
    expect(await primaryOf(movieId)).toBe(`file:${plain.fileId}`);
    const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "catalog.duplicate.title-moved").where("targetId", "=", plain.fileId).executeTakeFirstOrThrow();
    expect(JSON.parse(audit.detail)).toMatchObject({ movieId, titleMoved: assign, primaryReplaced: null });
  });

  it("leaves the title with the kept file when the importer is busy or its answer is lost", async () => {
    const resolve = kernel.container.resolve.bind(kernel.container);
    for (const outcome of ["busy", "error"] as const) {
      const movieId = await movie(`Busy Choice ${outcome}`);
      const primary = await file(`Busy Choice ${outcome} (2026) 2160p.mkv`, movieId);
      const plain = await file(`Busy Choice ${outcome} (2026) Proper.mkv`, `existing:busy-choice-${outcome}`);
      await acquire(movieId, primary);
      const plan = await choose(primary.fileId, plain.fileId);
      const spy = vi.spyOn(kernel.container, "resolve").mockImplementation(((capability: string) => {
        const provider = resolve(capability);
        return capability === "dev.tantalar.capability.importer" ? { pluginId: provider.pluginId, invoke: async (method: string, input: unknown) => {
          if (method !== "recycle-file") return provider.invoke(method, input);
          if (outcome === "busy") return { busy: true };
          throw new Error("request call recycle-file timed out for dev.tantalar.plugin.library");
        } } : provider;
      }) as never);
      const refresh = vi.spyOn(LibraryService.prototype, "refreshCatalogEntry");
      try {
        const result = await confirm(plan.body);
        expect(result.status).toBe(409);
        expect(refresh).toHaveBeenCalledWith(plain.fileId);
        expect((await result.json()).error).toMatch(outcome === "busy" ? /import is running.*is now the movie's file/ : /Could not confirm the move.*is now the movie's file/);
      } finally { spy.mockRestore(); refresh.mockRestore(); }
      // Both files stay. The chosen file holds the title, and the old primary is an ordinary extra copy.
      await intact(primary, { ...plain, itemKey: movieId });
      expect(await primaryOf(movieId)).toBe(`file:${plain.fileId}`);
      const next = await (await post("catalog/duplicates/preview", { fileId: primary.fileId, keepFileId: plain.fileId, transfer: true })).json();
      expect(next).toMatchObject({ transfer: false, remove: { fileId: primary.fileId } });
      expect((await confirm(next, false)).status).toBe(200);
      expect(await catalog.get(primary.fileId)).toBeFalsy();
      const audit = await kernel.db.selectFrom("audit_log").selectAll().where("action", "=", "catalog.duplicate.title-moved").where("targetId", "=", plain.fileId).executeTakeFirst();
      expect(JSON.parse(audit!.detail)).toMatchObject({ removeFileId: primary.fileId, movieId, primaryReplaced: true });
    }
  });

  it("keeps the other safeguards for a choice", async () => {
    // A matched episode never gives its title to an unmatched file.
    const season = join(media, "Choice Show", "Season 01");
    await mkdir(season, { recursive: true });
    await writeFile(join(season, "Choice Show S01E01.mkv"), "bytes of episode");
    await writeFile(join(season, "Choice.Show.S01E01.PROPER.mkv"), "bytes of proper");
    const episode = await file("", "series-choice:S01E01", { path: join(season, "Choice Show S01E01.mkv") });
    const proper = await file("", "existing:choice-proper", { path: join(season, "Choice.Show.S01E01.PROPER.mkv") });
    expect((await choose(episode.fileId, proper.fileId)).body.error).toMatch(/matched file/);
    // An active download of the version blocks the change of its primary file.
    const movieId = await movie("Choice Download");
    const primary = await file("Choice Download (2026) 2160p.mkv", movieId);
    const plain = await file("Choice Download (2026) Proper.mkv", "existing:choice-download");
    await acquire(movieId, primary);
    const jobs = new DownloadJobStore(kernel.db);
    const { record } = await jobs.create({ itemKey: movieId, title: "Choice Download", source: "usenet",
      providerPluginId: "fixture", providerJobId: "choice", sourceRef: `sha256:${"e".repeat(64)}` });
    expect((await choose(primary.fileId, plain.fileId)).body.error).toMatch(/download for this movie version is active/);
    await jobs.remove(record.jobId);
    expect((await choose(primary.fileId, plain.fileId)).status).toBe(200);
    await intact(primary, plain, episode, proper);
  });
});
