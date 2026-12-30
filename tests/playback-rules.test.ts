/** Playback rules through the real serving plugin and the HTTP routes: positions, policy, access and idle sessions. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import { EventTypes, type LibraryEntry } from "@tantalar/contracts";
import { EventBus, rowToEnvelope, selectEvents } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { AuthService } from "../apps/server/src/auth.js";
import { parseFfprobeOutput } from "../apps/server/src/media-probe.js";
import { pickFeaturedSlides } from "../apps/web/src/media/items.js";
import { applyPlaylistsOp, EMPTY_PLAYLISTS, indexLibrary } from "../apps/web/src/media/lists.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const ID = "dev.tantalar.plugin.serving";
const CAP = "dev.tantalar.capability.serving";
/** What the web client sends for a common browser. */
const BROWSER = { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: ["srt", "vtt"] };
const DURATION = 6_000_000;
const manifest = { id: ID, version: "0.1.0", protocolVersion: 1, provides: [CAP],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node plugin.js" } };
const POLICY = {
  preferDirectPlay: true, localBitrateKbps: 20_000, remoteBitrateKbps: 8_000, maxConcurrentTranscodes: 2, hardwareAcceleration: "auto",
  defaultAudioLanguage: "und", defaultSubtitleLanguage: "und", subtitleMode: "manual", idleTimeoutMs: 60_000, transcodeCacheMaxBytes: 5 * 1024 ** 3,
};

let dir: string, mediaRoot: string, segments: string;
let db: Awaited<ReturnType<typeof openDatabase>>;
let supervisor: Supervisor;
let container: ServiceContainer;
let app: Awaited<ReturnType<typeof buildServer>>;
let headers: Record<string, string>;
let userId: string;
let grants: string[] = ["main"];
const invoke = (operation: string, payload: Record<string, unknown> = {}) => container.resolve(CAP).invoke(operation, payload) as Promise<any>;
const entry = (fileId: string, overrides: Partial<LibraryEntry> = {}) => invoke("register-entry", {
  fileId, itemKey: `item-${fileId}`, title: fileId, kind: "movie", libraryId: "main", container: "mp4", videoCodec: "h264", audioCodec: "aac",
  audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }], sizeBytes: 1000, height: 1080, quality: "1080p", bitrateKbps: 4000,
  // The kernel's catalogEntry always registers an empty list.
  subtitles: [], ...overrides,
});
const send = (method: "GET" | "POST", url: string, payload?: unknown) => app.inject({ method, url, headers, ...(payload ? { payload: payload as object } : {}) });
/** The ffprobe output of a film with English and Japanese audio and one English SubRip track. */
const detail = parseFfprobeOutput(JSON.stringify({ streams: [
  { index: 0, codec_type: "video", codec_name: "h264", disposition: { default: 1 } },
  { index: 1, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "jpn" }, disposition: { default: 1 } },
  { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "eng" }, disposition: { default: 0 } },
  { index: 3, codec_type: "subtitle", codec_name: "subrip", tags: { language: "eng" }, disposition: { default: 0, forced: 0 } },
], format: { duration: "6000" } })).detail;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-playback-rules-")));
  mediaRoot = join(dir, "media"); segments = join(dir, "segments");
  mkdirSync(mediaRoot); mkdirSync(segments);
  writeFileSync(join(mediaRoot, "film.mkv"), "media");
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  container = new ServiceContainer();
  for (const capability of manifest.requires) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
    restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
    healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
  // An encoder that always makes progress: a new finished segment every 200 ms.
  await supervisor.mount(manifest, { stateFile: join(dir, "state.json"), segmentsDir: segments, ffmpegCommand: process.execPath,
    ffmpegArgs: ["-e", `const fs=require("node:fs");fs.mkdirSync(process.argv[1],{recursive:true});let n=0;setInterval(()=>fs.writeFileSync(process.argv[1]+"/seg"+String(n++).padStart(5,"0")+".ts","x"),200)`, "{{sessionIdPlaceholder}}"] });
  const auth = new AuthService(db);
  userId = await auth.createUser("viewer", "password-viewer-1", "viewer");
  await invoke("set-viewer", { userId, libraries: ["main"] });
  app = await buildServer({ auth, db, bus: new EventBus(db), supervisor, container, ready: () => true,
    serving: provider => ({ invoke: provider, resolvePath: () => join(mediaRoot, "film.mkv"), mediaRoots: async () => [mediaRoot],
      probeDetail: () => detail, resolveLibraryAccess: async () => grants }) } as never);
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "password-viewer-1" } });
  headers = { cookie: login.cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; "), "x-csrf-token": login.json().csrfToken };
});
afterAll(async () => { await supervisor?.stopAll(); await app?.close(); await db?.destroy(); cleanupTempDirectories(); });

