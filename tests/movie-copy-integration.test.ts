import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MediaCatalogRepository } from "@tantalar/db";
import { boot } from "../apps/server/src/kernel.js";

it("keeps a second copy, a same-year namesake and the installed movie distinct", async () => {
  const root = await mkdtemp(join(tmpdir(), "tantalar-copy-"));
  const media = join(root, "movies");
  await mkdir(media);
  const kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
  try {
    const address = await kernel.listen("127.0.0.1", 0);
    const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
    const headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    const post = (url: string, body: object) => fetch(address + "/api/v1/" + url, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const { library: { id: libraryId } } = await (await post("libraries", { name: "Movies", rootPath: media, kind: "movie" })).json();
    const catalog = new MediaCatalogRepository(kernel.db);
    const provider = kernel.container.resolve("dev.tantalar.capability.automation.movies");
    const add = (externalId: string, monitored: boolean) => provider.invoke("add-movie", {
      title: "The Odyssey", year: 2026, provider: "tmdb", externalId, monitored, destinationLibraryId: libraryId,
    }) as Promise<{ movieId: string; created: boolean }>;
    const { movieId } = await add("tmdb-1", true);
    const file = async (label: string, itemKey: string) => {
      const path = join(media, `The Odyssey (2026) ${label}.mkv`);
      await writeFile(path, label);
      return (await catalog.put({ libraryId, itemKey, path, method: "existing", quality: "2160p", sourceHash: label })).record;
    };
    const installed = await file("2160p", movieId);
    const extra = await file("Bluray-2160p Proper", "existing:second");
    const guid = "file:" + installed.fileId;
    await provider.invoke("mark-acquired", { movieId, guid });
    const original = () => provider.invoke("get-movie", { movieId });
    const other = await add("tmdb-2", false);
    expect(other.movieId).not.toBe(movieId);
    expect(await add("tmdb-2", false)).toEqual(expect.objectContaining({ movieId: other.movieId, created: false }));
    expect(await original()).toMatchObject({ externalId: "tmdb-1", monitored: true, acquiredGuid: guid });

    const match = "acquisition/managed/movie/" + movieId + "/match";
    const body = { fileId: extra.fileId, versionId: "default" };
    const conflict = await post(match, body);
    expect(conflict.status).toBe(409);
    const { copy, code } = await conflict.json();
    expect(code).toBe("movie_copy_conflict");
    expect(copy).toMatchObject({ installedFileId: installed.fileId, installedPath: installed.path, sourcePath: extra.path });
    expect((await catalog.get(extra.fileId))?.itemKey).toBe(extra.itemKey);
    const page = async (filters = "") => {
      const result = await fetch(address + "/api/v1/catalog/page?duplicate=1" + filters, { headers });
      expect(result.status).toBe(200);
      return result.json();
    };
    const filtered = await page("&match=unmatched&pageSize=1");
    expect(filtered).toMatchObject({ total: 1, items: [{ fileId: extra.fileId, duplicateGroup: expect.any(String) }] });
    const preview = "catalog/duplicates/preview";
    const recycle = "catalog/duplicates/recycle";
    const pair = { fileId: extra.fileId, keepFileId: installed.fileId };
    const before = await post(preview, { fileId: extra.fileId });
    expect(before.status).toBe(200);
    const plan = await before.json();
    expect(plan).toMatchObject({ reason: "name", keep: { fileId: installed.fileId }, remove: { fileId: extra.fileId } });
    expect(await readFile(extra.path, "utf8")).toBe("Bluray-2160p Proper");

    const confirmed = await post(match, { ...body, confirmCopy: copy });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ matched: true, additionalCopy: true });
    expect(await original()).toMatchObject({ externalId: "tmdb-1", monitored: true, acquiredGuid: guid });
    // Movies shows the film one time, also with two copies.
    const cards = await (await fetch(address + "/api/v1/library?filter_kind=movie", { headers })).json();
    expect(cards.items.map((item: { title: string }) => item.title)).toEqual(["The Odyssey"]);
    const issues = await fetch(address + "/api/v1/jobs/file-issues?issue=duplicate&libraryId=" + libraryId, { headers });
    const { items } = await issues.json();
    expect(items.map((item: { fileId: string }) => item.fileId).sort()).toEqual([extra.fileId, installed.fileId].sort());
    expect(items[0].duplicateGroup).toBeTruthy();
    expect(items[1].duplicateGroup).toBe(items[0].duplicateGroup);
    expect(await readFile(installed.path, "utf8")).toBe("2160p");
    expect(await readFile(extra.path, "utf8")).toBe("Bluray-2160p Proper");

    // The operator matched the extra after the first preview. A fresh review is necessary.
    expect((await post(recycle, { ...pair, token: plan.token })).status).toBe(409);
    expect((await post(preview, { fileId: installed.fileId, keepFileId: extra.fileId })).status).toBe(409);
    expect(await readFile(extra.path, "utf8")).toBe("Bluray-2160p Proper");
    const fresh = await (await post(preview, pair)).json();
    expect(fresh).toMatchObject({ reason: "item", token: expect.any(String) });
    const removed = await post(recycle, { ...pair, token: fresh.token });
    expect(await removed.json()).toMatchObject({ recycled: true, warnings: [] });
    expect((await page()).total).toBe(0);
    expect(await original()).toMatchObject({ acquiredGuid: guid });
    expect(await readFile(installed.path, "utf8")).toBe("2160p");
    await expect(readFile(extra.path)).rejects.toMatchObject({ code: "ENOENT" });
    const bin = join(media, ".tantalar-recycle");
    const entries = await readdir(bin);
    expect(entries).toHaveLength(1);
    expect(await readFile(join(bin, entries[0]!, "file"), "utf8")).toBe("Bluray-2160p Proper");
  } finally {
    await kernel.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
