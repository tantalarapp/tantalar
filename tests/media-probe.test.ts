import { LibraryRepository, MediaCatalogRepository, PluginDocumentStore } from "@tantalar/db";
import { LibraryService } from "../apps/server/src/library.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as probes from "../apps/server/src/media-probe.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LibraryEntry } from "@tantalar/contracts";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { parseFfprobeOutput, probeMedia, refreshSummary, type MediaProbeStream } from "../apps/server/src/media-probe.js";

/** The legacy summary fields; width, pixel format and HDR kind are new. */
const legacyFields = (summary: Record<string, unknown>) => {
  const { width: _width, videoPixelFormat: _format, hdrKind: _kind, ...rest } = summary;
  return rest;
};
import { boot } from "../apps/server/src/kernel.js";

const fixtureDir = fileURLToPath(new URL("./fixtures/ffprobe/", import.meta.url));
const fixture = (name: string) => readFileSync(join(fixtureDir, name), "utf8");
const FIXTURES = ["hevc-hdr10-dovi-mkv.json", "h264-sdr-aac-mp4.json", "empty-output.json", "truncated-output.json"];

/** Verbatim copy of the parser that kernel.ts used before media-probe.ts existed. */
function legacySummary(stdout: string) {
  try {
    const probe = JSON.parse(stdout) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{
        index?: number;
        codec_type?: string;
        codec_name?: string;
        height?: number;
        color_transfer?: string;
        tags?: { language?: string };
        disposition?: { default?: number };
      }>;
    };
    const streams = probe.streams ?? [];
    const video = streams.find((stream) => stream.codec_type === "video")?.codec_name;
    const audioStreams = streams.filter((stream) => stream.codec_type === "audio");
    const audio = audioStreams[0]?.codec_name;
    const videoCodec: LibraryEntry["videoCodec"] =
      video === "h264" || video === "hevc" || video === "av1" ? video : "unknown";
    const audioCodec: LibraryEntry["audioCodec"] =
      audio === "aac" || audio === "ac3" || audio === "dts" || audio === "truehd"
        ? audio
        : audio === "eac3"
          ? "ac3"
          : "unknown";
    const audioTracks = audioStreams.flatMap((stream) => {
      if (!Number.isInteger(stream.index)) return [];
      const codec: LibraryEntry["audioCodec"] =
        stream.codec_name === "aac" || stream.codec_name === "ac3" || stream.codec_name === "dts" || stream.codec_name === "truehd"
          ? stream.codec_name
          : stream.codec_name === "eac3"
            ? "ac3"
            : "unknown";
      return [{
        streamIndex: stream.index!,
        lang: stream.tags?.language?.trim().toLowerCase() || "und",
        codec,
        default: stream.disposition?.default === 1,
      }];
    });
    const videoStream = streams.find(stream => stream.codec_type === "video");
    return { videoCodec, audioCodec, audioTracks,
      height: videoStream?.height,
      hdr: ["smpte2084", "arib-std-b67"].includes(videoStream?.color_transfer ?? ""),
      bitrateKbps: Number(probe.format?.bit_rate) > 0 ? Number(probe.format?.bit_rate) / 1000 : undefined,
      durationMs: Number(probe.format?.duration) > 0 ? Number(probe.format?.duration) * 1000 : undefined,
    };
  } catch {
    return { videoCodec: "unknown", audioCodec: "unknown", audioTracks: [] };
  }
}