describe("playback policy languages", () => {
  const audioTracks = [{ streamIndex: 1, lang: "jpn", codec: "aac", default: true }, { streamIndex: 2, lang: "eng", codec: "aac" }];

  it("turns on the subtitle of the saved language with 'Prefer saved language'", async () => {
    await entry("policy-subtitle");
    await invoke("set-playback-policy", { ...POLICY, subtitleMode: "always", defaultSubtitleLanguage: "eng" });
    const listed = (await send("GET", "/api/v1/library/policy-subtitle/subtitles")).json().tracks;
    expect(listed).toEqual([expect.objectContaining({ lang: "eng", format: "vtt" })]);
    const { decision } = (await send("POST", "/api/v1/negotiate/policy-subtitle", BROWSER)).json();
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(decision.subtitleTrackId).toBe(listed[0].trackId);
  });

  it("keeps subtitles off when the viewer turned them off", async () => {
    await entry("policy-subtitle-off");
    await invoke("set-playback-policy", { ...POLICY, subtitleMode: "always", defaultSubtitleLanguage: "eng" });
    const { decision } = (await send("POST", "/api/v1/negotiate/policy-subtitle-off", { ...BROWSER, trackPreferences: { subtitle: null } })).json();
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(decision.subtitleTrackId).toBeUndefined();
  });

  it("turns on the subtitle of the saved language en of a file with an eng track", async () => {
    await entry("policy-subtitle-en");
    await invoke("set-playback-policy", { ...POLICY, subtitleMode: "always", defaultSubtitleLanguage: "en" });
    const { decision } = (await send("POST", "/api/v1/negotiate/policy-subtitle-en", BROWSER)).json();
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(decision.subtitleTrackId).toBeDefined();
  });

  it("turns on an uploaded subtitle of the saved language, and no other language", async () => {
    await entry("policy-uploaded");
    await invoke("set-playback-policy", { ...POLICY, subtitleMode: "always", defaultSubtitleLanguage: "de" });
    const decide = async () => {
      const { decision } = (await send("POST", "/api/v1/negotiate/policy-uploaded", BROWSER)).json();
      await invoke("close-session", { sessionId: decision.sessionId });
      return decision.subtitleTrackId;
    };
    const before = await decide();
    const { trackId } = (await send("POST", "/api/v1/library/policy-uploaded/subtitles", { lang: "ger", format: "srt", content: "1\n00:00:01,000 --> 00:00:02,000\nHallo\n" })).json();
    const after = await decide();
    await invoke("set-playback-policy", POLICY);
    expect([before, after]).toEqual([undefined, trackId]);
  });

  it.each(["eng", "en", "en-US"])("plays the saved audio language %s of a file with an English track", async language => {
    await entry(`policy-audio-${language}`, { audioTracks } as never);
    await invoke("set-playback-policy", { ...POLICY, defaultAudioLanguage: language });
    const { decision } = (await send("POST", `/api/v1/negotiate/policy-audio-${language}`, BROWSER)).json();
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(decision.audioLanguage).toBe("eng");
  });

  it.each([["ger", "deu"], ["de", "ger"], ["fr", "fre"], ["nor", "nob"], ["no", "nob"]])("plays the saved audio language %s of a file with a %s track", async (language, lang) => {
    await entry("policy-codes", { audioTracks: [audioTracks[0], { ...audioTracks[1], lang }] } as never);
    await invoke("set-playback-policy", { ...POLICY, defaultAudioLanguage: language });
    const { decision } = (await send("POST", "/api/v1/negotiate/policy-codes", BROWSER)).json();
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(decision.audioLanguage).toBe(lang);
  });
});

