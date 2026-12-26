import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { MediaCatalogRepository } from "@tantalar/db";
import { boot } from "../apps/server/src/kernel.js";

it("uses the same paths for file issues and title previews, then renames only the approved episode", async () => {
  const root = await mkdtemp(join(tmpdir(), "tantalar-file-management-"));
  const media = join(root, "shows");
  await mkdir(media);
  const kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "catalog.db") } } } });
  try {
    const address = await kernel.listen("127.0.0.1", 0);
    const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
    const headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    const request = async (path: string, body?: object, method = "POST") => {
      const response = await fetch(address + "/api/v1/" + path, body
        ? { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }
        : { headers });
      const result = await response.json();
      expect(response.ok, path + " " + JSON.stringify(result)).toBe(true);
      return result;
    };
    const { library: { id: libraryId } } = await request("libraries", { name: "Shows", rootPath: media, kind: "series" });
    const catalog = new MediaCatalogRepository(kernel.db);
    const provider = kernel.container.resolve("dev.tantalar.capability.automation.series");
    const { seriesId } = await provider.invoke("add-series", { name: "North Point", year: 2020, destinationLibraryId: libraryId,
      monitored: false, episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }] }) as { seriesId: string };
    const add = async (episode: string) => {
      const path = join(media, `release.${episode}.mkv`);
      await writeFile(path, episode);
      return (await catalog.put({ libraryId, itemKey: `${seriesId}:${episode}`, path, method: "existing", quality: "1080p", sourceHash: episode })).record;
    };
    const first = await add("S01E01"), second = await add("S01E02");
    const managed = await request("acquisition/managed?explorer=1");
    expect(managed.items).toContainEqual(expect.objectContaining({ id: seriesId, localFileCount: 2, localLibraryIds: [libraryId] }));
    const issues = "jobs/file-issues?libraryId=" + libraryId;
    expect((await fetch(address + "/api/v1/" + issues)).status).toBe(401);
    const { items, total } = await request(issues);
    expect(total).toBe(2);
    const destination = join("North Point", "Season 01", "North Point S01E01 1080p.mkv");
    expect(items).toContainEqual(expect.objectContaining({ fileId: first.fileId, issues: expect.arrayContaining(["misplaced", "name"]), destination }));
    expect(await request("jobs/rename-settings?libraryId=" + libraryId)).toMatchObject({ enabled: false });
    const plan = await request("jobs/file-preview", { libraryId, kind: "rename", titles: [{ kind: "series", id: seriesId }] });
    expect(plan.total).toBe(2);
    expect(plan.items).toContainEqual(expect.objectContaining({ fileId: first.fileId, destination }));
    expect(await readFile(first.path, "utf8")).toBe("S01E01");
    const { runId } = await request("jobs/file-apply", { token: plan.token, fileIds: [first.fileId] });
    await kernel.scheduler.drain();
    const run = await kernel.db.selectFrom("scheduler_runs").select(["state", "outcome"]).where("id", "=", runId).executeTakeFirstOrThrow();
    expect(run.state, run.outcome ?? "").toBe("succeeded");
    expect((await catalog.get(first.fileId))?.path).toBe(join(media, destination));
    expect(await readFile(join(media, destination), "utf8")).toBe("S01E01");
    expect(await readFile(second.path, "utf8")).toBe("S01E02");
    expect(await request(issues)).toMatchObject({ total: 1, items: [{ fileId: second.fileId }] });

    // The disabled job must stay idle until an admin approves the displayed templates.
    const { schemes } = await request("naming/schemes");
    const { episodeTemplate, movieTemplate } = schemes.find((s: { name: string }) => s.name === "default");
    const settings = { libraryId, scheme: "default", time: "07:15", enabled: true };
    expect(await request("jobs/rename-settings", { ...settings, templates: { episodeTemplate, movieTemplate } }, "PUT")).toEqual(settings);
    const jobKey = `core.library.${libraryId}::auto-rename`;
    const schedule = () => kernel.db.selectFrom("scheduler_jobs").selectAll().where("jobKey", "=", jobKey).executeTakeFirstOrThrow();
    expect(await schedule()).toMatchObject({ schedule: "daily 07:15", enabled: 1 });
    expect(await readFile(second.path, "utf8")).toBe("S01E02");
    await kernel.db.updateTable("scheduler_jobs").set({ nextRunAt: "2000-01-01T00:00:00Z" }).where("jobKey", "=", jobKey).execute();
    await kernel.scheduler.tick();
    await kernel.scheduler.drain();
    expect(await readFile(join(media, destination.replace("S01E01", "S01E02")), "utf8")).toBe("S01E02");
    expect(await request(issues)).toMatchObject({ total: 0 });
    await request("jobs/rename-settings", { ...settings, enabled: false }, "PUT");
    expect(await schedule()).toMatchObject({ enabled: 0, nextRunAt: null });
  } finally {
    await kernel.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
