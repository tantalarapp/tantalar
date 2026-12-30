/**
 * Shared Jellyfin and Emby playback fixture: a booted kernel with
 * both listeners, real ffmpeg media, three libraries and three users.
 *
 *  - Films: "Probe Movie" with two versions (H.264/AAC MKV and MP4);
 *  - Shows: "Fixture Show" S01E01, S01E02 (small placeholder files);
 *  - Private: a third "Probe Movie" version that only the admin may see.
 * The viewer is granted Films and Shows; the stranger has no grant.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { boot, type Kernel } from "../../apps/server/src/kernel.js";
import { mkdtempSync } from "./temp-directory.js";

export const SERVING = "dev.tantalar.capability.serving";
const DEVICE = (id: string) => `MediaBrowser Client="Vitest", Device="Runner", DeviceId="${id}", Version="1.0.0"`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export interface JellyfinFixture {
  dir: string;
  root: string;
  kernel: Kernel;
  control: string;
  jf: string;
  /** Address of the Emby listener of the same server. */
  emby: string;
  adminHeaders: Record<string, string>;
  libraryIds: Record<string, string>;
  ids: { admin: string; viewer: string; stranger: string };
  tokens: { admin: string; viewer: string; stranger: string };
  paths: { mkv: string; mp4: string; hidden: string };
  rescan(): Promise<void>;
  /** Replace the viewer's library grants. */
  grant(libraryNames: string[]): Promise<void>;
  request(path: string, token?: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<{
    status: number; headers: Headers; body: Buffer; text: string; json: Json;
  }>;
}

export const ffmpegVideo = (path: string, seconds = 1) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
  "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", String(seconds), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata:s:a:0", "language=eng", path]);

export async function startJellyfinFixture(prefix: string): Promise<JellyfinFixture> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const root = join(dir, "media");
  for (const name of ["Movies", "Shows", "Private"]) mkdirSync(join(root, name), { recursive: true });
  const paths = {
    mkv: join(root, "Movies", "Probe Movie (2026).mkv"),
    mp4: join(root, "Movies", "Probe Movie (2026) 720p.mp4"),
    hidden: join(root, "Private", "Probe Movie (2026) Remux.mkv"),
  };
  ffmpegVideo(paths.mkv, 4);
  ffmpegVideo(paths.mp4, 1);
  writeFileSync(paths.hidden, "hidden version bytes");
  for (const episode of ["S01E01", "S01E02"]) writeFileSync(join(root, "Shows", `Fixture Show ${episode}.mkv`), `episode ${episode}`);

  const kernel = await boot({ env: {}, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: true, port: 0, host: "127.0.0.1", serverName: "Playback Den" },
    emby: { enabled: true, port: 0, host: "127.0.0.1", serverName: "Emby Den" },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "jf.db") } },
  } });
  vi.spyOn(kernel.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke").mockImplementation(async (operation) =>
    operation === "search" ? { candidates: [] } : operation === "revision" ? { revision: "fixture" } : { found: false });
  const control = await kernel.listen("127.0.0.1", 0);
  const jf = kernel.jellyfinAddress!;
  const emby = kernel.embyAddress!;

  const admin = await kernel.auth.createUser("jf-admin", "password-jf-admin-1", "admin");
  const viewer = await kernel.auth.createUser("jf-viewer", "password-jf-viewer-1", "viewer");
  const stranger = await kernel.auth.createUser("jf-stranger", "password-jf-stranger-1", "viewer");
  const response = await fetch(`${control}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "jf-admin", password: "password-jf-admin-1" }) });
  const cookie = (response.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).find((value) => value!.startsWith("tantalar_session=")) ?? "";
  const csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  const adminHeaders = { "content-type": "application/json", cookie: `${cookie}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf };

  const libraryIds: Record<string, string> = {};
  for (const [name, folder] of [["Films", "Movies"], ["Shows", "Shows"], ["Private", "Private"]] as const) {
    const created = await fetch(`${control}/api/v1/libraries`, { method: "POST", headers: adminHeaders,
      body: JSON.stringify({ name, rootPath: join(root, folder), kind: folder === "Shows" ? "series" : "movie" }) });
    libraryIds[name] = ((await created.json()) as { library: { id: string } }).library.id;
  }
  const rescan = async () => {
    for (const id of Object.values(libraryIds)) {
      const result = await (await fetch(`${control}/api/v1/libraries/${id}/rescan`, { method: "POST", headers: adminHeaders, body: "{}" })).json() as Json;
      expect(result.errors).toEqual([]);
    }
  };
  await rescan();
  // All three files are versions of one movie.
  const primary = await kernel.db.selectFrom("media_catalog").select("itemKey").where("path", "=", paths.mkv).executeTakeFirstOrThrow();
  await kernel.db.updateTable("media_catalog").set({ itemKey: primary.itemKey }).where("path", "in", [paths.mp4, paths.hidden]).execute();
  await rescan();

  const grant = async (names: string[]) => {
    const now = new Date().toISOString();
    const preferences = JSON.stringify({ libraryIds: names.map((name) => libraryIds[name]) });
    await kernel.db.insertInto("ui_preferences").values({ userId: `libaccess:${viewer}`, preferences, updatedAt: now })
      .onConflict((oc) => oc.column("userId").doUpdateSet({ preferences, updatedAt: now })).execute();
  };
  await grant(["Films", "Shows"]);

  const login = async (username: string, password: string, deviceId: string) => {
    const result = await fetch(`${jf}/Users/AuthenticateByName`, {
      method: "POST", headers: { authorization: DEVICE(deviceId), "content-type": "application/json" },
      body: JSON.stringify({ Username: username, Pw: password }),
    });
    expect(result.status).toBe(200);
    return ((await result.json()) as Json).AccessToken as string;
  };
  const tokens = {
    admin: await login("jf-admin", "password-jf-admin-1", "admin-device"),
    viewer: await login("jf-viewer", "password-jf-viewer-1", "viewer-device"),
    stranger: await login("jf-stranger", "password-jf-stranger-1", "stranger-device"),
  };

  const request: JellyfinFixture["request"] = async (path, token, init = {}) => {
    const result = await fetch(`${jf}${path}`, { ...init, headers: { ...(token ? { "x-emby-token": token } : {}), ...(init.headers ?? {}) } });
    const body = Buffer.from(await result.arrayBuffer());
    const text = body.toString("utf8");
    return { status: result.status, headers: result.headers, body, text, get json() { return (text ? JSON.parse(text) : null) as Json; } };
  };

  return {
    dir, root, kernel, control, jf, emby, adminHeaders, libraryIds, paths, rescan, grant, request,
    ids: { admin, viewer, stranger }, tokens,
  };
}

/** POST a JSON body to the Jellyfin listener. */
export const postJson = (fixture: JellyfinFixture, path: string, token: string | undefined, body: unknown, method = "POST") =>
  fixture.request(path, token, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
