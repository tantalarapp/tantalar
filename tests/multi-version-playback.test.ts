import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, openDatabase } from "@tantalar/db";
import type { LibraryEntry, PlaybackNegotiation, BrowserCapabilities } from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { VersionProfiles } from "../apps/server/src/version-profiles.js";
import { defaultQualityConfiguration } from "../apps/server/src/quality-settings.js";
import { DEFAULT_HLS_FFMPEG_ARGS } from "../apps/server/src/kernel.js";
import { AuthService } from "../apps/server/src/auth.js";

const ID = "dev.tantalar.plugin.serving";
const CAP = "dev.tantalar.capability.serving";
const caps = { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: ["srt"] };
const dir = mkdtempSync(join(tmpdir(), "tantalar-version-playback-"));
const stateFile = join(dir, "state.json");
const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
const container = new ServiceContainer();
const supervisor = new Supervisor({ bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000),
  restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10000, maxRestartsInWindow: 5 },
  healthIntervalMs: 500, resolveEntry: () => ({ command: process.execPath, args: [resolve("plugins/serving/dist/plugin.js")] }) });
const manifest = { id: ID, version: "0.1.0", protocolVersion: 1, provides: [CAP],
  requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node plugin.js" } };
const invoke = (operation: string, payload: Record<string, unknown> = {}) => container.resolve(CAP).invoke(operation, payload);
const entry = (fileId: string, height: number, overrides: Partial<LibraryEntry> = {}) => invoke("register-entry", {
  fileId, itemKey: "movie", versionId: fileId, versionName: fileId.toUpperCase(), title: "Fixture movie", kind: "movie", libraryId: "main",
  container: "mp4", videoCodec: "h264", audioCodec: "aac", audioTracks: [{ streamIndex: 1, lang: "eng", codec: "aac", default: true }],
  sizeBytes: height * 1000, height, quality: `${height}p`, bitrateKbps: height * 10, subtitles: [], ...overrides,
});
async function negotiate(capabilities: BrowserCapabilities = caps, extra: Record<string, unknown> = {}): Promise<PlaybackNegotiation> {
  const result = await invoke("negotiate", { userId: "viewer", fileId: "hd", capabilities, ...extra }) as unknown as PlaybackNegotiation;
  await invoke("close-session", { sessionId: result.decision.sessionId });
  return result;
}
/** Catalog paths below the library folder, by file. */
const paths: Record<string, string> = {};
/** Known video formats, by file. */
const codecs = new Map<string, "hevc" | "h264">();
let app: Awaited<ReturnType<typeof buildServer>>;
let cookie: string;
let csrf: string;
beforeAll(async () => {
  await migrate(db);
  await new VersionProfiles(db).save({ name: "Standard HD", qualityProfile: defaultQualityConfiguration().profiles[1]! }, "hd");
  await new VersionProfiles(db).save({ name: "Ultra HD", qualityProfile: defaultQualityConfiguration().profiles[2]! }, "uhd");
  for (const capability of manifest.requires) container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
  await supervisor.mount(manifest, { stateFile, ffmpegArgs: DEFAULT_HLS_FFMPEG_ARGS });
  await entry("hd", 1080);
  await entry("uhd", 2160);
  await entry("private", 4320, { libraryId: "private" });
  await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
  const auth = new AuthService(db);
  await auth.createUser("viewer", "password-viewer-1", "viewer");
  app = await buildServer({ auth, db, bus: new EventBus(db), supervisor, container, ready: () => true,
    serving: provider => ({ invoke: provider, resolvePath: () => null, mediaRoots: [],
      resolveLibraryAccess: async () => ["main"], versionNames: async () => ({ hd: "Standard HD", uhd: "Ultra HD" }),
      videoCodecs: async ids => new Map(ids.flatMap(id => codecs.has(id) ? [[id, codecs.get(id)!] as const] : [])),
      seriesFiles: async ids => new Map(ids.flatMap(id => paths[id] ? [[id, { libraryId: "main", relativePath: paths[id] }]] : [])) }) });
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "password-viewer-1" } });
  cookie = login.cookies.map(c => `${c.name}=${c.value}`).join("; ");
  csrf = login.json().csrfToken;
});
afterAll(async () => { await supervisor.stopAll(); await app?.close(); await db.destroy(); rmSync(dir, { recursive: true, force: true }); });

