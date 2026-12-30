/**
 * A scan keeps the catalog rows, and with them the matches, of files that did not go away:
 * an absent disk, a renamed file and a moved library folder.
 *
 * The PostgreSQL run is skipped unless TEST_POSTGRES_URL is set
 * (CI sets it, see .github/workflows/ci.yml).
 */
import { copyFile, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`library scan identity on ${dialect}`, () => {
    let root: string;
    let kernel: Kernel;
    let drop: (() => Promise<void>) | undefined;
    let address: string;
    let headers: Record<string, string>;
    const call = (method: string, url: string, body?: object) => fetch(`${address}/api/v1/${url}`, { method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const rows = (libraryId: string) => kernel.db.selectFrom("media_catalog").selectAll().where("libraryId", "=", libraryId).orderBy("path").execute();
    const files = async (folder: string, names: string[]) => {
      for (const name of names) { await mkdir(dirname(join(folder, name)), { recursive: true }); await writeFile(join(folder, name), `${folder}/${name}`); }
    };
    const library = async (name: string, names: string[], kind = "movie") => {
      const folder = join(root, name);
      await mkdir(folder, { recursive: true });
      await files(folder, names);
      const { library: { id } } = await (await call("POST", "libraries", { name, rootPath: folder, kind })).json() as { library: { id: string } };
      return { id, folder };
    };
    /** Give the files of a library the titles that `keyOf` names, as a match does. */
    const assign = async (libraryId: string, keyOf: (path: string) => { itemKey: string; versionId?: string }) => {
      for (const row of await rows(libraryId)) await kernel.db.updateTable("media_catalog").set(keyOf(row.path)).where("fileId", "=", row.fileId).execute();
    };
    const scan = async (id: string) => { const response = await call("POST", `libraries/${id}/rescan`); return { status: response.status, body: await response.json() as Record<string, unknown> }; };
    const movie = async (title: string, year: number, libraryId: string) => (await kernel.container.resolve("dev.tantalar.capability.automation.movies")
      .invoke("add-movie", { title, year, provider: "tmdb", externalId: `tmdb-${title}`, monitored: false, destinationLibraryId: libraryId }) as { movieId: string }).movieId;
    const match = async (title: string, year: number, libraryId: string, ending: string) => {
      const file = (await rows(libraryId)).find(row => row.path.endsWith(ending))!;
      const id = await movie(title, year, libraryId);
      expect((await call("POST", `acquisition/managed/movie/${id}/match`, { fileId: file.fileId })).status).toBe(200);
      return { id, fileId: file.fileId };
    };

    beforeAll(async () => {
      root = await realpath(mkdtempSync(join(tmpdir(), "tantalar-scan-identity-")));
      let database: Record<string, unknown> = { dialect, sqlite: { path: join(root, "catalog.db") } };
      if (dialect === "postgres") {
        const created = await createPostgresDatabase(pgUrl!, "tantalar_scan_identity");
        drop = created.drop;
        const { rows: names } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(created.db);
        const target = new URL(pgUrl!);
        target.pathname = `/${names[0]!.name}`;
        database = { dialect, postgres: { url: target.toString() } };
      }
      kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, database } });
      vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke").mockImplementation(async (operation) =>
        operation === "search" ? { candidates: [] } : { found: false });
      address = await kernel.listen("127.0.0.1", 0);
      const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "fixture-password", "admin"));
      headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken };
    });
    afterAll(async () => { await kernel?.shutdown(); await drop?.(); cleanupTempDirectories(); });

    it("keeps the catalog when the disk of a library is not mounted during a scan", async () => {
      const lib = await library("Mount", ["Seven (1995)/Seven (1995).mkv", "home video 2.mkv"]);
      await scan(lib.id);
      const { id, fileId } = await match("Family Two", 2002, lib.id, "home video 2.mkv");
      const before = await rows(lib.id);
      // The mount point stays as an empty folder when the disk is absent.
      await rename(lib.folder, join(root, "detached"));
      await mkdir(lib.folder);
      expect(await scan(lib.id)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/not connected.*removed nothing.*on purpose, remove the library and add it again/) } });
      expect(await rows(lib.id)).toEqual(before);
      await rm(lib.folder, { recursive: true });
      await rename(join(root, "detached"), lib.folder);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 2, discovered: 0, missingRemoved: 0 } });
      expect((await rows(lib.id)).find(row => row.fileId === fileId)?.itemKey).toBe(id);
    }, 60_000);

    it.each(["poster.jpg", "Up (2009)/Up (2009).mkv.part"])("asks before it removes the last films when only %s is in the folder", async (content) => {
      const lib = await library(`Last films ${content.length}`, ["Seven (1995)/Seven (1995).mkv", "Ran (1985)/Ran (1985).mkv"]);
      await scan(lib.id);
      const before = await rows(lib.id);
      for (const film of ["Seven (1995)", "Ran (1985)"]) await rm(join(lib.folder, film), { recursive: true });
      await files(lib.folder, [content]);
      for (let n = 0; n < 2; n++) expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] } });
      expect(await rows(lib.id)).toEqual(before);
    }, 60_000);

    it("keeps every record when the mount folder of an absent disk holds a new file", async () => {
      const names = [...Array.from({ length: 6 }, (_, n) => `Film ${n} (200${n})/Film ${n} (200${n}).mkv`), "home video 9.mkv"];
      const lib = await library("Stray", names);
      await scan(lib.id);
      const { id, fileId } = await match("Family Nine", 2009, lib.id, "home video 9.mkv");
      const before = await rows(lib.id);
      await rename(lib.folder, join(root, "stray detached"));
      await files(lib.folder, ["stray.mkv"]);
      const result = await scan(lib.id);
      expect(result).toMatchObject({ status: 200, body: { discovered: 1, missingRemoved: 0,
        errors: [expect.stringMatching(/^7 titles lost .*disk can be absent.*kept.*Connect the disk and scan again.*"Remove missing titles"/)] } });
      expect(result.body).not.toHaveProperty("missing");
      expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      await rm(lib.folder, { recursive: true });
      await rename(join(root, "stray detached"), lib.folder);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 7, discovered: 0, missingRemoved: 1, errors: [] } });
      expect(await rows(lib.id)).toEqual(before);
      expect(before.find(row => row.fileId === fileId)?.itemKey).toBe(id);
    }, 60_000);

    it("keeps the records of a small library when only a new file is in the mount folder of its absent disk", async () => {
      const lib = await library("Small stray", ["Seven (1995)/Seven (1995).mkv", "Up (2009)/Up (2009).mkv", "home video 4.mkv"]);
      await scan(lib.id);
      await match("Family Four", 2004, lib.id, "home video 4.mkv");
      const before = await rows(lib.id);
      await rename(lib.folder, join(root, "small detached"));
      await files(lib.folder, ["stray.mkv"]);
      // The new file is a known file in the second scan.
      for (const discovered of [1, 0, 0]) {
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { discovered, missingRemoved: 0, errors: [expect.stringMatching(/^3 titles lost files .*disk can be absent.*"Remove missing titles"/)] } });
        expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      }
      await rm(lib.folder, { recursive: true });
      await rename(join(root, "small detached"), lib.folder);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 3, missingRemoved: 1, errors: [] } });
      expect(await rows(lib.id)).toEqual(before);
      // The disk is back, so a film that a person deletes now is a deleted film.
      await rm(join(lib.folder, "Seven (1995)"), { recursive: true });
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 1, errors: [] } });
    }, 60_000);

    it("keeps the records of a small library when a download came into the mount folder of its absent disk", async () => {
      const lib = await library("Small import", ["Seven (1995)/Seven (1995).mkv", "Up (2009)/Up (2009).mkv"]);
      await scan(lib.id);
      const before = await rows(lib.id);
      await rename(lib.folder, join(root, "import detached"));
      await files(lib.folder, ["Ran (1985)/Ran (1985).mkv"]);
      await kernel.db.insertInto("media_catalog").values({ fileId: `ran-${dialect}`, libraryId: lib.id, itemKey: `movie-ran-${dialect}`, versionId: "default",
        path: join(lib.folder, "Ran (1985)/Ran (1985).mkv"), quality: "1080p", method: "copy", sourceHash: "b".repeat(64),
        importedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }).execute();
      for (let n = 0; n < 2; n++) {
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 1, missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] } });
        expect((await rows(lib.id)).filter(row => row.fileId !== `ran-${dialect}`)).toEqual(before);
      }
    }, 60_000);

    /** Write the record of an imported file, and the file when `folder` is there. */
    const imported = async (lib: { id: string; folder: string }, name: string, n: number) => {
      const title = name.split("/")[0]!, now = new Date(Date.now() + n).toISOString();
      await files(lib.folder, [name]);
      await kernel.db.insertInto("media_catalog").values({ fileId: `${title}-${lib.id}`, libraryId: lib.id, itemKey: `movie-${title}-${lib.id}`, versionId: "default",
        path: join(lib.folder, name), quality: "1080p", method: "copy", sourceHash: "c".repeat(64), importedAt: now, updatedAt: now }).execute();
    };
    const reset = async (lib: { folder: string }, names: string[]) => { await rm(lib.folder, { recursive: true }); await mkdir(lib.folder); await files(lib.folder, names); };

    it("keeps the records of films that were all imported after the last scan when their disk is absent", async () => {
      const lib = await library("Only imports", []);
      for (const [n, name] of ["Seven (1995)/Seven (1995).mkv", "Up (2009)/Up (2009).mkv", "Ran (1985)/Ran (1985).mkv"].entries()) await imported(lib, name, n);
      const before = await rows(lib.id);
      await reset(lib, ["stray.mkv"]);
      for (let n = 0; n < 2; n++) {
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 0, errors: [expect.stringMatching(/^3 titles lost files /)] } });
        expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      }
    }, 60_000);

    it("removes the record of a deleted film when an older import is still there", async () => {
      const lib = await library("Two imports", []);
      await imported(lib, "Seven (1995)/Seven (1995).mkv", 0);
      await imported(lib, "Up (2009)/Up (2009).mkv", 1);
      await rm(join(lib.folder, "Up (2009)"), { recursive: true });
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 1, errors: [] } });
    }, 60_000);

    it("does not take an old copy in another library as a sign that the missing film moved there", async () => {
      const lib = await library("Has a copy", ["Seven (1995)/Seven (1995).mkv", "Up (2009)/Up (2009).mkv"]);
      const other = await library("Has the copy", ["Other (1990)/Other (1990).mkv"]);
      await mkdir(join(other.folder, "Seven (1995)"));
      await copyFile(join(lib.folder, "Seven (1995)/Seven (1995).mkv"), join(other.folder, "Seven (1995)/Seven (1995).mkv"));
      await scan(other.id);
      await scan(lib.id);
      await match("Seven", 1995, lib.id, "Seven (1995).mkv");
      const before = await rows(lib.id);
      await reset(lib, ["stray.mkv"]);
      for (let n = 0; n < 3; n++) {
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] } });
        expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      }
    }, 60_000);

    it("reports the same number of titles in each scan when a new file has the name of a missing film", async () => {
      const lib = await library("Same name", ["Seven (1995)/Seven (1995).mkv", "Up (2009)/Up (2009).mkv"]);
      await scan(lib.id);
      await reset(lib, ["Up (2009)/Up (2009) 2160p.mkv"]);
      for (let n = 0; n < 3; n++) expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 0, errors: [expect.stringMatching(/^1 title lost files /)] } });
    }, 60_000);

    it("keeps the records of an absent disk below the library folder when a new file comes into its empty folder", async () => {
      const names = ["disk2/Seven (1995)/Seven (1995).mkv", "disk2/Up (2009)/Up (2009).mkv", "Ran (1985)/Ran (1985).mkv"];
      const lib = await library("Into disk", names);
      await scan(lib.id);
      const before = await rows(lib.id);
      await rm(join(lib.folder, "disk2"), { recursive: true });
      await mkdir(join(lib.folder, "disk2"));
      expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 0, errors: [expect.stringMatching(/"disk2" is an empty folder/)] } });
      await files(lib.folder, ["disk2/stray.mkv"]);
      for (let n = 0; n < 2; n++) {
        expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] } });
        expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      }
      await rm(join(lib.folder, "disk2/stray.mkv"));
      await files(lib.folder, names);
      expect(await scan(lib.id)).toMatchObject({ body: { existing: 3, missingRemoved: 1, errors: [] } });
      expect(await rows(lib.id)).toEqual(before);
      // An empty folder comes back in the notes of this library, and then a person deletes it.
      for (const name of ["disk2/Seven (1995)", "disk2/Up (2009)"]) await rm(join(lib.folder, name), { recursive: true });
      expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 0, errors: [expect.stringMatching(/"disk2" is an empty folder/)] } });
      await rm(join(lib.folder, "disk2"), { recursive: true });
      expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 2, errors: [] } });
    }, 60_000);

    it("keeps the unmatched files of an absent disk in each scan", async () => {
      const lib = await library("Home videos", Array.from({ length: 7 }, (_, n) => `clip ${n}.mkv`));
      await scan(lib.id);
      const before = await rows(lib.id);
      await rename(lib.folder, join(root, "home detached"));
      await files(lib.folder, ["stray.mkv"]);
      for (let n = 0; n < 2; n++) {
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 0 } });
        expect((await rows(lib.id)).filter(row => !row.path.endsWith("/stray.mkv"))).toEqual(before);
      }
    }, 60_000);

    it("keeps the records of the other missing titles when a few of them come back", async () => {
      const names = Array.from({ length: 8 }, (_, n) => `Part ${n} (200${n})/Part ${n} (200${n}).mkv`);
      const lib = await library("Few back", names);
      await scan(lib.id);
      await assign(lib.id, path => ({ itemKey: `movie-back-${dialect}-${/Part (\d)/.exec(path)![1]}` }));
      for (const name of names.slice(0, 6)) await rename(dirname(join(lib.folder, name)), join(root, `away ${dirname(name)}`));
      expect(await scan(lib.id)).toMatchObject({ body: { missingRemoved: 0, errors: [expect.stringMatching(/^6 titles lost files /)] } });
      for (const name of names.slice(0, 4)) await rename(join(root, `away ${dirname(name)}`), dirname(join(lib.folder, name)));
      expect(await scan(lib.id)).toMatchObject({ body: { existing: 6, missingRemoved: 0, errors: [expect.stringMatching(/^2 titles lost files /)] } });
      expect(await rows(lib.id)).toHaveLength(8);
    }, 60_000);

    describe("a disk of a pooled folder that holds a part of each show", () => {
      const shows = Array.from({ length: 6 }, (_, n) => `Show ${n}`);
      const pooled = async (name: string, fileOf: (show: string, episode: string) => string) => {
        const lib = await library(name, shows.flatMap(show => ["S01E01", "S01E02", "S01E03"].map(episode => fileOf(show, episode))), "series");
        await scan(lib.id);
        await assign(lib.id, path => ({ itemKey: `series-${name.replaceAll(" ", "-")}-${dialect}-${/Show (\d)/.exec(path)![1]}:${/S01E0\d/.exec(path)![0]}` }));
        return lib;
      };

      it("keeps the records of the episodes while the disk is absent", async () => {
        const fileOf = (show: string, episode: string) => `${show}/Season 01/${show} - ${episode}.mkv`;
        const lib = await pooled("Pool", fileOf);
        const before = await rows(lib.id);
        for (const show of shows) await rm(join(lib.folder, fileOf(show, "S01E02")));
        for (let n = 0; n < 2; n++) {
          expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 12, missingRemoved: 0, errors: [expect.stringMatching(/^6 titles lost files .*disk can be absent/)] } });
          expect(await rows(lib.id)).toEqual(before);
        }
        await files(lib.folder, shows.map(show => fileOf(show, "S01E02")));
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 18, missingRemoved: 0, errors: [] } });
        expect(await rows(lib.id)).toEqual(before);
      }, 60_000);

      it("still removes the records of a few deleted episodes", async () => {
        const fileOf = (show: string, episode: string) => `${show}/Season 01/${show} - ${episode}.mkv`;
        const lib = await pooled("Few episodes", fileOf);
        for (const show of shows.slice(0, 5)) await rm(join(lib.folder, fileOf(show, "S01E02")));
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 5, errors: [] } });
      }, 60_000);

      it.each([
        ["the show in their names", (show: string, episode: string, quality: string) => `${show}/Season 01/${show} - ${episode} ${quality}.mkv`],
        ["only the episode in their names", (show: string, episode: string, quality: string) => `${show}/Season 01/${episode} ${quality}.mkv`],
      ])("removes the old records when better copies replaced episodes, with %s", async (name, nameOf) => {
        const lib = await pooled(`Better episodes ${name.length}`, (show, episode) => nameOf(show, episode, "720p"));
        for (const show of shows) {
          await rm(join(lib.folder, nameOf(show, "S01E02", "720p")));
          await files(lib.folder, [nameOf(show, "S01E02", "1080p")]);
        }
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { discovered: 6, missingRemoved: 6, errors: [] } });
      }, 60_000);

      it("does not take a new episode for the missing ones of its show", async () => {
        const fileOf = (show: string, episode: string) => `${show}/Season 01/${show} - ${episode}.mkv`;
        const lib = await pooled("New episode", fileOf);
        for (const show of shows) await rm(join(lib.folder, fileOf(show, "S01E02")));
        await files(lib.folder, shows.map(show => fileOf(show, "S01E04")));
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { discovered: 6, missingRemoved: 0, errors: [expect.stringMatching(/^6 titles lost files /)] } });
      }, 60_000);
    });

    it("removes the records of second copies, but keeps those of another version", async () => {
      const names = Array.from({ length: 6 }, (_, n) => [`Twin ${n} (200${n})/Twin ${n} 1080p.mkv`, `Twin ${n} (200${n})/Twin ${n} 2160p.mkv`]);
      for (const [name, versionId, kept] of [["Second copies", "default", 0], ["Versions", "4k", 6]] as const) {
        const lib = await library(name, names.flat());
        await scan(lib.id);
        await assign(lib.id, path => ({ itemKey: `movie-${name.replace(" ", "-")}-${dialect}-${/Twin (\d)/.exec(path)![1]}`, versionId: path.includes("2160p") ? versionId : "default" }));
        for (const [, copy] of names) await rm(join(lib.folder, copy!));
        expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 6, missingRemoved: 6 - kept } });
        expect(await rows(lib.id)).toHaveLength(6 + kept);
      }
    }, 60_000);

    it.each([".DS_Store", "lost+found", "@eaDir"])("keeps the records of a small library when the empty mount folder holds only %s", async (entry) => {
      const lib = await library(`System ${entry}`, ["Seven (1995)/Seven (1995).mkv"]);
      await scan(lib.id);
      const before = await rows(lib.id);
      await rm(join(lib.folder, "Seven (1995)"), { recursive: true });
      await mkdir(join(lib.folder, entry));
      expect(await scan(lib.id)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/not connected.*removed nothing.*remove the library and add it again/) } });
      expect(await rows(lib.id)).toEqual(before);
    }, 60_000);

    it("keeps the records of a disk below the library folder until its empty folder is deleted", async () => {
      const lib = await library("Two disks", ["disk2/home video 7.mkv", "disk2/home video 8.mkv", "disk3/Up (2009)/Up (2009).mkv", "Ran (1985)/Ran (1985).mkv", "Big (1988)/Big (1988).mkv"]);
      await scan(lib.id);
      for (const [title, year, ending] of [["Family Seven", 2007, "video 7.mkv"], ["Family Eight", 2008, "video 8.mkv"], ["Up", 2009, "Up (2009).mkv"]] as const) await match(title, year, lib.id, ending);
      const before = await rows(lib.id);
      for (const disk of ["disk2", "disk3"]) { await rm(join(lib.folder, disk), { recursive: true }); await mkdir(join(lib.folder, disk)); }
      // The film folder of a file that a person deleted can stay, also empty.
      await rm(join(lib.folder, "Big (1988)/Big (1988).mkv"));
      const result = await scan(lib.id);
      expect(result).toMatchObject({ status: 200, body: { missingRemoved: 1, errors: [expect.stringMatching(/"disk2".*"disk3".*disk can be absent.*kept.*delete the empty folder/)] } });
      expect(await rows(lib.id)).toEqual(before.filter(row => !row.path.includes("Big (1988)")));
      for (const disk of ["disk2", "disk3"]) await rm(join(lib.folder, disk), { recursive: true });
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 3, errors: [] } });
      expect((await rows(lib.id)).map(row => row.path.slice(lib.folder.length + 1))).toEqual(["Ran (1985)/Ran (1985).mkv"]);
    }, 60_000);

    it("removes the old records when better copies replaced the files of many films", async () => {
      const lib = await library("Better copies", [...Array.from({ length: 7 }, (_, n) => `Movie.${n}.200${n}.720p.mkv`), "Other (1999)/Other (1999).mkv"]);
      await scan(lib.id);
      for (let n = 0; n < 7; n++) {
        await match(`Movie ${n}`, 2000 + n, lib.id, `Movie.${n}.200${n}.720p.mkv`);
        await rm(join(lib.folder, `Movie.${n}.200${n}.720p.mkv`));
        await files(lib.folder, [`Movie.${n}.200${n}.1080p.mkv`]);
      }
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { discovered: 7, missingRemoved: 7 } });
      expect((await rows(lib.id)).filter(row => row.path.includes("720p"))).toEqual([]);
    }, 60_000);

    it("shows only the files that are left after a person deleted many titles and added the library again", async () => {
      const lib = await library("Cleaned", [...Array.from({ length: 6 }, (_, n) => `Old ${n} (200${n})/Old ${n} (200${n}).mkv`), "Kept (1999)/Kept (1999).mkv"]);
      await scan(lib.id);
      for (let n = 0; n < 6; n++) {
        await match(`Old ${n}`, 2000 + n, lib.id, `Old ${n} (200${n}).mkv`);
        await rm(join(lib.folder, `Old ${n} (200${n})`), { recursive: true });
      }
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { missingRemoved: 0, errors: [expect.stringMatching(/^6 titles lost .*"Remove missing titles"/)] } });
      expect(await rows(lib.id)).toHaveLength(7);
      expect((await call("DELETE", `libraries/${lib.id}`)).status).toBe(200);
      const { library: { id } } = await (await call("POST", "libraries", { name: "Cleaned", rootPath: lib.folder, kind: "movie" })).json() as { library: { id: string } };
      expect(await scan(id)).toMatchObject({ status: 200, body: { discovered: 1, errors: [] } });
      expect((await rows(id)).map(row => row.path.slice(lib.folder.length + 1))).toEqual(["Kept (1999)/Kept (1999).mkv"]);
    }, 60_000);

    it("finds a new file at the old name of a file that Tantalar renamed", async () => {
      const lib = await library("Renamed", ["Heat.1995.1080p.mkv"]);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { discovered: 1 } });
      const { id, fileId } = await match("Heat", 1995, lib.id, "Heat.1995.1080p.mkv");
      const preview = await (await call("POST", "jobs/file-preview", { libraryId: lib.id, kind: "rename" })).json() as { token: string };
      expect((await call("POST", "jobs/file-apply", { token: preview.token })).status).toBeLessThan(300);
      await expect.poll(async () => (await rows(lib.id))[0]!.path, { timeout: 15_000 }).toContain("Heat (1995)/");
      expect(await readdir(lib.folder)).toEqual(["Heat (1995)"]);
      await expect.poll(async () => (await scan(lib.id)).status, { timeout: 15_000 }).toBe(200);

      await files(lib.folder, ["Heat.1995.1080p.mkv", "Another.Film.2001.mkv"]);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 3, discovered: 2, errors: [] } });
      const after = await rows(lib.id);
      expect(after.find(row => row.fileId === fileId)).toMatchObject({ itemKey: id, path: expect.stringContaining("Heat (1995)/") });
      expect(new Set(after.map(row => row.itemKey)).size).toBe(3);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 3, discovered: 0, existing: 3, missingRemoved: 0 } });
      expect((await rows(lib.id)).map(row => row.fileId)).toEqual(after.map(row => row.fileId));
    }, 60_000);

    it("keeps the matches when the folder changes to a copy on another disk", async () => {
      const lib = await library("Old disk", ["Alien (1979)/Alien (1979).mkv", "home video 3.mkv"]);
      await scan(lib.id);
      const { id, fileId } = await match("Family Three", 2003, lib.id, "home video 3.mkv");
      const next = join(root, "New disk");
      await files(next, ["Alien (1979)/Alien (1979).mkv", "home video 3.mkv", "New film (2020).mkv"]);
      expect((await call("PATCH", `libraries/${lib.id}`, { rootPath: next })).status).toBe(200);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 3, discovered: 1, existing: 2, missingRemoved: 0, errors: [] } });
      const after = await rows(lib.id);
      expect(after.map(row => row.path.slice(next.length + 1)).sort()).toEqual(["Alien (1979)/Alien (1979).mkv", "New film (2020).mkv", "home video 3.mkv"].sort());
      expect(after.find(row => row.fileId === fileId)).toMatchObject({ itemKey: id, path: join(next, "home video 3.mkv") });
    }, 60_000);

    it("keeps the matches of scanned and imported files when they arrive in the new folder after the change", async () => {
      const lib = await library("Before", ["home video.mkv"]);
      await scan(lib.id);
      const { id, fileId } = await match("Family", 2001, lib.id, "home video.mkv");
      // A download that Tantalar imported has an ID that does not come from its path.
      await files(lib.folder, ["Imported (2005)/Imported (2005).mkv"]);
      const imported = await movie("Imported", 2005, lib.id);
      await kernel.db.insertInto("media_catalog").values({ fileId: `imported-${dialect}`, libraryId: lib.id, itemKey: imported, versionId: "default",
        path: join(lib.folder, "Imported (2005)/Imported (2005).mkv"), quality: "1080p", method: "copy", sourceHash: "a".repeat(64),
        importedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }).execute();
      const next = join(root, "After");
      await mkdir(next);
      expect((await call("PATCH", `libraries/${lib.id}`, { rootPath: next })).status).toBe(200);
      await rename(join(lib.folder, "home video.mkv"), join(next, "home video.mkv"));
      await rename(join(lib.folder, "Imported (2005)"), join(next, "Imported (2005)"));
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { existing: 2, discovered: 0, missingRemoved: 0, errors: [] } });
      const after = await rows(lib.id);
      expect(after.find(row => row.fileId === fileId)).toMatchObject({ itemKey: id, path: join(next, "home video.mkv") });
      expect(after.find(row => row.fileId === `imported-${dialect}`)).toMatchObject({ itemKey: imported, path: join(next, "Imported (2005)/Imported (2005).mkv") });
    }, 60_000);

    it("does not give the match of a file to another file when the folder changes to a subfolder", async () => {
      const lib = await library("Wide", ["movie.mkv", "Kids/movie.mkv"]);
      await scan(lib.id);
      const { fileId } = await match("Wide Film", 2004, lib.id, "Wide/movie.mkv");
      const kids = (await rows(lib.id)).find(row => row.path.endsWith("Kids/movie.mkv"))!;
      await kernel.db.deleteFrom("media_catalog").where("fileId", "=", kids.fileId).execute();
      expect((await call("PATCH", `libraries/${lib.id}`, { rootPath: join(lib.folder, "Kids") })).status).toBe(200);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 1, discovered: 1, errors: [] } });
      const after = await rows(lib.id);
      expect(after.find(row => row.fileId === fileId)).toBeUndefined();
      expect(after.find(row => row.path.endsWith("Kids/movie.mkv"))!.itemKey).toMatch(/^existing:/);
    }, 60_000);

    it("removes titles outside the new folder after the folder changes to a subfolder", async () => {
      const lib = await library("Narrow", ["Movies/one.mkv", "TV/two.mkv", "Movies/Kids/TV/two.mkv"]);
      await scan(lib.id);
      const { id, fileId } = await match("Kept Film", 2005, lib.id, "Movies/one.mkv");
      expect((await call("PATCH", `libraries/${lib.id}`, { rootPath: join(lib.folder, "Movies") })).status).toBe(200);
      expect(await scan(lib.id)).toMatchObject({ status: 200, body: { checked: 2, missingRemoved: 1, errors: [] } });
      const after = await rows(lib.id);
      expect(after.map(row => row.path.slice(lib.folder.length + 1)).sort()).toEqual(["Movies/Kids/TV/two.mkv", "Movies/one.mkv"]);
      expect(after.find(row => row.fileId === fileId)!.itemKey).toBe(id);
      expect(await readdir(join(lib.folder, "TV"))).toEqual(["two.mkv"]);
    }, 60_000);

    it("keeps the catalog when the new folder of a library is empty", async () => {
      const lib = await library("Full", ["three.mkv"]);
      await scan(lib.id);
      const before = await rows(lib.id), next = join(root, "Not mounted yet");
      await mkdir(next);
      expect((await call("PATCH", `libraries/${lib.id}`, { rootPath: next })).status).toBe(200);
      expect((await scan(lib.id)).status).toBe(409);
      expect(await rows(lib.id)).toEqual(before);
    }, 60_000);
  });
}