const videoStream = (overrides: Record<string, unknown>) => JSON.stringify({
  streams: [{ index: 0, codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le", ...overrides }],
});
const rangeTypeOf = (overrides: Record<string, unknown>) => parseFfprobeOutput(videoStream(overrides)).detail.streams[0]?.videoRangeType;

afterAll(() => cleanupTempDirectories());

describe("parseFfprobeOutput summary", () => {
  it.each(FIXTURES)("matches the previous kernel.ts summary exactly for %s", (name) => {
    expect(legacyFields(parseFfprobeOutput(fixture(name)).summary)).toStrictEqual(legacySummary(fixture(name)));
  });

  it.each([
    ["null", "null"],
    ["no streams", "{}"],
    ["streams not indexed", JSON.stringify({ streams: [{ codec_type: "audio", codec_name: "ac3" }] })],
    ["streams not an array", JSON.stringify({ streams: "bad" })],
    ["truehd and av1", JSON.stringify({ streams: [
      { index: 0, codec_type: "video", codec_name: "av1", color_transfer: "arib-std-b67", height: 1080 },
      { index: 1, codec_type: "audio", codec_name: "truehd", tags: { language: " ENG " } },
    ], format: { duration: "0", bit_rate: "N/A" } })],
  ])("matches the previous summary for edge case: %s", (_label, raw) => {
    expect(legacyFields(parseFfprobeOutput(raw).summary)).toStrictEqual(legacySummary(raw));
  });

  it("names WebM and other browser codecs, the width and the pixel format", () => {
    const { summary } = parseFfprobeOutput(JSON.stringify({ streams: [
      { index: 0, codec_type: "video", codec_name: "vp9", width: 1920, height: 1080, pix_fmt: "yuv420p" },
      { index: 1, codec_type: "audio", codec_name: "opus" },
      { index: 2, codec_type: "audio", codec_name: "vorbis" },
    ] }));
    expect(summary).toMatchObject({ videoCodec: "vp9", audioCodec: "opus", width: 1920, videoPixelFormat: "yuv420p" });
    expect(summary.audioTracks?.map(track => track.codec)).toEqual(["opus", "vorbis"]);
  });

  it("corrects a cached summary from its saved stream detail without reading the file", () => {
    const raw = JSON.stringify({ streams: [
      { index: 0, codec_type: "video", codec_name: "vp9", width: 640, height: 360, pix_fmt: "yuv420p" },
      { index: 1, codec_type: "audio", codec_name: "opus", tags: { language: "eng" } },
    ] });
    const { detail } = parseFfprobeOutput(raw);
    // What an older release saved for this WebM file.
    const old = { videoCodec: "unknown" as const, audioCodec: "unknown" as const, height: 360,
      audioTracks: [{ streamIndex: 1, lang: "eng", codec: "unknown" as const, default: false }] };
    expect(refreshSummary(old, detail)).toMatchObject({ videoCodec: "vp9", audioCodec: "opus", width: 640, videoPixelFormat: "yuv420p",
      audioTracks: [{ streamIndex: 1, lang: "eng", codec: "opus", default: false }] });
  });
});

describe("the HDR kind that a browser can get as it is", () => {
  const video = (extra: Record<string, unknown>) => ({ index: 0, codec_type: "video", codec_name: "hevc", codec_tag_string: "[0][0][0][0]", pix_fmt: "yuv420p10le",
    color_transfer: "smpte2084", color_primaries: "bt2020", color_space: "bt2020nc", ...extra });
  const dovi = (profile: number, compatibility: number) => ({ side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: profile, dv_bl_signal_compatibility_id: compatibility }] });
  it.each([
    ["HDR10", {}, "hdr10"],
    ["HLG", { color_transfer: "arib-std-b67" }, "hlg"],
    ["HDR10+", { side_data_list: [{ side_data_type: "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)" }] }, "hdr10"],
    ["Dolby Vision profile 7", dovi(7, 6), "hdr10"],
    ["Dolby Vision profile 8.1", dovi(8, 1), "hdr10"],
    ["Dolby Vision profile 8.4", { color_transfer: "arib-std-b67", ...dovi(8, 4) }, "hlg"],
    ["Dolby Vision profile 5", { color_transfer: undefined, color_primaries: undefined, color_space: undefined, ...dovi(5, 0) }, undefined],
    ["Dolby Vision profile 5 with the colour tags of HDR10", dovi(5, 0), undefined],
    ["Dolby Vision that only its codec tag names", { codec_tag_string: "dvh1" }, undefined],
    ["a compatible Dolby Vision record with another transfer", { color_transfer: "arib-std-b67", ...dovi(8, 1) }, undefined],
    ["PQ without BT.2020", { color_primaries: undefined }, undefined],
    ["PQ with an unknown matrix", { color_space: undefined }, undefined],
    ["SDR", { color_transfer: "bt709", color_primaries: "bt709", color_space: "bt709" }, undefined],
  ])("reads %s from the stream, and from the facts of an earlier scan", (_name, extra, kind) => {
    const { summary, detail } = parseFfprobeOutput(JSON.stringify({ streams: [video(extra)] }));
    expect(summary.hdrKind).toBe(kind);
    const { hdrKind: _hdrKind, ...older } = summary;
    expect(refreshSummary(older, detail).hdrKind).toBe(kind);
  });
});