describe("library access", () => {
  it("refuses a subtitle for a file in a library that the viewer cannot see", async () => {
    await entry("hidden", { libraryId: "private" });
    expect((await send("GET", "/api/v1/library/hidden/subtitles")).statusCode).toBe(403);
    const added = await send("POST", "/api/v1/library/hidden/subtitles", { lang: "en", format: "srt", content: "1\n00:00:01,000 --> 00:00:09,000\nWritten by a viewer without access\n" });
    grants = ["private"];
    const seenByOthers = (await send("GET", "/api/v1/library/hidden/subtitles")).json().tracks.filter((track: { source: string }) => track.source === "external");
    grants = ["main"];
    await invoke("set-viewer", { userId, libraries: ["main"] });
    expect({ status: added.statusCode, seenByOthers }).toEqual({ status: 403, seenByOthers: [] });
  });
});

describe("a better copy that replaces the file of a title", () => {
  it.each([["film", "0193f5a2-0000-7000-8000-000000000001", "movie"], ["episode", "series-0193f5a2:S01E02", "series"]])("keeps the saved position of a %s", async (name, itemKey, kind) => {
    const oldFile = `${name}-720p`, newFile = `${name}-1080p`;
    await entry(oldFile, { itemKey, kind: kind as "movie" });
    await invoke("set-resume", { userId, fileId: oldFile, positionMs: 3_000_000, durationMs: DURATION });
    const continueWatching = async () => (await invoke("browse", { userId })).continueWatching.map((row: { fileId: string }) => row.fileId);
    expect(await continueWatching()).toContain(oldFile);
    // importCompletedDownload in kernel.ts: the new catalog row has a new file ID, then the old row goes.
    await entry(newFile, { itemKey, kind: kind as "movie" });
    await invoke("remove-entry", { fileId: oldFile });
    expect({ continueWatching: (await continueWatching()).includes(newFile), resume: (await invoke("resume-point", { userId, fileId: newFile })).resumePoint?.positionMs })
      .toEqual({ continueWatching: true, resume: 3_000_000 });
  });

  it("keeps the newer position when both files have one, for each person", async () => {
    const itemKey = "series-0193f5a2:S01E03";
    await invoke("set-viewer", { userId: "second", libraries: ["main"] });
    await entry("both-old", { itemKey, kind: "series" });
    await entry("both-new", { itemKey, kind: "series" });
    await invoke("set-resume", { userId, fileId: "both-old", positionMs: 3_000_000, durationMs: DURATION });
    await invoke("set-resume", { userId: "second", fileId: "both-old", positionMs: 2_000_000, durationMs: DURATION });
    await new Promise(done => setTimeout(done, 5));
    await invoke("set-resume", { userId, fileId: "both-new", positionMs: 1_000_000, durationMs: DURATION });
    await invoke("remove-entry", { fileId: "both-old" });
    const position = async (viewer: string) => (await invoke("resume-point", { userId: viewer, fileId: "both-new" })).resumePoint?.positionMs;
    expect([await position(userId), await position("second")]).toEqual([1_000_000, 2_000_000]);
  });

  it("never moves a position to another title", async () => {
    await entry("gone", { itemKey: "series-0193f5a2:S02E01", kind: "series" });
    await entry("next", { itemKey: "series-0193f5a2:S02E02", kind: "series" });
    await invoke("set-resume", { userId, fileId: "gone", positionMs: 3_000_000, durationMs: DURATION });
    await invoke("remove-entry", { fileId: "gone" });
    expect((await invoke("resume-point", { userId, fileId: "next" })).resumePoint).toBeNull();
  });
});

