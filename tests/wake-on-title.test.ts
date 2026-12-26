/**
 * The title page asks the server to wake the disk of the file that Play would start:
 * the real serving routes and the real plugin, with a disk that answers when the test says so.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import type { FastifyInstance } from "fastify";
import { migrate, openDatabase } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});

const Fastify = createRequire(resolve("apps/server/package.json"))("fastify") as () => FastifyInstance;
const dir = mkdtempSync(join(tmpdir(), "tantalar-wake-title-"));
const media = join(dir, "media");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const invoke = (operation: string, payload: Record<string, unknown> = {}) =>
  container.resolve("dev.tantalar.capability.serving").invoke(operation, payload) as Promise<Record<string, any>>;

const caps = { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: ["srt"] };
const file = (fileId: string) => join(media, `${fileId}.mp4`);
const woken: string[] = [];
const prepared: string[] = [];
const resolved: string[] = [];
/** The disk answers at once, or when the test calls the functions in `asleep`. */
let sleeping = false;
const asleep: Array<() => void> = [];
let signedIn = true;
const otherLibrary = join(dir, "other");
let roots = [otherLibrary, media];
const app = Fastify();

const register = (fileId: string, extra: Record<string, unknown> = {}) => {
  writeFileSync(file(fileId), "film");
  return invoke("register-entry", { fileId, itemKey: fileId, title: fileId, kind: "movie", libraryId: "main", versionId: fileId,
    container: "mp4", videoCodec: "h264", audioCodec: "aac", audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }],
    sizeBytes: 1000, height: 1080, bitrateKbps: 5000, subtitles: [], ...extra });
};
const wake = (fileId: string, body: Record<string, unknown> = caps) =>
  app.inject({ method: "POST", url: `/api/v1/library/${encodeURIComponent(fileId)}/wake`, payload: body });
/** The file that Play starts now. */
const played = async (fileId: string, body: Record<string, unknown> = caps) => {
  const response = await app.inject({ method: "POST", url: `/api/v1/negotiate/${fileId}`, payload: body });
  expect(response.statusCode, response.body).toBe(200);
  const { decision, fileId: chosen } = response.json();
  await invoke("close-session", { sessionId: decision.sessionId });
  return chosen ?? fileId;
};
/** Time enough for a read that must not come. */
const settle = () => new Promise(done => setTimeout(done, 100));