describe("movie version playback", () => {
  it("negotiates an HLS start offset in title milliseconds", async () => {
    await entry("hd", 1080, { durationMs: 600_000 });
    try {
      const result = await negotiate({ ...caps, canPlayContainers: [] }, { versionId: "hd", startPositionMs: 123_456 });
      expect(result.decision).toMatchObject({ mode: "hls", streamOffsetMs: 123_456, durationMs: 600_000 });
      const headers = { cookie, "x-csrf-token": csrf };
      for (const [url, payload] of [
        ["/api/v1/negotiate/hd?versionId=hd", { ...caps, canPlayContainers: [], startPositionMs: 123_456 }],
        ["/api/v1/transcode-session", { fileId: "hd", startPositionMs: 123_456 }],
      ] as const) {
        const response = await app.inject({ method: "POST", url, headers, payload });
        expect(response.statusCode).toBe(200);
        const decision = response.json().decision ?? response.json();
        expect(decision).toMatchObject({ mode: "hls", streamOffsetMs: 123_456, durationMs: 600_000 });
        await invoke("close-session", { sessionId: decision.sessionId });
      }
    } finally { await entry("hd", 1080); }
  });
  it("opens a shorter version when shared resume belongs to a longer cut", async () => {
    await entry("cut-short", 1080, { itemKey: "cuts", durationMs: 7_200_000 });
    await entry("cut-long", 2160, { itemKey: "cuts", durationMs: 8_400_000 });
    try {
      await invoke("set-resume", { userId: "viewer", fileId: "cut-long", positionMs: 7_800_000, durationMs: 8_400_000 });
      expect(await invoke("resume-point", { userId: "viewer", fileId: "cut-short" })).toMatchObject({ resumePoint: { positionMs: 7_800_000 } });
      const direct = await negotiate({ ...caps, maxVideoHeight: 1080 }, { fileId: "cut-long", startPositionMs: 7_800_000 });
      expect(direct).toMatchObject({ fileId: "cut-short", decision: { mode: "direct" } });
      const switched = await negotiate({ ...caps, canPlayContainers: [] }, { fileId: "cut-long", versionId: "cut-short", startPositionMs: 7_800_000 });
      expect(switched.decision).toMatchObject({ mode: "hls", streamOffsetMs: 0, durationMs: 7_200_000 });
      const rounding = await negotiate(caps, { fileId: "cut-short", versionId: "cut-short", startPositionMs: 7_200_004 });
      expect(rounding.decision.mode).toBe("direct");
    } finally {
      await invoke("remove-entry", { fileId: "cut-short" });
      await invoke("remove-entry", { fileId: "cut-long" });
    }
  });
  it("starts the version of the card that was opened, also below the highest quality", async () => {
    const hd = await negotiate(caps, { fileId: "hd" });
    expect(hd).toMatchObject({ fileId: "hd", versionId: "hd", decision: { mode: "direct" } });
    expect(hd.selectionReason).toMatch(/^Selected by/);
    expect(await negotiate(caps, { fileId: "uhd" })).toMatchObject({ fileId: "uhd", versionId: "uhd", decision: { mode: "direct" } });
  });
  it("starts the best version when a card for the whole film was opened", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/hd", headers: { cookie, "x-csrf-token": csrf }, payload: { ...caps, anyVersion: true } });
    expect(response.json()).toMatchObject({ fileId: "uhd", versionId: "uhd", decision: { mode: "direct" } });
  });
  it("converts the opened 4K version when no version plays directly", async () => {
    expect(await negotiate({ ...caps, canPlayVideo: [] }, { fileId: "uhd" })).toMatchObject({ fileId: "uhd", decision: { mode: "hls" } });
  });
  it("plays a compatible version directly when the opened 4K version needs conversion", async () => {
    await entry("uhd", 2160, { videoCodec: "hevc" });
    try { expect(await negotiate(caps, { fileId: "uhd" })).toMatchObject({ fileId: "hd", decision: { mode: "direct" } }); }
    finally { await entry("uhd", 2160); }
  });
  it("lists the highest-quality direct-play version first and filters inaccessible libraries", async () => {
    const result = await negotiate(caps, { fileId: "uhd" });
    expect(result).toMatchObject({ fileId: "uhd", versionId: "uhd", decision: { mode: "direct" } });
    expect(result.versions).toEqual([
      { id: "uhd", fileId: "uhd", profileName: "UHD", quality: "2160p", directPlay: true },
      { id: "hd", fileId: "hd", profileName: "HD", quality: "1080p", directPlay: true },
    ]);
  });
  it("adds the known video format to each version and keeps the raw playback values", async () => {
    codecs.set("uhd", "hevc");
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/uhd", headers: { cookie, "x-csrf-token": csrf }, payload: caps });
      expect(response.json().versions).toMatchObject([{ fileId: "uhd", videoCodec: "hevc" }, { fileId: "hd" }]);
      expect(response.json().versions[1]).not.toHaveProperty("videoCodec");
      expect(response.json().mediaInfo.videoCodec).toBe("h264");
      await invoke("close-session", { sessionId: response.json().decision.sessionId });
    } finally { codecs.clear(); }
  });
  it("lists a copy in another library too, and plays the best file for a version without a chosen file", async () => {
    await entry("hd-copy", 720, { versionId: "hd", versionName: "HD", libraryId: "second" });
    await invoke("set-viewer", { userId: "viewer", libraries: ["main", "second"] });
    try {
      const result = await negotiate(caps, { fileId: "hd-copy", versionId: "hd" });
      expect(result.fileId).toBe("hd");
      expect(result.versions).toEqual([
        { id: "uhd", fileId: "uhd", profileName: "UHD", quality: "2160p", directPlay: true },
        { id: "hd", fileId: "hd", profileName: "HD", quality: "1080p", directPlay: true },
        { id: "hd-copy", fileId: "hd-copy", profileName: "HD", quality: "720p", directPlay: true },
      ]);
    } finally {
      await invoke("remove-entry", { fileId: "hd-copy" });
      await invoke("set-viewer", { userId: "viewer", libraries: ["main"] });
    }
  });
  describe("two files of the same version", () => {
    const copy = (fileId: string, path: string, overrides: Partial<LibraryEntry> = {}) => {
      paths[fileId] = path;
      return entry(fileId, 1080, { itemKey: "copies", versionId: "default", versionName: undefined, ...overrides });
    };
    const open = async (query = "", payload: Record<string, unknown> = {}) => {
      const response = await app.inject({ method: "POST", url: `/api/v1/negotiate/copy-a${query}`, headers: { cookie, "x-csrf-token": csrf }, payload: { ...caps, ...payload } });
      expect(response.statusCode).toBe(200);
      const result = response.json() as PlaybackNegotiation;
      await invoke("close-session", { sessionId: result.decision.sessionId });
      return result;
    };
    const names = (result: { versions?: readonly unknown[] }) => Object.fromEntries(((result.versions ?? []) as Array<Record<string, unknown>>)
      .map(({ fileId, profileName, quality, detail }) => [fileId, [profileName, quality, detail].join(" / ")]));
    afterEach(async () => {
      for (const fileId of Object.keys(paths)) {
        delete paths[fileId];
        await invoke("remove-entry", { fileId });
      }
    });
    it("offers both files and plays the one that the viewer chooses", async () => {
      await copy("copy-a", "Film (2024)/Film.mp4");
      await copy("copy-b", "Film (2024)/Film.mkv", { container: "mkv", videoCodec: "hevc", hdr: true });
      const first = await open();
      expect(names(first)).toEqual({ "copy-a": "Default / 1080p / MP4 · H264", "copy-b": "Default / 1080p / MKV · HEVC · HDR" });
      expect(first.fileId).toBe("copy-a");
      const ids = first.versions!.map(version => version.id);
      expect(new Set(ids).size).toBe(2);
      expect(first.versionId).toBe(first.versions!.find(version => version.fileId === "copy-a")!.id);
      const other = first.versions!.find(version => version.fileId === "copy-b")!;
      const second = await open(`?versionId=${encodeURIComponent(other.id)}`);
      expect(second).toMatchObject({ fileId: "copy-b", versionId: other.id, mediaInfo: { videoCodec: "hevc" }, decision: { mode: "hls" } });
      // Another quality or mode changes the order of the files, but not the chosen file.
      for (const id of ids) {
        const version = first.versions!.find(candidate => candidate.id === id)!;
        expect(await open(`?versionId=${encodeURIComponent(id)}`, { playback: { mode: "transcode" } })).toMatchObject({ fileId: version.fileId, versionId: id });
      }
      // An older page asks for the version. It still gets the best file of that version.
      expect(await open("?versionId=default")).toMatchObject({ fileId: "copy-a" });
    });
    it("names the folder of files with the same format, or else the file", async () => {
      await copy("copy-a", "Film (2024)/Film.mp4");
      await copy("copy-b", "Film (2024) Extended/Film.mp4");
      expect(names(await open())).toEqual({ "copy-a": "Default / 1080p / MP4 · H264 · Film (2024)", "copy-b": "Default / 1080p / MP4 · H264 · Film (2024) Extended" });
      await copy("copy-b", "Film (2024)/Film extended.mp4");
      expect(names(await open())).toEqual({ "copy-a": "Default / 1080p / MP4 · H264 · Film.mp4", "copy-b": "Default / 1080p / MP4 · H264 · Film extended.mp4" });
      // The same path in two libraries.
      await copy("copy-b", "Film (2024)/Film.mp4");
      expect(names(await open())).toEqual({ "copy-a": "Default / 1080p / MP4 · H264 · File 1", "copy-b": "Default / 1080p / MP4 · H264 · File 2" });
    });
    it("lists the files for the title page, without the files of other libraries", async () => {
      await copy("copy-a", "Film (2024)/Film.mp4");
      await copy("copy-b", "Film (2024)/Film.mkv", { container: "mkv" });
      await copy("copy-hidden", "Film (2024)/Film.mp4", { libraryId: "private" });
      const list = (fileId: string, headers: Record<string, string> = { cookie }) => app.inject({ method: "GET", url: `/api/v1/library/${fileId}/versions`, headers });
      const response = await list("copy-a");
      expect(response.statusCode).toBe(200);
      expect(names(response.json())).toEqual({ "copy-a": "Default / 1080p / MP4 · H264", "copy-b": "Default / 1080p / MKV · H264" });
      expect(response.json().versions.map((version: { id: string }) => version.id)).toEqual((await open()).versions!.map(version => version.id));
      expect((await list("hd")).json().versions).toEqual([
        { id: "uhd", fileId: "uhd", profileName: "Ultra HD", quality: "2160p" },
        { id: "hd", fileId: "hd", profileName: "Standard HD", quality: "1080p" },
      ]);
      expect((await list("copy-hidden")).statusCode).toBe(403);
      expect((await list("unknown")).statusCode).toBe(404);
      expect((await list("copy-a", {})).statusCode).toBe(401);
    });
  });
  it("includes non-default version IDs in browse and returns no hidden or unknown history", async () => {
    expect(await invoke("browse", { userId: "viewer" })).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ fileId: "uhd", versionId: "uhd" }),
    ]) });
    const browse = await app.inject({ method: "GET", url: "/api/v1/library", headers: { cookie } });
    expect(browse.statusCode).toBe(200);
    expect(browse.json().items.find((item: any) => item.fileId === "uhd"))
      .toMatchObject({ versionId: "uhd", versionName: "Ultra HD", showVersionBadge: true });
    for (const fileId of ["private", "unknown"]) {
      expect(await invoke("history", { userId: "viewer", fileId })).toEqual({ history: [] });
    }
  });
  it("returns media information only from the selected authorized version", async () => {
    await entry("uhd", 2160, { videoCodec: "hevc", audioCodec: "ac3", hdr: true, hdrKind: "hdr10" });
    const selected = await negotiate(caps, { versionId: "uhd" });
    expect(selected.mediaInfo).toEqual({ videoCodec: "hevc", audioCodec: "aac", height: 2160, hdr: true, hdrKind: "hdr10" });
    expect(selected.versions!.map(version => [version.id, version.hdr])).toEqual(expect.arrayContaining([["uhd", true], ["hd", undefined]]));
    expect((await negotiate(caps, { versionId: "hd" })).mediaInfo).toEqual({ videoCodec: "h264", audioCodec: "aac", height: 1080 });
    await entry("uhd", 2160);
  });
  it("prefers direct-play HD over a higher-quality incompatible file", async () => {
    await entry("uhd", 2160, { videoCodec: "hevc" });
    expect(await negotiate()).toMatchObject({ fileId: "hd", decision: { mode: "direct" } });
    await entry("uhd", 2160);
  });
  it("uses the cheapest source meeting the 720p default when all versions need transcode", async () => {
    await entry("sd", 480);
    const result = await negotiate({ ...caps, canPlayVideo: [] });
    expect(result).toMatchObject({ fileId: "hd", decision: { mode: "hls" } });
    expect(result.versions?.every(version => !version.directPlay)).toBe(true);
    expect(result.selectionReason).toMatch(/lowest-cost/);
    await invoke("remove-entry", { fileId: "sd" });
  });
  it.each([
    { maxVideoHeight: 1080 }, { maxBitrateKbps: 12_000 }, { supportsHdr: false },
  ])("respects declared client limits %j", async limit => {
    if ("supportsHdr" in limit) await entry("uhd", 2160, { hdr: true });
    expect(await negotiate({ ...caps, ...limit })).toMatchObject({ fileId: "hd", decision: { mode: "direct" } });
    await entry("uhd", 2160);
  });
  it("accepts an authorized explicit version and rejects hidden or unrelated IDs", async () => {
    expect(await negotiate(caps, { versionId: "hd" })).toMatchObject({ fileId: "hd", versionId: "hd" });
    for (const versionId of ["private", "unrelated"]) {
      await expect(negotiate(caps, { versionId })).rejects.toThrow(/forbidden/);
    }
  });
  it("adds audio tracks to single-version and series responses", async () => {
    for (const kind of ["movie", "series"] as const) {
      await entry("single", 1080, { kind, itemKey: `single-${kind}` });
      const result = await negotiate(caps, { fileId: "single" });
      expect(result.audioTracks).toHaveLength(1);
      expect(result.selectedAudioTrack?.streamIndex).toBe(1);
      expect(result.mediaInfo).toEqual({ videoCodec: "h264", audioCodec: "aac", height: 1080 });
      expect(result.versions).toBeUndefined();
      expect(result.decision).toMatchObject({ mode: "direct" });
    }
    await invoke("remove-entry", { fileId: "single" });
  });
  it("retains matching audio and subtitle tracks and reports default fallbacks", async () => {
    await entry("uhd", 2160, { subtitles: [{ trackId: "uhd-en", lang: "eng", format: "srt", source: "embedded" }] });
    const preferences = { audio: { lang: "eng", codec: "aac" }, subtitle: { lang: "eng", format: "srt", source: "embedded" } };
    expect(await negotiate(caps, { versionId: "uhd", trackPreferences: preferences })).toMatchObject({
      decision: { subtitleTrackId: "uhd-en", audioLanguage: "eng" }, trackFallbacks: [],
    });
    expect(await negotiate(caps, { versionId: "hd", trackPreferences: { ...preferences, audio: { lang: "jpn", codec: "aac" } } }))
      .toMatchObject({ decision: { audioLanguage: "eng" }, trackFallbacks: ["audio", "subtitle"] });
  });
  it("keeps the sound language when the next file has it in another codec", async () => {
    await entry("episode", 1080, { kind: "series", itemKey: "series-x:S01E02", audioTracks: [
      { streamIndex: 1, lang: "eng", codec: "aac", default: true }, { streamIndex: 2, lang: "deu", codec: "ac3" }] });
    try {
      const result = await negotiate(caps, { fileId: "episode", trackPreferences: { audio: { lang: "deu", codec: "aac" } } });
      expect(result.selectedAudioTrack).toMatchObject({ streamIndex: 2, lang: "deu" });
    } finally { await invoke("remove-entry", { fileId: "episode" }); }
  });
  it("selects same-language commentary by stream index in the same file", async () => {
    const audioTracks = [
      { streamIndex: 1, lang: "eng", codec: "aac" as const, default: true },
      { streamIndex: 3, lang: "eng", codec: "aac" as const },
    ];
    await entry("hd", 1080, { audioTracks });
    const result = await negotiate(caps, { versionId: "hd", trackPreferences: { audio: { lang: "eng", codec: "aac", streamIndex: 3 } } });
    expect(result.audioTracks).toEqual(audioTracks);
    expect(result.selectedAudioTrack?.streamIndex).toBe(3);
    expect(result.decision.mode).toBe("hls");
    await entry("hd", 1080);
  });
  it("falls back to language and codec when a stream index is missing", async () => {
    await entry("uhd", 2160, { audioTracks: [{ streamIndex: 7, lang: "eng", codec: "aac", default: true }] });
    const result = await negotiate(caps, { versionId: "uhd", trackPreferences: { audio: { lang: "eng", codec: "aac", streamIndex: 3 } } });
    expect(result.selectedAudioTrack?.streamIndex).toBe(7);
    expect(result.trackFallbacks).toEqual([]);
    await entry("uhd", 2160);
  });
  it("uses authorized defaults for an unknown index without exposing another file", async () => {
    await entry("private", 4320, { libraryId: "private", audioTracks: [{ streamIndex: 88, lang: "jpn", codec: "aac" }] });
    const result = await negotiate(caps, { versionId: "hd", trackPreferences: { audio: { lang: "jpn", codec: "aac", streamIndex: 88 } } });
    expect(result.selectedAudioTrack).toMatchObject({ streamIndex: 1, lang: "eng" });
    expect(result.audioTracks).toHaveLength(1);
    expect(result.trackFallbacks).toEqual(["audio"]);
  });
  it.each([-1, 1.5, "3", null])("rejects an invalid audio stream index: %s", async streamIndex => {
    const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/hd?versionId=hd",
      headers: { cookie, "x-csrf-token": csrf }, payload: { ...caps, trackPreferences: { audio: { lang: "eng", codec: "aac", streamIndex } } } });
    expect(response.statusCode).toBe(400);
  });
  it.each(["commentary", 3, false, null])("does not crash for a non-object audio preference: %s", async audio => {
    const result = await negotiate(caps, { versionId: "hd", trackPreferences: { audio } });
    expect(result.selectedAudioTrack?.streamIndex).toBe(1);
  });
  it("reads legacy file progress across versions and preserves title state after restart", async () => {
    await entry("legacy", 1080, { itemKey: "legacy-movie" });
    await invoke("set-resume", { userId: "viewer", fileId: "legacy", positionMs: 40_000, durationMs: 600_000 });
    const snapshot = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(snapshot.resumes.find(point => point.fileId === "legacy").itemKey).toBeUndefined();
    await entry("legacy-uhd", 2160, { itemKey: "legacy-movie" });
    expect(await invoke("resume-point", { userId: "viewer", fileId: "legacy-uhd" })).toMatchObject({ resumePoint: { positionMs: 40_000, fileId: "legacy-uhd" } });
    await invoke("set-resume", { userId: "viewer", fileId: "legacy-uhd", positionMs: 570_000, durationMs: 600_000 });
    expect(await invoke("set-resume", { userId: "viewer", fileId: "legacy", positionMs: 50_000 })).toMatchObject({ accepted: false });
    expect(await invoke("history", { userId: "viewer", fileId: "legacy" })).toMatchObject({ history: [{ fileId: "legacy", positionMs: 570_000, completed: true }] });
    await supervisor.unmount(ID);
    await supervisor.mount(manifest, { stateFile, ffmpegArgs: DEFAULT_HLS_FFMPEG_ARGS });
    expect(await invoke("resume-point", { userId: "viewer", fileId: "legacy" })).toMatchObject({ resumePoint: { positionMs: 570_000 } });
    const result = await invoke("history", { userId: "viewer" }) as { history: unknown[] };
    expect(result.history).toHaveLength(1);
    expect(await invoke("browse", { userId: "viewer" })).toMatchObject({ continueWatching: [] });
    await invoke("set-resume", { userId: "viewer", fileId: "legacy", positionMs: 20_000, allowRewind: true });
    expect(await invoke("browse", { userId: "viewer" })).toMatchObject({ continueWatching: [{ positionMs: 20_000 }] });
    await invoke("set-viewer", { userId: "other", libraries: ["main"] });
    expect(await invoke("resume-point", { userId: "other", fileId: "legacy" })).toEqual({ resumePoint: null });
  });
  it("checks HTTP library access and forwards explicit IDs and current profile names", async () => {
    const headers = { cookie, "x-csrf-token": csrf };
    const allowed = await app.inject({ method: "POST", url: "/api/v1/negotiate/hd?versionId=hd", headers, payload: caps });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ fileId: "hd", versions: expect.arrayContaining([expect.objectContaining({ profileName: "Standard HD" })]) });
    await invoke("close-session", { sessionId: allowed.json().decision.sessionId });
    for (const url of ["/api/v1/negotiate/hd?versionId=private", "/api/v1/negotiate/private"]) {
      expect((await app.inject({ method: "POST", url, headers, payload: caps })).statusCode).toBe(403);
    }
  });
});