it("plays the next episode of a show in Favourites, as the page of the show does", async () => {
  const show = "series-0193f5a2-0000-7000-8000-00000000fa01";
  for (const number of [1, 2, 3]) await entry(`fav-e${number}`, { itemKey: `${show}:S01E0${number}`, kind: "series", title: "Saved Show" });
  // The heart was set on the first episode, before the person watched it.
  const saved = { key: `series:${show}`, fileId: "fav-e1", title: "Saved Show" };
  const plays = async () => {
    const answer = (await send("GET", `/api/v1/library?${new URLSearchParams({ lookup: "1", file: saved.fileId, key: saved.key })}`)).json();
    const item = indexLibrary(answer.items).favourite(saved)!;
    // A playlist saves the file and the key of the episode, so both name one episode.
    const { doc } = applyPlaylistsOp(EMPTY_PLAYLISTS, { type: "create", id: "p1", name: "Tonight", item });
    expect(doc.playlists[0]!.entries).toMatchObject([{ fileId: item.fileId, itemKey: `${show}:S01E0${item.fileId.at(-1)}` }]);
    return item.fileId;
  };
  const seriesPage = async () => (await send("GET", "/api/v1/library?explorer=1&group=series&search=Saved%20Show")).json().items.map((row: { fileId: string }) => row.fileId);
  expect(await plays()).toBe("fav-e1");
  await send("POST", "/api/v1/library/fav-e1/watched", { watched: true });
  expect(await seriesPage()).toEqual(["fav-e2"]);
  expect(await plays()).toBe("fav-e2");
  await send("POST", "/api/v1/library/fav-e2/watched", { watched: true });
  await send("POST", "/api/v1/library/fav-e3/watched", { watched: true });
  // A watched show starts again.
  expect([await seriesPage(), await plays()]).toEqual([["fav-e1"], "fav-e1"]);
});

it("continues a finished episode on Home without inventing progress or repeating the series", async () => {
  const viewer = "river-viewer";
  const libraryId = "river";
  const home = () => invoke("browse", { userId: viewer, view: "home", limit: 1 });
  const play = (fileId: string, positionMs: number) => invoke("set-resume", {
    userId: viewer, fileId, positionMs, durationMs: DURATION, allowRewind: true,
  });
  await invoke("set-viewer", { userId: viewer, libraries: [libraryId] });
  await entry("river-film", { libraryId });
  for (const key of ["S02E02", "S01E08", "S00E01", "S02E01", "S01E07-E08", "S01E04"]) {
    await entry(key, { itemKey: `series-river:${key}`, kind: "series", title: "River", libraryId });
  }
  await entry("hidden-episode", { itemKey: "series-river:S01E09", kind: "series", libraryId: "private" });
  expect((await home()).continueWatching).toEqual([]);
  await play("river-film", DURATION);
  await play("S00E01", DURATION);
  expect((await home()).continueWatching).toEqual([]);
  await play("S01E07-E08", DURATION * 0.94);
  expect((await home()).continueWatching).toEqual([{ fileId: "S01E07-E08", positionMs: DURATION * 0.94, durationMs: DURATION }]);
  await play("S01E07-E08", DURATION * 0.95);
  const after = await home();
  expect(after.continueWatching).toMatchObject([{ fileId: "S02E01", nextEpisode: "S02E01", positionMs: 0 }]);
  expect(after.items).toContainEqual(expect.objectContaining({ fileId: "S02E01", watched: false }));
  expect((await invoke("resume-point", { userId: viewer, fileId: "S02E01" })).resumePoint).toBeNull();
  await invoke("set-viewer", { userId: "river-guest", libraries: [libraryId] });
  expect((await invoke("browse", { userId: "river-guest", view: "home" })).continueWatching).toEqual([]);
  await play("S02E01", 0); // Remove from Continue watching.
  expect((await home()).continueWatching).toEqual([]);
  const starts = async () => (await selectEvents(db).where("type", "=", EventTypes.PlaybackStarted).execute())
    .map(rowToEnvelope).filter(event => event.payload["userId"] === viewer && event.payload["fileId"] === "S02E01");
  expect(await starts()).toHaveLength(0);
  await play("S02E01", 90_000);
  expect(await starts()).toHaveLength(1);
  expect((await home()).continueWatching).toEqual([{ fileId: "S02E01", positionMs: 90_000, durationMs: DURATION }]);
  await invoke("set-watched", { userId: viewer, fileId: "S02E01", watched: true });
  expect((await home()).continueWatching).toMatchObject([{ fileId: "S02E02", nextEpisode: "S02E02" }]);
  await play("S02E02", DURATION);
  expect((await home()).continueWatching).toEqual([]);
});