beforeAll(async () => {
  await migrate(db);
  mkdirSync(media);
  mkdirSync(otherLibrary);
  for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"])
    container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1,
    provides: ["dev.tantalar.capability.serving"], requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [], entry: { command: "node plugin.js" } }, { stateFile: join(dir, "state.json") });
  registerServingRoutes(app, {
    invoke,
    requireAuth: async (_request: unknown, reply: any) => {
      if (signedIn) return { kind: "session", scopes: [], userId: "viewer", role: "viewer" };
      await reply.code(401).send({ error: "sign in" });
      return null;
    },
    resolveLibraryAccess: async () => ["main"],
    prepareProbe: async (fileId: string) => { prepared.push(fileId); return true; },
    resolvePath: (fileId: string) => { resolved.push(fileId); return file(fileId); },
    mediaRoots: () => roots,
    wakeDisk: (path: string) => {
      woken.push(path);
      return sleeping ? new Promise<void>(done => { asleep.push(done); }) : Promise.resolve();
    },
  } as never);
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
  await register("uhd", { itemKey: "film", height: 2160, bitrateKbps: 20_000, videoCodec: "hevc" });
  await register("hd", { itemKey: "film" });
  await register("sd", { itemKey: "film", height: 480 });
  await register("private", { libraryId: "private" });
  for (const n of [1, 2, 3]) await register(`e${n}`, { kind: "series", itemKey: `show:S01E0${n}`, seasonNumber: 1, episodeNumber: n });
});
beforeEach(async () => {
  sleeping = false;
  for (const answer of asleep.splice(0)) answer();
  await settle();
  signedIn = true;
  roots = [otherLibrary, media];
  vi.mocked(realpath).mockClear();
  for (const list of [woken, prepared, resolved]) list.length = 0;
});
afterAll(async () => { await app.close(); await supervisor.stopAll(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

describe("waking the disk from the title page", () => {
  it.each([
    ["the version that plays directly, when the opened one does not", "uhd", caps, "hd"],
    ["the opened version", "sd", caps, "sd"],
    ["the opened version, when this browser plays it", "uhd", { ...caps, canPlayVideo: ["h264", "hevc"] }, "uhd"],
    ["the cheapest version to convert, when none plays directly", "sd", { ...caps, canPlayContainers: [], playback: { height: 360 } }, "hd"],
  ])("reads only %s", async (_name, opened, body, expected) => {
    const answer = await wake(opened, body);
    expect([answer.statusCode, answer.body]).toEqual([204, ""]);
    await vi.waitFor(() => expect(woken).toEqual([file(expected)]));
    await settle();
    expect(woken).toHaveLength(1);
    // A check of the media facts can read the disk of each version.
    expect(prepared).toEqual([]);
    expect(await played(opened, body)).toBe(expected);
  });

  it("reads only the episode of the page, not the one before or after it", async () => {
    await invoke("set-watched", { userId: "viewer", fileId: "e1", watched: true });
    await wake("e2");
    await vi.waitFor(() => expect(woken).toEqual([file("e2")]));
    await settle();
    expect(woken).toHaveLength(1);
    expect(await played("e2")).toBe("e2");
  });

  it("opens no playback session", async () => {
    await wake("hd");
    await vi.waitFor(() => expect(woken).toHaveLength(1));
    expect((await invoke("playback-sessions")).sessions.filter((row: { state: string }) => row.state !== "ended")).toEqual([]);
  });

  it("reads nothing without access, and gives the same answer as for a file that does not exist", async () => {
    const [visible, hidden, unknown, broken] = [await wake("hd"), await wake("private"), await wake("unknown"), await wake("hd", { canPlayVideo: 1 })];
    for (const answer of [hidden, unknown, broken]) expect([answer.statusCode, answer.body]).toEqual([visible.statusCode, visible.body]);
    await settle();
    expect(woken).not.toContain(file("private"));
    expect(resolved).not.toContain("private");
    signedIn = false;
    woken.length = 0;
    expect((await wake("hd")).statusCode).toBe(401);
    await settle();
    expect(woken).toEqual([]);
  });

  it("reads nothing outside the library folders", async () => {
    await register("escape");
    rmSync(file("escape"));
    writeFileSync(join(dir, "secret"), "secret");
    symlinkSync(join(dir, "secret"), file("escape"));
    expect((await wake("escape")).statusCode).toBe(204);
    await vi.waitFor(() => expect(resolved).toEqual(["escape"]));
    await settle();
    expect(woken).toEqual([]);
  });

  it("does not touch the folder of another library, which can be on another disk", async () => {
    await wake("hd");
    await vi.waitFor(() => expect(woken).toEqual([file("hd")]));
    expect(vi.mocked(realpath).mock.calls.map(([path]) => path)).toEqual([file("hd"), media]);
  });

  it("also finds a file below a library folder that is a link", async () => {
    symlinkSync(media, join(dir, "link"));
    roots = [otherLibrary, join(dir, "link")];
    await wake("hd");
    await vi.waitFor(() => expect(woken).toEqual([file("hd")]));
  });

  it("reads nothing for Home, a list, a search or the other requests of a title page", async () => {
    for (const url of ["/api/v1/library?view=home", "/api/v1/library?kind=movie&page=1&pageSize=60", "/api/v1/library?kind=movie&page=1&search=film",
      "/api/v1/library?file=hd", "/api/v1/library?seriesOf=e1", "/api/v1/library/hd/versions", "/api/v1/library/hd/resume"])
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(200);
    await settle();
    expect(woken).toEqual([]);
  });

  it("answers while the disk still sleeps, and keeps at most two reads open", async () => {
    sleeping = true;
    for (let i = 0; i < 5; i++) for (const fileId of ["hd", "e1", "e2", "e3"]) expect((await wake(fileId)).statusCode).toBe(204);
    await settle();
    // The second open of a film that is already waking adds no read.
    expect(woken).toEqual([file("hd"), file("e1")]);
    expect((await app.inject({ method: "GET", url: "/api/v1/library?file=hd" })).statusCode).toBe(200);
    asleep.shift()!();
    await settle();
    await wake("e3");
    await vi.waitFor(() => expect(woken).toEqual([file("hd"), file("e1"), file("e3")]));
  });
});
