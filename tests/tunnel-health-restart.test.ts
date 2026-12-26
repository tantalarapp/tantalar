/** The server starts with stored VPN tunnel events, and knows which health it sent last. PostgreSQL needs TEST_POSTGRES_URL (CI sets it). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { lastSentTunnelHealth, VPN_CLIENTS } from "../apps/server/src/download-vpn.js";
import { EventBus } from "../apps/server/src/events.js";
import { boot } from "../apps/server/src/kernel.js";
import { createPostgresDatabase } from "./support/postgres-database.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const pgUrl = process.env["TEST_POSTGRES_URL"];
const [TORRENT, USENET] = VPN_CLIENTS;

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgUrl)(`stored tunnel events on ${dialect}`, () => {
    let db: Kysely<Db>, drop: () => Promise<void>, dir: string;
    const send = async (payload: Record<string, unknown>) => {
      await new EventBus(db).publish({ type: EventTypes.TunnelHealthChanged, producer: "core", payload });
      await new Promise(done => setTimeout(done, 3)); // Each event gets its own time.
    };
    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "tantalar-tunnel-events-"));
      if (dialect === "postgres") ({ db, drop } = await createPostgresDatabase(pgUrl!, "tantalar_tunnel"));
      else {
        db = await openDatabase({ dialect, sqlitePath: join(dir, "test.db") });
        drop = async () => { await db.destroy().catch(() => undefined); };
      }
      await migrate(db);
    });
    afterEach(async () => { try { await drop(); } finally { cleanupTempDirectories(); } });

    it("starts the server", async () => {
      await send({ clientId: TORRENT, profileId: "wg", health: "down", dispatchBlocked: true });
      let database: Record<string, unknown> = { dialect, sqlite: { path: join(dir, "test.db") } };
      if (dialect === "postgres") {
        const url = new URL(pgUrl!);
        url.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(db)).rows[0]!.name}`;
        database = { dialect, postgres: { url: url.toString() } };
      } else await db.destroy(); // Only one process may open the file.
      // A PostgreSQL install keeps its other files in ./data.
      const cwd = process.cwd();
      process.chdir(dir);
      let kernel;
      try {
        kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, database, plugins: { set: {}, requiredCapabilities: [] } } as never });
      } finally { process.chdir(cwd); }
      await kernel.shutdown();
    });

    it("knows the last change, and does not read a refused download as a change", async () => {
      await send({ clientId: TORRENT, profileId: "wg", health: "down", dispatchBlocked: true });
      expect(await lastSentTunnelHealth(db)).toEqual({});
      await send({ clientId: TORRENT, profileId: "wg", health: "down", previous: "healthy", dispatchBlocked: true });
      await send({ clientId: USENET, profileId: "wg", health: "down", previous: "healthy", dispatchBlocked: true });
      await send({ clientId: USENET, profileId: "wg", health: "healthy", previous: "down", dispatchBlocked: false });
      expect(await lastSentTunnelHealth(db)).toEqual({ [TORRENT]: "down", [USENET]: "healthy" });
      // Many refused downloads in one outage do not hide the change.
      for (let i = 0; i < 51; i++) await send({ clientId: TORRENT, profileId: "wg", health: "down", dispatchBlocked: true });
      expect(await lastSentTunnelHealth(db)).toEqual({ [TORRENT]: "down", [USENET]: "healthy" });
    });
  });
}