it("keeps a suggestion until the viewer removes it, including from another copy of that episode", async () => {
  const userId = "harbour-viewer";
  const home = async () => (await invoke("browse", { userId, view: "home" })).continueWatching;
  const save = (fileId: string, positionMs: number, allowRewind = false) =>
    invoke("set-resume", { userId, fileId, positionMs, durationMs: DURATION, allowRewind });
  await invoke("set-viewer", { userId, libraries: ["harbour"] });
  for (const [fileId, key] of [["first", "S01E01"], ["second-a", "S01E02"], ["second-b", "S01E02"]] as const)
    await entry(fileId, { libraryId: "harbour", itemKey: `series-harbour:${key}`, kind: "series" });
  await save("first", DURATION);
  await save("second-a", 0); // Closing before the first frame is not a dismissal.
  expect(await home()).toMatchObject([{ fileId: "second-a", nextEpisode: "S01E02" }]);
  expect((await invoke("history", { userId, fileId: "second-a" })).history).toEqual([]);
  await save("second-b", 90_000);
  expect(await home()).toMatchObject([{ fileId: "second-b", positionMs: 90_000 }]);
  await save("second-b", 0, true);
  expect(await home()).toEqual([]);
  await save("second-b", 0);
  expect(await home()).toEqual([]);
});

it("plays the next episode of the show in the large picture on Home", async () => {
  const show = "series-0193f5a2-0000-7000-8000-00000000fa02";
  const homeUser = "home-viewer";
  await invoke("set-viewer", { userId: homeUser, libraries: ["home-only"] });
  // The scan does not find the files in the order of the episodes. S00 holds the specials.
  for (const key of ["S01E02", "S00E01", "S02E01", "S01E10", "S01E01"]) await entry(`home-${key}`, { itemKey: `${show}:${key}`, kind: "series", title: "Home Show", libraryId: "home-only" });
  const plays = async () => {
    const home = await invoke("browse", { userId: homeUser, view: "home", limit: 12 });
    return pickFeaturedSlides(home.items, home.continueWatching)[0]!.item.fileId;
  };
  const played = [await plays()];
  for (const key of ["S01E01", "S01E02", "S01E10", "S02E01", "S00E01"]) {
    await invoke("set-watched", { userId: homeUser, fileId: `home-${key}`, watched: true });
    played.push(await plays());
  }
  expect(played).toEqual(["home-S01E01", "home-S01E02", "home-S01E10", "home-S02E01", "home-S00E01", "home-S01E01"]);
});

