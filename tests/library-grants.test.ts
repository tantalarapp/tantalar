/**
 * Library grants through the running app on SQLite and PostgreSQL. PostgreSQL
 * stores the grant document as JSONB, so a reader that parses the raw column
 * gives every viewer an empty library.
 *
 * The PostgreSQL run is skipped unless TEST_POSTGRES_URL is set
 * (CI sets it, see .github/workflows/ci.yml).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];

type Headers = Record<string, string>;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`library access on ${dialect}`, () => {
    let kernel: Kernel | undefined;
    let drop: (() => Promise<void>) | undefined;
    let url = "";
    let admin: Headers;
    let films = "";
    let shows = "";

    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), "tantalar-libaccess-"));
      let database: Record<string, unknown> = { dialect, sqlite: { path: join(dir, "test.db") } };
      if (dialect === "postgres") {
        const created = await createPostgresDatabase(pgUrl!, "tantalar_libaccess");
        drop = created.drop;
        const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(created.db);
        const target = new URL(pgUrl!);
        target.pathname = `/${rows[0]!.name}`;
        database = { dialect, postgres: { url: target.toString() } };
      }
      const options = { env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, database } };
      kernel = await boot(options);
      const libraries = new LibraryRepository(kernel.db);
      const now = new Date().toISOString();
      const add = async (name: string, kind: "movie" | "series", itemKey: string) => {
        const rootPath = join(dir, name);
        mkdirSync(rootPath);
        const { id } = await libraries.create({ name, rootPath, kind });
        await kernel!.db.insertInto("media_catalog").values({
          fileId: `file-${name}`, libraryId: id, itemKey, path: join(rootPath, "file.mkv"), quality: "1080p",
          method: "existing", sourceHash: name, importedAt: now, updatedAt: now,
        }).execute();
        return id;
      };
      films = await add("films", "movie", "movie-1");
      shows = await add("shows", "series", "harbour-lights/s01e01");
      // The serving plugin loads the catalog at boot.
      await kernel.shutdown();
      kernel = await boot(options);
      url = await kernel.listen("127.0.0.1", 0);
      await kernel.auth.createUser("admin", "password-access-1", "admin");
      admin = await login("admin");
    }, 120_000);

    afterAll(async () => {
      try {
        await kernel?.shutdown();
        await drop?.();
      } finally { cleanupTempDirectories(); }
    });

    async function login(username: string): Promise<Headers> {
      const response = await fetch(`${url}/api/v1/auth/login`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "password-access-1" }),
      });
      expect(response.status).toBe(200);
      const { csrfToken } = await response.json() as { csrfToken: string };
      const cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      return { cookie: `${cookie}; tantalar_csrf=${csrfToken}`, "x-csrf-token": csrfToken, "content-type": "application/json" };
    }

    const viewer = async (name: string) => {
      const id = await kernel!.auth.createUser(name, "password-access-1", "viewer");
      return { id, headers: await login(name) };
    };
    const grant = async (id: string, libraryIds: string[]) => {
      const response = await fetch(`${url}/api/v1/users/${id}/libraries`, { method: "PUT", headers: admin, body: JSON.stringify({ libraryIds }) });
      expect(response.status).toBe(200);
    };
    /** The grant that Control shows to an administrator. */
    const granted = async (id: string) => {
      const response = await fetch(`${url}/api/v1/users/${id}/libraries`, { headers: admin });
      expect(response.status).toBe(200);
      return (await response.json() as { libraryIds: string[] }).libraryIds;
    };
    /** The files that a signed-in account can browse. */
    const visible = async (headers: Headers) => {
      const response = await fetch(`${url}/api/v1/library`, { headers });
      expect(response.status).toBe(200);
      return (await response.json() as { items: Array<{ fileId: string }> }).items.map(item => item.fileId).sort();
    };

    it("shows only the granted libraries, and follows a changed grant", async () => {
      const user = await viewer("granted");
      await grant(user.id, [films]);
      expect(await granted(user.id)).toEqual([films]);
      expect(await visible(user.headers)).toEqual(["file-films"]);

      await grant(user.id, [films, shows]);
      expect(await granted(user.id)).toEqual([films, shows]);
      expect(await visible(user.headers)).toEqual(["file-films", "file-shows"]);

      await grant(user.id, []);
      expect(await granted(user.id)).toEqual([]);
      expect(await visible(user.headers)).toEqual([]);
    });

    it("gives nothing to a viewer without a grant, and keeps each grant with its own user", async () => {
      const first = await viewer("first");
      const second = await viewer("second");
      const none = await viewer("none");
      await grant(first.id, [films]);
      await grant(second.id, [shows]);
      expect([await granted(first.id), await granted(second.id), await granted(none.id)]).toEqual([[films], [shows], []]);
      expect(await visible(first.headers)).toEqual(["file-films"]);
      expect(await visible(second.headers)).toEqual(["file-shows"]);
      expect(await visible(none.headers)).toEqual([]);
      expect(await visible(admin)).toEqual(["file-films", "file-shows"]);
    });

    it("hides a disabled library but keeps its grant", async () => {
      const user = await viewer("disabled");
      await grant(user.id, [films, shows]);
      const setEnabled = (enabled: number) => kernel!.db.updateTable("libraries").set({ enabled }).where("id", "=", films).execute();
      await setEnabled(0);
      try {
        expect(await visible(user.headers)).toEqual(["file-shows"]);
        expect(await granted(user.id)).toEqual([films, shows]);
      } finally { await setEnabled(1); }
      expect(await visible(user.headers)).toEqual(["file-films", "file-shows"]);
    });

    it("gives nothing for a malformed grant document", async () => {
      const user = await viewer("malformed");
      const documents = [
        "null", "[]", "7", "{}", '{"libraryIds":null}', '{"libraryIds":{}}',
        JSON.stringify([films]), JSON.stringify({ libraryIds: films }), JSON.stringify({ library_ids: [films] }),
        // An ID that is not a string must not become a real ID, also next to a valid one.
        ...[42, null, false, { id: shows }].map(invalid => JSON.stringify({ libraryIds: [films, invalid] })),
        JSON.stringify({ libraryIds: [[films]] }), JSON.stringify({ libraryIds: [films, [shows]] }),
        // The full document stored as one JSON string.
        JSON.stringify(JSON.stringify({ libraryIds: [films] })),
        // PostgreSQL refuses text that is not JSON.
        ...(dialect === "sqlite" ? ["", "{not json"] : []),
      ];
      for (const preferences of documents) {
        await grant(user.id, [films]);
        expect(await visible(user.headers)).toEqual(["file-films"]);
        await kernel!.db.updateTable("ui_preferences").set({ preferences }).where("userId", "=", `libaccess:${user.id}`).execute();
        expect(await granted(user.id), preferences).toEqual([]);
        expect(await visible(user.headers), preferences).toEqual([]);
      }
    });
  });
}