describe("parseFfprobeOutput detail", () => {
  it("describes the HEVC HDR10 + Dolby Vision MKV", () => {
    const { detail } = parseFfprobeOutput(fixture("hevc-hdr10-dovi-mkv.json"));
    expect(detail).toMatchObject({ formatName: "matroska,webm", durationMs: 1024, bitrateKbps: 16425.335, sizeBytes: 2102443 });
    expect(detail.streams.map(stream => [stream.index, stream.type, stream.codec])).toEqual([
      [0, "video", "hevc"], [1, "audio", "eac3"], [2, "audio", "dts"], [3, "subtitle", "subrip"], [4, "subtitle", "hdmv_pgs_subtitle"],
    ]);
    const [video, eac3, dts, srt, pgs] = detail.streams as MediaProbeStream[];
    expect(video).toMatchObject({
      width: 3840, height: 2160, aspectRatio: "16:9", profile: "Main 10", level: 150, bitDepth: 10,
      pixelFormat: "yuv420p10le", colorTransfer: "smpte2084", colorPrimaries: "bt2020", colorSpace: "bt2020nc",
      hdr: true, videoRange: "HDR", videoRangeType: "DOVIWithHDR10", isInterlaced: false, title: "Main video",
      isDefault: false, isForced: false,
    });
    expect(video!.realFrameRate).toBeCloseTo(23.976, 3);
    expect(video!.avgFrameRate).toBeCloseTo(23.976, 3);
    expect(video!.codecTag).toBeUndefined();
    expect(eac3).toMatchObject({ rawCodec: "eac3", channels: 6, channelLayout: "5.1(side)", sampleRate: 48000, bitrateKbps: 448,
      language: "eng", title: "English E-AC-3 5.1", isDefault: true, isForced: false });
    expect(dts).toMatchObject({ rawCodec: "dts", profile: "DTS", channels: 6, language: "jpn", isDefault: false });
    expect(srt).toMatchObject({ isText: true, language: "eng", isForced: true, isDefault: false });
    expect(pgs).toMatchObject({ isText: false, language: "fre", title: "French PGS", bitrateKbps: 31.337, isForced: false });
    expect(srt).not.toHaveProperty("channels");
  });

  it("describes the H.264 SDR MP4 with AAC", () => {
    const { detail } = parseFfprobeOutput(fixture("h264-sdr-aac-mp4.json"));
    expect(detail.formatName).toBe("mov,mp4,m4a,3gp,3g2,mj2");
    const [video, audio] = detail.streams as MediaProbeStream[];
    expect(video).toMatchObject({ type: "video", codec: "h264", codecTag: "avc1", width: 1280, height: 720, bitDepth: 8,
      pixelFormat: "yuv420p", hdr: false, videoRange: "SDR", videoRangeType: "SDR", isInterlaced: false, isDefault: true });
    expect(audio).toMatchObject({ type: "audio", codec: "aac", rawCodec: "aac", codecTag: "mp4a", channels: 2, channelLayout: "stereo",
      sampleRate: 48000, language: "eng", isDefault: true });
  });

  it.each([
    [{ color_transfer: "arib-std-b67" }, "HLG"],
    [{ color_transfer: "smpte2084" }, "HDR10"],
    [{ color_transfer: "smpte2084", side_data_list: [{ side_data_type: "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)" }] }, "HDR10Plus"],
    [{ side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 5, dv_bl_signal_compatibility_id: 0 }] }, "DOVI"],
    [{ color_transfer: "smpte2084", side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 7, dv_bl_signal_compatibility_id: 6 }] }, "DOVIWithHDR10"],
    [{ color_transfer: "smpte2084", side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 7, dv_bl_signal_compatibility_id: 6 }, { side_data_type: "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)" }] }, "DOVIWithHDR10Plus"],
    [{ color_transfer: "arib-std-b67", side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 8, dv_bl_signal_compatibility_id: 4 }] }, "DOVIWithHLG"],
    [{ side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 8, dv_bl_signal_compatibility_id: 2 }] }, "DOVIWithSDR"],
    [{ codec_tag_string: "dvh1", color_transfer: "smpte2084" }, "DOVIWithHDR10"],
    [{ codec_tag_string: "dvh1", color_transfer: "smpte2084", side_data_list: [{ side_data_type: "HDR Dynamic Metadata SMPTE2094-40 (HDR10+)" }] }, "DOVIWithHDR10Plus"],
    [{ codec_tag_string: "dvh1", color_transfer: "arib-std-b67" }, "DOVIWithHLG"],
    [{ color_transfer: "bt709" }, "SDR"],
  ])("classifies video range %j as %s", (overrides, expected) => {
    expect(rangeTypeOf(overrides)).toBe(expected);
  });

  it("reads non-English MKV BPS-* bitrate tags when bit_rate is absent", () => {
    const { detail } = parseFfprobeOutput(JSON.stringify({ streams: [
      { index: 0, codec_type: "audio", codec_name: "dts", tags: { language: "jpn", "BPS-jpn": "1536000" } },
      { index: 1, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { "bps-und": "42000" } },
      { index: 2, codec_type: "audio", codec_name: "ac3", tags: { BPS: "640000", "BPS-fre": "384000" } },
    ] }));
    expect(detail.streams.map(stream => stream.bitrateKbps)).toEqual([1536, 42, 640]);
  });

  it("marks interlaced video, mp4 cover art and text subtitle codecs", () => {
    const { detail } = parseFfprobeOutput(JSON.stringify({ streams: [
      { index: 0, codec_type: "video", codec_name: "mpeg2video", field_order: "tt", pix_fmt: "yuv420p" },
      { index: 1, codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
      { index: 2, codec_type: "subtitle", codec_name: "ass", disposition: { hearing_impaired: 1, original: 1 } },
      { index: 3, codec_type: "subtitle", codec_name: "dvd_subtitle" },
      { index: 4, codec_type: "attachment", codec_name: "ttf" },
    ] }));
    expect(detail.streams[2]).toMatchObject({ isHearingImpaired: true, isOriginal: true });
    expect(detail.streams.map(stream => [stream.type, stream.isInterlaced ?? stream.isText])).toEqual([
      ["video", true], ["other", undefined], ["subtitle", true], ["subtitle", false], ["other", undefined],
    ]);
  });
});