describe("remote bitrate ceiling", () => {
  // A ceiling limits direct play after an administrator changed it.
  beforeAll(async () => {
    await invoke("set-playback-policy", { ...POLICY, remoteBitrateKbps: 7_000 });
    await invoke("set-playback-policy", POLICY);
  });

  it("does not send a file above the ceiling directly to a remote viewer", async () => {
    await entry("large", { bitrateKbps: 25_000 });
    await invoke("set-playback-policy", { ...POLICY, remoteBitrateKbps: 4_000 });
    const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/large", headers, payload: BROWSER, remoteAddress: "203.0.113.9" });
    const { decision } = response.json();
    const session = (await invoke("playback-sessions")).sessions.find((row: { sessionId: string }) => row.sessionId === decision.sessionId);
    await invoke("close-session", { sessionId: decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    expect(session.network).toBe("remote");
    expect({ mode: decision.mode, ceiling: session.maxBitrateKbps }).toEqual({ mode: "hls", ceiling: 4_000 });
  });

  it.each([
    ["at home", "192.168.1.20", "local"], ["at home over IPv6", "fd12:3456:789a::20", "local"],
    ["on Tailscale", "100.101.102.103", "remote"], ["on Tailscale over IPv6", "fd7a:115c:a1e0::1234:5678", "remote"],
  ])("counts a web viewer %s in the right network", async (_name, remoteAddress, network) => {
    await entry("addressed");
    const { decision } = (await app.inject({ method: "POST", url: "/api/v1/negotiate/addressed", headers, payload: BROWSER, remoteAddress })).json();
    const session = (await invoke("playback-sessions")).sessions.find((row: { sessionId: string }) => row.sessionId === decision.sessionId);
    await invoke("close-session", { sessionId: decision.sessionId });
    expect(session.network).toBe(network);
  });

  // An unregistered reverse proxy has a private address. It adds the address of its visitor, which can be another proxy.
  it.each([
    ["an internet visitor", { "x-forwarded-for": "203.0.113.9" }, "remote"],
    ["an internet visitor who invents a home address", { "x-forwarded-for": "192.168.1.20, 203.0.113.9" }, "remote"],
    ["an internet visitor through another proxy", { "x-forwarded-for": "203.0.113.9, 172.18.0.3" }, "remote"],
    ["an internet visitor through another proxy with X-Real-IP", { "x-forwarded-for": "203.0.113.9, 172.18.0.3", "x-real-ip": "172.18.0.3" }, "remote"],
    ["an internet visitor through another proxy in Forwarded", { forwarded: "for=203.0.113.9, for=172.18.0.3" }, "remote"],
    ["a visitor that the last proxy does not name in Forwarded", { forwarded: "for=10.0.0.1, by=203.0.113.43" }, "remote"],
    ["an internet visitor over IPv6", { "x-forwarded-for": "2001:db8::9" }, "remote"],
    ["a visitor with a port in the entry", { "x-forwarded-for": "203.0.113.9:4711" }, "remote"],
    ["a Tailscale visitor", { "x-forwarded-for": "100.101.102.103" }, "remote"],
    ["an internet visitor in Forwarded", { forwarded: 'for=192.168.1.20, for="[2001:db8::9]:4711";proto=https' }, "remote"],
    ["a hidden visitor in Forwarded", { forwarded: "for=_hidden" }, "remote"],
    ["an internet visitor in X-Real-IP", { "x-real-ip": "203.0.113.9" }, "remote"],
    ["an internet visitor who invents another header", { "x-forwarded-for": "192.168.1.20", "x-real-ip": "203.0.113.9" }, "remote"],
    ["a visitor at home", { "x-forwarded-for": "192.168.1.20" }, "local"],
    ["a visitor at home through another proxy", { "x-forwarded-for": "192.168.1.20, 172.18.0.3", "x-real-ip": "172.18.0.3", forwarded: "for=192.168.1.20;proto=https, for=172.18.0.3" }, "local"],
    ["a visitor at home with a port", { "x-forwarded-for": "192.168.1.20:4711" }, "local"],
    ["a visitor at home over IPv6", { forwarded: 'proto=https;For="[FD12:3456:789a::20]:4711"' }, "local"],
    ["a visitor without an address", { "x-forwarded-for": "", forwarded: "proto=https" }, "local"],
  ])("gives %s of an unregistered proxy the right limits", async (_name, forwarded, network) => {
    await entry("proxied");
    const { decision } = (await app.inject({ method: "POST", url: "/api/v1/negotiate/proxied", headers: { ...headers, ...forwarded }, payload: BROWSER, remoteAddress: "172.18.0.4" })).json();
    const session = (await invoke("playback-sessions")).sessions.find((row: { sessionId: string }) => row.sessionId === decision.sessionId);
    await invoke("close-session", { sessionId: decision.sessionId });
    expect(session.network).toBe(network);
  });

  it("never gives home limits for a header of an internet address", async () => {
    await entry("invented");
    const { decision } = (await app.inject({ method: "POST", url: "/api/v1/negotiate/invented", payload: BROWSER, remoteAddress: "203.0.113.9",
      headers: { ...headers, "x-forwarded-for": "192.168.1.20", forwarded: "for=192.168.1.20", "x-real-ip": "192.168.1.20" } })).json();
    const session = (await invoke("playback-sessions")).sessions.find((row: { sessionId: string }) => row.sessionId === decision.sessionId);
    await invoke("close-session", { sessionId: decision.sessionId });
    expect(session.network).toBe("remote");
  });

  const decide = async (fileId: string, policy: object, body: object, remoteAddress = "203.0.113.9") => {
    await invoke("set-playback-policy", { ...POLICY, ...policy });
    const answer = (await app.inject({ method: "POST", url: `/api/v1/negotiate/${fileId}`, headers, payload: { ...BROWSER, ...body }, remoteAddress })).json();
    await invoke("close-session", { sessionId: answer.decision.sessionId });
    await invoke("set-playback-policy", POLICY);
    return answer;
  };

  it("applies the local ceiling in the home network, and sends a file below it directly", async () => {
    await entry("local-large", { bitrateKbps: 25_000 });
    const mode = async (localBitrateKbps: number) => (await decide("local-large", { localBitrateKbps }, {}, "127.0.0.1")).decision.mode;
    expect([await mode(10_000), await mode(40_000)]).toEqual(["hls", "direct"]);
  });

  it("applies the ceiling when the viewer chose Direct play, and names the reason", async () => {
    await entry("chosen-direct", { bitrateKbps: 25_000 });
    const { decision } = await decide("chosen-direct", {}, { playback: { mode: "direct" } });
    expect(decision).toMatchObject({ mode: "hls", reason: expect.stringContaining("8000 kbps") });
  });

  it("shows the same decision in the compatibility check", async () => {
    await entry("checked", { bitrateKbps: 25_000 });
    await invoke("set-playback-policy", POLICY);
    const check = (network: string) => invoke("preview-decision", { fileId: "checked", capabilities: BROWSER, network });
    expect((await check("remote")).mode).toBe("hls");
  });

  it("chooses the version that plays directly below the ceiling", async () => {
    const itemKey = "movie-two-versions";
    await entry("version-large", { itemKey, versionId: "large", bitrateKbps: 25_000, height: 1080 });
    await entry("version-small", { itemKey, versionId: "small", bitrateKbps: 3_000, height: 720 });
    const answer = await decide("version-large", {}, {});
    expect({ versionId: answer.versionId, mode: answer.decision.mode }).toEqual({ versionId: "small", mode: "direct" });
  });
});

describe("a converted session without client requests", () => {
  it("stays open for the idle time that the administrator set while the encoder works", async () => {
    await entry("paused", { container: "mkv" });
    await invoke("set-playback-policy", { ...POLICY, idleTimeoutMs: 3_600_000 });
    await invoke("configure", { hangTimeoutMs: 1_500 });
    const { decision } = (await send("POST", "/api/v1/negotiate/paused", BROWSER)).json();
    expect(decision.mode).toBe("hls");
    await invoke("start-worker", { sessionId: decision.sessionId });
    const output = join(segments, decision.sessionId);
    await expect.poll(() => existsSync(output) && readdirSync(output).length > 5, { timeout: 10_000 }).toBe(true);
    await new Promise(done => setTimeout(done, 6_000));
    const state = await invoke("session-state", { sessionId: decision.sessionId });
    await invoke("close-session", { sessionId: decision.sessionId }).catch(() => undefined);
    await invoke("configure", { hangTimeoutMs: 15_000 });
    await invoke("set-playback-policy", POLICY);
    expect({ closed: state.closed, closeReason: state.closeReason ?? undefined }).toEqual({ closed: false, closeReason: undefined });
  }, 60_000);
});

it("does not find a title of the library by its kind or by the code of its library", async () => {
  await entry("kind-search", { title: "Arrival" });
  const total = async (search: string) => (await send("GET", `/api/v1/library?explorer=1&kind=movie&search=${search}`)).json().total;
  expect([await total("arrival"), await total("mov"), await total("main")]).toEqual([1, 0, 0]);
});
