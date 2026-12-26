/** Jellyfin apps get the home limits at home and the remote limits through the registered proxy. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db, type LibraryRecord, type MediaCatalogRecord } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import { jellyfinItemId, naturalKeys } from "../apps/server/src/jellyfin/ids.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import { RemoteAccess } from "../apps/server/src/remote-access.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const now = "2026-12-13T00:00:00.000Z";
const identity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
const movieId = jellyfinItemId(identity.idKey, naturalKeys.movie("movie-open-2024"));
const library = { id: "lib", name: "Films", kind: "movie", rootPath: "/srv/films", enabled: true, createdAt: now, updatedAt: now } as LibraryRecord;
const file = { fileId: "f-open", libraryId: "lib", itemKey: "movie-open-2024", versionId: "default", path: "/srv/films/Open Film (2024).mkv",
  quality: "1080p", method: "existing", sourceHash: "f-open", importedAt: now, updatedAt: now } as MediaCatalogRecord;
const remoteProxy = "192.168.1.5", lanProxy = "192.168.1.6", host = "media.example.test";
const opened: Array<Record<string, unknown>> = [];
let db: Kysely<Db>, app: FastifyInstance, token: string;

beforeAll(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-jf-network-")), "n.db") });
  await migrate(db);
  const auth = new AuthService(db);
  await auth.createUser("viewer", "viewer-password-1", "viewer");
  app = await buildJellyfinServer({
    settings: { serverName: "Tantalar", reportedVersion: "10.10.7" }, identity, deviceTokens: new DeviceTokenService(db, auth),
    source: {
      libraries: async () => [library], catalog: async () => [file], probe: () => undefined,
      serving: () => ({
        resolveLibraryAccess: async () => ["lib"],
        invoke: async (operation, payload) => {
          if (operation === "browse") return { items: [{ fileId: file.fileId, itemKey: file.itemKey, versionId: "default", kind: "movie", libraryId: "lib" }] };
          if (operation === "history") return { history: [] };
          // The serving plugin picks the limits from this payload. The test ends here, before FFmpeg.
          if (operation === "open-session") { opened.push(payload); throw new Error("session_limit: test"); }
          return {};
        },
        enrichItems: async items => items,
      }),
    },
    media: { resolvePath: async () => file.path, mediaRoots: async () => ["/srv/films"] },
    remote: new RemoteAccess({
      proxies: [{ address: remoteProxy, class: "remote", target: "jellyfin" }, { address: lanProxy, class: "lan", target: "jellyfin" }],
      jellyfin: { enabled: true, publicUrl: `https://${host}` }, emby: { enabled: false, publicUrl: null }, control: { enabled: false, publicUrl: null },
    }),
  });
  const login = await app.inject({ method: "POST", url: "/Users/AuthenticateByName",
    headers: { authorization: 'MediaBrowser Client="Vitest", Device="Runner", DeviceId="device-1", Version="1.0.0"' },
    payload: { Username: "viewer", Pw: "viewer-password-1" } });
  token = login.json().AccessToken;
});
afterAll(async () => { await app.close(); await db.destroy(); cleanupTempDirectories(); });

it.each([
  { from: "a device at home", address: "192.168.1.20", headers: {}, network: "local" },
  { from: "a device at home over IPv6", address: "::ffff:192.168.1.20", headers: {}, network: "local" },
  { from: "a device in a private IPv6 network", address: "fd12:3456:789a::20", headers: {}, network: "local" },
  { from: "a Tailscale visitor over IPv4", address: "100.101.102.103", headers: {}, network: "remote" },
  { from: "a Tailscale visitor over IPv6", address: "fd7a:115c:a1e0::1234:5678", headers: {}, network: "remote" },
  { from: "an address on the internet", address: "203.0.113.9", headers: {}, network: "remote" },
  { from: "an internet address that names a home address in a header", address: "203.0.113.9",
    headers: { "x-forwarded-for": "192.168.1.20", "x-real-ip": "192.168.1.20", forwarded: "for=192.168.1.20" }, network: "remote" },
  { from: "the registered remote proxy", address: remoteProxy, headers: { host }, network: "remote" },
  { from: "the registered remote proxy with a home address in the header", address: remoteProxy, headers: { host, "x-forwarded-for": "192.168.1.20" }, network: "remote" },
  { from: "a registered proxy of the home network", address: lanProxy, headers: { host }, network: "local" },
  { from: "a registered proxy of the home network that names an internet visitor", address: lanProxy, headers: { host, "x-forwarded-for": "203.0.113.9" }, network: "local" },
  { from: "an internet visitor of an unregistered proxy", address: "192.168.1.7", headers: { "x-forwarded-for": "203.0.113.9" }, network: "remote" },
  { from: "a visitor at home of an unregistered proxy", address: "192.168.1.7", headers: { "x-forwarded-for": "192.168.1.20" }, network: "local" },
])("uses the $network limits for $from", async ({ address, headers, network }) => {
  opened.length = 0;
  const request = { remoteAddress: address, headers: { "x-emby-token": token, ...headers } };
  // A converted stream, and the report of a direct play.
  await app.inject({ ...request, url: `/Videos/${movieId}/master.m3u8` });
  await app.inject({ ...request, method: "POST", url: "/Sessions/Playing", payload: { ItemId: movieId } });
  expect(opened.map(({ mode, network: used }) => ({ mode, network: used ?? "remote" }))).toEqual([{ mode: "hls", network }, { mode: "direct", network }]);
});