describe("probe failures", () => {
  it.each(["truncated-output.json"])("returns the safe fallback for %s", (name) => {
    expect(parseFfprobeOutput(fixture(name))).toStrictEqual({
      summary: { videoCodec: "unknown", audioCodec: "unknown", audioTracks: [] },
      detail: { streams: [] },
    });
  });

  it("returns the safe fallback when ffprobe fails", async () => {
    const missing = join(tmpdir(), "tantalar-media-probe-missing.mkv");
    expect(await probeMedia(missing)).toStrictEqual({
      summary: { videoCodec: "unknown", audioCodec: "unknown", audioTracks: [] },
      detail: { streams: [] },
    });
    expect(await probeMedia(missing, "tantalar-no-such-ffprobe")).toStrictEqual({
      summary: { videoCodec: "unknown", audioCodec: "unknown", audioTracks: [] },
      detail: { streams: [] },
    });
  });
});

describe("kernel probe detail index", () => {
  it("fills on scan and boot, and clears when the file is removed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-media-probe-"));
    const root = join(realpathSync(dir), "media");
    mkdirSync(join(root, "Movies"), { recursive: true });
    const moviePath = join(root, "Movies", "Probe.Movie.2026.mkv");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-metadata:s:a:0", "language=ger", moviePath]);
    const options = { env: {}, cliOverrides: {
      server: { port: 0 },
      database: { dialect: "sqlite", sqlite: { path: join(dir, "probe.db") } },
    } };
    let kernel = await boot(options);
    const stubMetadata = (k: typeof kernel) => vi.spyOn(k.container.resolve("dev.tantalar.capability.metadata-provider"), "invoke")
      .mockImplementation(async (operation) => operation === "search" ? { candidates: [] } : { found: false });
    stubMetadata(kernel);
    try {
      let address = await kernel.listen("127.0.0.1", 0);
      await kernel.auth.createUser("probe-admin", "password-probe-admin-1", "admin");
      const login = await fetch(`${address}/api/v1/auth/login`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "probe-admin", password: "password-probe-admin-1" }),
      });
      const cookie = (login.headers.getSetCookie?.() ?? []).map(value => value.split(";")[0]).find(value => value!.startsWith("tantalar_session=")) ?? "";
      const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
      const headers = { "content-type": "application/json", cookie: `${cookie}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf };
      const created = await fetch(`${address}/api/v1/libraries`, { method: "POST", headers,
        body: JSON.stringify({ name: "Probe media", rootPath: root, kind: "movie" }) });
      const libraryId = ((await created.json()) as { library: { id: string } }).library.id;
      const rescan = async () => (await fetch(`${address}/api/v1/libraries/${libraryId}/rescan`, { method: "POST", headers, body: "{}" })).json();

      expect(await rescan()).toMatchObject({ discovered: 1, errors: [] });
      const items = ((await (await fetch(`${address}/api/v1/library`, { headers: { cookie } })).json()) as { items: Array<{ fileId: string }> }).items;
      const fileId = items[0]!.fileId;
      expect(kernel.getProbeDetail(fileId)).toMatchObject({
        formatName: "matroska,webm",
        streams: [
          expect.objectContaining({ type: "video", codec: "h264", width: 320, height: 240, videoRangeType: "SDR" }),
          expect.objectContaining({ type: "audio", rawCodec: "aac", language: "ger" }),
        ],
      });
      expect(kernel.getProbeDetail("unknown-file")).toBeUndefined();

      await kernel.shutdown();
      const probe = vi.spyOn(probes, "probeMedia");
      try {
        kernel = await boot(options);
        stubMetadata(kernel);
        address = await kernel.listen("127.0.0.1", 0);
        expect(probe).not.toHaveBeenCalled();
      } finally {
        probe.mockRestore();
      }
      expect(kernel.getProbeDetail(fileId)?.streams).toHaveLength(2);

      const read = vi.spyOn(probes, "probeMedia");
      const saved = () => kernel.db.selectFrom("plugin_documents").select("docKey")
        .where("pluginId", "=", "dev.tantalar.core.probes.v1").where("docKey", "=", fileId).execute();
      const original = readFileSync(moviePath);
      try {
        await rescan();
        expect(read).not.toHaveBeenCalled();
        writeFileSync(moviePath, "replacement");
        await rescan();
        expect(read).toHaveBeenCalledTimes(1);
        expect(kernel.getProbeDetail(fileId)).toBeUndefined();
        expect(await saved()).toEqual([]);
      } finally {
        read.mockRestore();
      }
      writeFileSync(moviePath, original);
      // Another film stays, so the scan sees that the disk is there.
      writeFileSync(join(root, "Movies", "Other.Movie.2025.mkv"), original);
      await rescan();
      expect(await saved()).toEqual([{ docKey: fileId }]);
      rmSync(moviePath);
      expect(await rescan()).toMatchObject({ missingRemoved: 1, errors: [] });
      expect(kernel.getProbeDetail(fileId)).toBeUndefined();
      expect(await saved()).toEqual([]);
    } finally {
      await kernel.shutdown();
    }
  }, 60_000);

  it("checkpoints new scan entries, skips unchanged ones and saves a replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tantalar-scan-"));
    const rootPath = join(realpathSync(dir), "TV");
    mkdirSync(rootPath);
    // No episode markers, so the scan cannot contact a metadata service.
    const count = 120;
    for (let i = 0; i < count; i++) writeFileSync(join(rootPath, "Clip-" + i + ".mkv"), "video");
    const kernel = await boot({ env: {}, cliOverrides: {
      database: { dialect: "sqlite", sqlite: { path: join(dir, "scan.db") } },
    } });
    const probe = vi.spyOn(probes, "probeMedia").mockResolvedValue(parseFfprobeOutput(fixture("h264-sdr-aac-mp4.json")));
    const put = vi.spyOn(PluginDocumentStore.prototype, "put");
    try {
      const library = new LibraryService({
        bus: kernel.bus, libraries: new LibraryRepository(kernel.db), mediaCatalog: new MediaCatalogRepository(kernel.db),
      });
      const { id } = await library.create({ name: "Clips", rootPath, kind: "series" });
      const scan = async () => {
        put.mockClear();
        probe.mockClear();
        const run = await kernel.scheduler.runNow("core.library." + id + "::scan");
        const result = await kernel.db.selectFrom("scheduler_runs").select(["state", "details"]).where("id", "=", run).executeTakeFirstOrThrow();
        expect(result.state).toBe("succeeded");
        expect(JSON.parse(result.details!).counts.checked).toBe(count);
        return put.mock.calls.filter(([owner, key]) => owner === "dev.tantalar.plugin.serving" && key === "state")
          .map(([, , doc]) => (doc as { entries: LibraryEntry[] }).entries);
      };

      expect((await scan()).map(entries => entries.length)).toEqual([100, count]);
      expect(probe).toHaveBeenCalledTimes(count);
      expect(await scan()).toEqual([]);
      expect(probe).not.toHaveBeenCalled();

      writeFileSync(join(rootPath, "Clip-0.mkv"), "replacement");
      const writes = await scan();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toHaveLength(count);
      expect(writes[0]?.find(entry => entry.title === "Clip-0")?.sizeBytes).toBe(11);
    } finally {
      put.mockRestore();
      probe.mockRestore();
      await kernel.shutdown();
    }
  }, 30_000);
});

it("reports the main video resolution only when the stream is unambiguous", () => {
  const film = { index: 0, type: "video" as const, width: 1920, height: 800, isDefault: false, isForced: false };
  const alternate = { ...film, index: 1, width: 1280, height: 720 };
  expect(probes.videoQuality({ streams: [] })).toBeUndefined();
  expect(probes.videoQuality({ streams: [film, alternate] })).toBeUndefined();
  expect(probes.videoQuality({ streams: [film, { ...alternate, isDefault: true }] })).toBe("720p");
  expect(probes.videoQuality({ streams: [{ ...film, width: 1916, height: 796 }] })).toBe("1080p");
  expect(probes.videoQuality({ streams: [{ ...film, width: 4096, height: 1716 }] })).toBe("2160p");
  expect(probes.videoQuality({ streams: [{ ...film, width: 1440, height: 900 }] })).toBe("900p");
  expect(probes.videoQuality({ streams: [film] })).toBe("1080p");
  expect(probes.videoQuality({ streams: [{ ...film, height: 1080, isInterlaced: true }] })).toBe("1080i");
});
