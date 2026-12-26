import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_CACHED_BYTES, MAX_CONVERTED_BYTES, MAX_RUNNING_CONVERSIONS, MAX_SIDECAR_BYTES, MAX_WAITING_CONVERSIONS,
  embeddedTextSubtitles, listMediaSubtitles, readSubtitleVtt,
} from "../apps/server/src/media-subtitles.js";
import type { FfmpegRunner } from "../apps/server/src/media-subtitles.js";
import type { MediaProbeDetail } from "../apps/server/src/media-probe.js";
import { MIN_INDEXED_BYTES } from "../apps/server/src/matroska-subtitles.js";
import { parseFfprobeOutput } from "../apps/server/src/media-probe.js";
import { registerServingRoutes } from "../apps/server/src/serving.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

const hasFfmpeg = (() => {
  try { execFileSync("ffmpeg", ["-hide_banner", "-version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

const SRT = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nSecond line\r\n";
const VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nAlready VTT\n";

let base: string;
let root: string;
let outside: string;
let media: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "tt-subs-")));
  root = join(base, "media");
  outside = join(base, "outside");
  mkdirSync(join(root, "Movie (2020)"), { recursive: true });
  mkdirSync(outside);
  media = join(root, "Movie (2020)", "Movie (2020).mkv");
  writeFileSync(media, "not real media");
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).srt"), SRT);
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).en.forced.srt"), SRT);
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).de.sdh.vtt"), VTT);
  writeFileSync(join(root, "Movie (2020)", "Other Movie.en.srt"), SRT);
  // Another title that shares the prefix owns these.
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).Extended.en.srt"), SRT);
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).fr.mkv"), "another title");
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).fr.es.srt"), SRT);
  // A link that stays inside the root is refused too.
  writeFileSync(join(root, "elsewhere.srt"), SRT);
  symlinkSync(join(root, "elsewhere.srt"), join(root, "Movie (2020)", "Movie (2020).it.srt"));
  writeFileSync(join(root, "Movie (2020)", "Movie (2020).nfo"), "x");
  writeFileSync(join(outside, "secret.srt"), SRT);
  symlinkSync(join(outside, "secret.srt"), join(root, "Movie (2020)", "Movie (2020).fr.srt"));
});

afterAll(() => cleanupTempDirectories());

const detail: MediaProbeDetail = {
  streams: [
    { index: 0, type: "video", isDefault: true, isForced: false },
    { index: 2, type: "subtitle", codec: "subrip", language: "ENG", title: "English", isDefault: true, isForced: false, isText: true },
    { index: 3, type: "subtitle", codec: "hdmv_pgs_subtitle", language: "eng", isDefault: false, isForced: false, isText: false },
  ],
};

describe("subtitle detection", () => {
  it("lists matching sidecars and embedded text streams without paths", async () => {
    const tracks = await listMediaSubtitles({ mediaPath: media, roots: [root], detail });
    expect(tracks.map(track => [track.source, track.format, track.lang, track.forced, track.hearingImpaired])).toEqual([
      ["sidecar", "vtt", "de", false, true],
      ["sidecar", "srt", "en", true, false],
      ["sidecar", "srt", "und", false, false],
      ["embedded", "subrip", "eng", false, false],
    ]);
    expect(tracks[3]).toMatchObject({ trackId: "embedded-2", default: true, label: "English" });
    expect(JSON.stringify(tracks)).not.toContain(base);
    for (const track of tracks) expect(Object.keys(track)).not.toContain("path");
  });

  it("leaves out image subtitles, symbolic links and other titles", async () => {
    expect(embeddedTextSubtitles(detail).map(track => track.trackId)).toEqual(["embedded-2"]);
    const tracks = await listMediaSubtitles({ mediaPath: media, roots: [base] });
    expect(tracks.map(track => track.lang)).toEqual(["de", "en", "und"]);
    // The longer title owns its own sidecar.
    const other = await listMediaSubtitles({ mediaPath: join(root, "Movie (2020)", "Movie (2020).fr.mkv"), roots: [root] });
    expect(other.map(track => track.lang)).toEqual(["es"]);
  });

  it("finds nothing when the folder cannot be read", async () => {
    expect(await listMediaSubtitles({ mediaPath: join(base, "missing", "x.mkv"), roots: [base] })).toEqual([]);
  });
});

describe("subtitle reads", () => {
  it.each(["le", "be"])("reads UTF-16%s subtitle files with a byte order mark", async endian => {
    const bytes = Buffer.from("\uFEFF" + SRT.replace("Hello there", "日本語"), "utf16le");
    writeFileSync(join(root, "UTF.srt"), endian === "be" ? bytes.swap16() : bytes);
    const location = { mediaPath: join(root, "UTF.mkv"), roots: [root] };
    const [track] = await listMediaSubtitles(location);
    expect(await readSubtitleVtt(location, track!.trackId)).toContain("日本語");
  });

  it("converts an SRT sidecar to WebVTT and passes a VTT sidecar through", async () => {
    const location = { mediaPath: media, roots: [root] };
    const tracks = await listMediaSubtitles(location);
    const srt = await readSubtitleVtt(location, tracks.find(track => track.lang === "en")!.trackId);
    expect(srt).toBe("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nHello there\n\n2\n00:00:03.000 --> 00:00:04.000\nSecond line\n");
    expect(await readSubtitleVtt(location, tracks.find(track => track.format === "vtt")!.trackId)).toBe(VTT);
  });

  it("decodes a Latin-1 sidecar", async () => {
    const folder = join(root, "Latin");
    mkdirSync(folder);
    writeFileSync(join(folder, "Film.mkv"), "x");
    writeFileSync(join(folder, "Film.fr.srt"), Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nCaf\xe9\n", "latin1"));
    const location = { mediaPath: join(folder, "Film.mkv"), roots: [root] };
    const [track] = await listMediaSubtitles(location);
    expect(await readSubtitleVtt(location, track!.trackId)).toContain("Café");
  });

  const sidecarText = async (name: string, bytes: Buffer | string) => {
    const folder = join(root, name);
    mkdirSync(folder);
    writeFileSync(join(folder, `${name}.mkv`), "x");
    writeFileSync(join(folder, `${name}.en.srt`), bytes);
    const location = { mediaPath: join(folder, `${name}.mkv`), roots: [root] };
    const [track] = await listMediaSubtitles(location);
    return readSubtitleVtt(location, track!.trackId);
  };

  it("keeps the punctuation of a Windows-1252 sidecar", async () => {
    // ’ is 0x92, “ and ” are 0x93 and 0x94, … is 0x85, œ is 0x9c.
    const text = Buffer.from("1\r\n00:00:01,000 --> 00:00:02,000\r\nI\x92m not \x93fine\x94\x85 c\x9cur\r\n", "latin1");
    expect(await sidecarText("Quotes", text)).toContain("I’m not “fine”… cœur");
  });

  it("does not show the position tags of an SRT sidecar as text", async () => {
    const vtt = await sidecarText("Position", "1\n00:00:01,000 --> 00:00:02,000\n{\\an8}A sign {\\i1}at{\\i0} the top {smiles}\n");
    expect(vtt).toBe("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nA sign at the top {smiles}\n");
  });

  it("refuses a sidecar over the size bound", async () => {
    const folder = join(root, "Big");
    mkdirSync(folder);
    writeFileSync(join(folder, "Big.mkv"), "x");
    writeFileSync(join(folder, "Big.srt"), Buffer.alloc(MAX_SIDECAR_BYTES + 1, 0x41));
    const location = { mediaPath: join(folder, "Big.mkv"), roots: [root] };
    const [track] = await listMediaSubtitles(location);
    await expect(readSubtitleVtt(location, track!.trackId)).rejects.toMatchObject({ statusCode: 413 });
  });

  it("refuses unknown ids and an image stream", async () => {
    const location = { mediaPath: media, roots: [root], detail };
    await expect(readSubtitleVtt(location, "sidecar-0000000000000000")).rejects.toMatchObject({ statusCode: 404 });
    await expect(readSubtitleVtt(location, "embedded-3")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("reports a failed FFmpeg run without its output", async () => {
    const mediaPath = join(root, "Failing.mkv");
    writeFileSync(mediaPath, "not real media");
    const read = (runner: FfmpegRunner) => readSubtitleVtt({ mediaPath, roots: [root], detail }, "embedded-2", runner);
    await expect(read({ command: "false" })).rejects.toMatchObject({ statusCode: 502 });
    await expect(read({ command: join(base, "no-such-ffmpeg") })).rejects.toMatchObject({ statusCode: 502 });
    const slow = join(base, "slow-ffmpeg");
    writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
    await expect(read({ command: slow, timeoutMs: 100 })).rejects.toMatchObject({ statusCode: 504 });
    const noisy = join(base, "noisy-ffmpeg");
    writeFileSync(noisy, "#!/bin/sh\necho WEBVTT; exec yes cue\n", { mode: 0o755 });
    await expect(read({ command: noisy })).rejects.toMatchObject({ statusCode: 413 });
  });

  it.skipIf(!hasFfmpeg)("extracts embedded subtitle streams with FFmpeg", async () => {
    const folder = join(root, "Embedded");
    mkdirSync(folder);
    const srt = join(base, "embedded.srt");
    writeFileSync(srt, SRT);
    const late = join(base, "late.srt");
    writeFileSync(late, "1\n00:00:04,000 --> 00:00:04,500\nEén regel\n");
    const mkv = join(folder, "Clip.mkv");
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=5",
      "-i", srt, "-i", late, "-map", "0:v", "-map", "1:s", "-map", "2:s", "-c:v", "libx264", "-c:s:0", "srt", "-c:s:1", "ass",
      "-metadata:s:s:0", "language=eng", "-metadata:s:s:1", "language=nld", mkv]);
    const probed = parseFfprobeOutput(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", mkv]).toString()).detail;
    const location = { mediaPath: mkv, roots: [root], detail: probed };
    const tracks = await listMediaSubtitles(location);
    expect(tracks).toEqual([
      expect.objectContaining({ trackId: "embedded-1", source: "embedded", lang: "eng" }),
      expect.objectContaining({ trackId: "embedded-2", source: "embedded", lang: "nld" }),
    ]);
    const vtt = await readSubtitleVtt(location, "embedded-1");
    expect(vtt.startsWith("WEBVTT")).toBe(true);
    expect(vtt).toMatch(/(?:00:)?00:01\.000 --> (?:00:)?00:02\.500/);
    expect(vtt).toContain("Hello there");
    // One run for all tracks gives the same text as one run for each track.
    for (const index of [1, 2]) {
      const alone = execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", mkv, "-map", `0:${index}`, "-c:s", "webvtt", "-f", "webvtt", "pipe:1"]).toString();
      expect(await readSubtitleVtt(location, `embedded-${index}`)).toBe(alone);
    }
    expect(await readSubtitleVtt(location, "embedded-2")).toContain("Eén regel");
  }, 30_000);
});

describe.skipIf(!hasFfmpeg)("subtitles through the index of a film", () => {
  const time = (ms: number, separator = ",") => new Date(ms).toISOString().slice(11, 23).replace(".", separator);
  const srt = (lines: string[], every = 100) => lines.map((line, at) => `${at + 1}\n${time(500 + at * every)} --> ${time(900 + at * every)}\n${line}\n`).join("\n");
  const LINES = ["One", "Twö", `Long ${"text ".repeat(1500)}`, "<i>Four</i>\nsecond row", "Five"];
  // Two lines start together, as in many animation subtitles.
  const ASS = `[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Default,Arial,20\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${
    ["0:00:01.00", "0:00:01.00", "0:00:02.50"].map((start, at) => `Dialogue: ${at},${start},0:00:03.00,Default,,0,0,0,,{\\an8}Sign ${at}`).join("\n")}\n`;
  let count = 0;

  /** A film with two text tracks. Its writer notes these numbers of lines, and the end of the file is empty up to the size of a film. */
  const film = (first: string, noted: { srt?: number; ass?: number }, change?: (bytes: Buffer) => void) => {
    const name = `Index ${++count}`, mediaPath = join(root, `${name}.mkv`), log = join(base, `${name}.log`), command = join(base, `${name}.sh`);
    writeFileSync(join(base, "first.srt"), first);
    writeFileSync(join(base, "second.ass"), ASS);
    // The film starts at 0.75 s. FFmpeg subtracts that from each time.
    execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=64x64:r=10:d=5", "-i", join(base, "first.srt"), "-i", join(base, "second.ass"),
      "-map", "0:v", "-map", "1:s", "-map", "2:s", "-c:v", "libx264", "-c:s", "copy", "-output_ts_offset", "0.75",
      ...noted.srt === undefined ? [] : ["-metadata:s:s:0", `NUMBER_OF_FRAMES=${noted.srt}`],
      ...noted.ass === undefined ? [] : ["-metadata:s:s:1", `NUMBER_OF_FRAMES=${noted.ass}`], mediaPath]);
    const full = [1, 2].map(index => execFileSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", mediaPath, "-map", `0:${index}`, "-c:s", "webvtt", "-f", "webvtt", "pipe:1"]).toString());
    if (change) {
      const bytes = readFileSync(mediaPath);
      change(bytes);
      writeFileSync(mediaPath, bytes);
    }
    truncateSync(mediaPath, MIN_INDEXED_BYTES);
    writeFileSync(command, `#!/bin/bash\necho "$*" >> '${log}'\nexec ffmpeg "$@"\n`, { mode: 0o755 });
    const tracks = { streams: [1, 2].map(index => ({ index, type: "subtitle" as const, codec: "subrip", isDefault: false, isForced: false, isText: true })) };
    return {
      full,
      read: (index: number) => readSubtitleVtt({ mediaPath, roots: [root], detail: tracks }, `embedded-${index}`, { command }),
      /** For each FFmpeg run: does it read the film? */
      runs: () => readFileSync(log, "utf8").trim().split("\n").map(args => args.includes(mediaPath)),
    };
  };

  it("gives the same text as a full read, without a read of the film", async () => {
    const file = film(srt(LINES), { srt: LINES.length, ass: 3 });
    expect(file.full[0]).toContain("Twö");
    expect(file.full[1]).toContain("Sign 1");
    expect(await file.read(1)).toBe(file.full[0]);
    expect(await file.read(2)).toBe(file.full[1]);
    expect(await file.read(1)).toBe(file.full[0]);
    expect(file.runs()).toEqual([false, false]);
  }, 30_000);

  it("reads the film when the index does not hold each noted line", async () => {
    const file = film(srt(LINES), { srt: LINES.length + 1 });
    expect(await file.read(1)).toBe(file.full[0]);
    // That run converted both tracks.
    expect(await file.read(2)).toBe(file.full[1]);
    expect(file.runs()).toEqual([true]);
  }, 30_000);

  it("reads the film when a place in the index is wrong", async () => {
    // CueRelativePosition is the element F0.
    const file = film(srt(LINES), { srt: LINES.length }, bytes => {
      const cues = bytes.lastIndexOf(Buffer.from([0x1c, 0x53, 0xbb, 0x6b])), at = bytes.indexOf(Buffer.from([0xf7, 0x81, 0x02]), cues);
      const place = bytes.indexOf(0xf0, at);
      expect(place - at).toBeLessThan(16);
      bytes[place + 1 + (bytes[place + 1]! & 0x0f)]! ^= 0x40;
    });
    expect(await file.read(1)).toBe(file.full[0]);
    expect(file.runs()).toEqual([true]);
  }, 30_000);

  it("reads the film when the index has another time than the lines", async () => {
    const file = film(srt(LINES), { srt: LINES.length }, bytes => {
      const cues = bytes.lastIndexOf(Buffer.from([0x1c, 0x53, 0xbb, 0x6b])), at = bytes.indexOf(Buffer.from([0xf7, 0x81, 0x02]), cues);
      // CueTime is the element B3, the first one of a point.
      const time = bytes.lastIndexOf(0xb3, at);
      expect(at - time).toBeLessThan(16);
      bytes[time + 1 + (bytes[time + 1]! & 0x0f)]! ^= 1;
    });
    expect(await file.read(1)).toBe(file.full[0]);
    expect(file.runs()).toEqual([true]);
  }, 30_000);

  it("reads the film when that needs less time than a seek for each line", async () => {
    const lines = Array.from({ length: MIN_INDEXED_BYTES / 1024 / 1024 + 1 }, (_, at) => `Line ${at}`);
    const file = film(srt(lines, 10), { srt: lines.length });
    expect(await file.read(1)).toBe(file.full[0]);
    expect(file.runs()).toEqual([true]);
  }, 30_000);
});

/** Three text tracks; the fake FFmpeg below writes one text to each output. */
const threeTracks: MediaProbeDetail = {
  streams: [2, 3, 4].map(index => ({ index, type: "subtitle", codec: "subrip", isDefault: false, isForced: false, isText: true })),
};

describe("shared embedded conversions", () => {
  let count = 0;
  /** A media file and a fake FFmpeg that logs its pid and its arguments, then runs `script`. */
  const fake = (script: string, tracks = threeTracks) => {
    const name = `Shared ${++count}`;
    const mediaPath = join(root, `${name}.mkv`);
    const log = join(base, `${name}.log`);
    const command = join(base, `${name}.sh`);
    writeFileSync(mediaPath, "first version");
    writeFileSync(command, `#!/bin/bash\necho "$$ $*" >> '${log}'\n${script}\n`, { mode: 0o755 });
    const starts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return {
      mediaPath, starts,
      pids: () => starts().map(line => Number(line.split(" ")[0])),
      read: (index: number, runner: FfmpegRunner = {}) =>
        readSubtitleVtt({ mediaPath, roots: [root], detail: tracks }, `embedded-${index}`, { command, ...runner }),
    };
  };
  // Writes "WEBVTT track <n>" to the output of each mapped stream.
  const WRITE_ALL = 'while [ $# -gt 0 ]; do case "$1" in -map) n=${2#0:};; pipe:*) echo "WEBVTT track $n" >&${1#pipe:};; esac; shift; done';
  const until = async (done: () => boolean) => {
    for (let wait = 0; wait < 250 && !done(); wait++) await new Promise(resolveWait => setTimeout(resolveWait, 20));
    expect(done()).toBe(true);
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const status = (read: Promise<string>) => read.catch((error: { statusCode?: number }) => error.statusCode);

  it("converts all tracks in one run and answers later reads from memory", async () => {
    const file = fake(WRITE_ALL);
    expect(await file.read(3)).toBe("WEBVTT track 3\n");
    expect(await file.read(3)).toBe("WEBVTT track 3\n");
    expect(await file.read(2)).toBe("WEBVTT track 2\n");
    expect(await file.read(4)).toBe("WEBVTT track 4\n");
    expect(file.starts()).toHaveLength(1);
  });

  it("reads a changed file again", async () => {
    const file = fake(WRITE_ALL);
    await file.read(2);
    writeFileSync(file.mediaPath, "a longer second version");
    await file.read(2);
    expect(file.starts()).toHaveLength(2);
    utimesSync(file.mediaPath, 1_000, 1_000);
    await file.read(2);
    expect(file.starts()).toHaveLength(3);
  });

  it("shares a running conversion and keeps it when one reader leaves", async () => {
    const file = fake(`sleep 0.5\n${WRITE_ALL}`);
    const leaving = new AbortController();
    const left = status(file.read(2, { signal: leaving.signal }));
    const stays = [file.read(2), file.read(4)];
    await until(() => file.starts().length === 1);
    leaving.abort();
    expect(await left).toBe(499);
    expect(await Promise.all(stays)).toEqual(["WEBVTT track 2\n", "WEBVTT track 4\n"]);
    expect(file.starts()).toHaveLength(1);
  });

  it("finishes a conversion for the read after a seek", async () => {
    const file = fake(`sleep 0.5\n${WRITE_ALL}`);
    const leaving = new AbortController();
    const left = status(file.read(2, { signal: leaving.signal }));
    await until(() => file.starts().length === 1);
    leaving.abort();
    expect(await left).toBe(499);
    expect(await file.read(2)).toBe("WEBVTT track 2\n");
    expect(file.starts()).toHaveLength(1);
    expect(await status(file.read(2, { signal: leaving.signal }))).toBe("WEBVTT track 2\n");
  });

  it("stops a conversion without readers at the time limit", async () => {
    const file = fake("exec sleep 5");
    const leaving = new AbortController();
    const left = status(file.read(2, { signal: leaving.signal, timeoutMs: 1_000 }));
    await until(() => file.starts().length === 1);
    leaving.abort();
    expect(await left).toBe(499);
    expect(alive(file.pids()[0]!)).toBe(true);
    await until(() => !alive(file.pids()[0]!));
  });

  it("bounds conversions and gives the slot of an abandoned one to the next file", async () => {
    const start = () => {
      const file = fake("exec sleep 5");
      const client = new AbortController();
      return { ...file, client, result: status(file.read(2, { signal: client.signal })) };
    };
    const running = Array.from({ length: MAX_RUNNING_CONVERSIONS }, start);
    await until(() => running.every(file => file.starts().length === 1));
    // Nobody waits for a slot, so the abandoned conversion goes on.
    const abandoned = running.shift()!;
    abandoned.client.abort();
    expect(await abandoned.result).toBe(499);
    expect(alive(abandoned.pids()[0]!)).toBe(true);
    // The next file takes its slot.
    const next = start();
    running.push(next);
    await until(() => next.starts().length === 1);
    expect(alive(abandoned.pids()[0]!)).toBe(false);
    // The queue is bounded, but a conversion that already runs can be joined.
    const queued = Array.from({ length: MAX_WAITING_CONVERSIONS }, start);
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
    expect(await start().result).toBe(503);
    const joined = status(next.read(3, { signal: next.client.signal }));
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
    for (const { client } of [...queued, ...running]) client.abort();
    expect(await joined).toBe(499);
    for (const { result } of [...queued, ...running]) expect(await result).toBe(499);
    // A conversion that only waited never starts.
    expect(queued.flatMap(file => file.starts())).toEqual([]);
    // Free the slots for the next tests.
    for (const file of running) for (const pid of file.pids()) process.kill(pid);
  });

  it("keeps the other tracks when one cannot be converted", async () => {
    // Like FFmpeg without a decoder for stream 3: any run that maps it fails.
    const file = fake(`case "$*" in *"-map 0:3 "*) exit 1;; esac\n${WRITE_ALL}`);
    expect(await file.read(2)).toBe("WEBVTT track 2\n");
    expect(await file.read(4)).toBe("WEBVTT track 4\n");
    expect(await status(file.read(3))).toBe(502);
    // One run for all, then one for each track.
    expect(file.starts()).toHaveLength(4);
    expect(await file.read(2)).toBe("WEBVTT track 2\n");
    expect(await file.read(4)).toBe("WEBVTT track 4\n");
    expect(file.starts()).toHaveLength(4);
  });

  it("converts a file with more tracks than one run can hold in two runs", async () => {
    const indexes = Array.from({ length: 40 }, (_, at) => at + 2);
    const file = fake(WRITE_ALL, {
      streams: indexes.map(index => ({ index, type: "subtitle", codec: "subrip", isDefault: false, isForced: false, isText: true })),
    });
    for (const index of indexes) expect(await file.read(index)).toBe(`WEBVTT track ${index}\n`);
    expect(file.starts()).toHaveLength(2);
  });

  it("keeps the other tracks when one is too large", async () => {
    const file = fake(WRITE_ALL.replace(";; esac", () => `; [ $n != 3 ] || head -c ${MAX_CONVERTED_BYTES} /dev/zero >&\${1#pipe:};; esac`));
    expect(await file.read(2)).toBe("WEBVTT track 2\n");
    expect(await status(file.read(3))).toBe(413);
    expect(await file.read(4)).toBe("WEBVTT track 4\n");
    expect(file.starts()).toHaveLength(1);
  });

  it("removes the least recently used track at the size bound", async () => {
    // Each file holds a quarter of the cache: ASCII text, counted as two bytes for each character.
    const size = MAX_CACHED_BYTES / 8;
    const files = Array.from({ length: 5 }, () => fake(`echo WEBVTT; head -c ${size - 7} /dev/zero`, detail));
    const read = (at: number) => files[at]!.read(2);
    for (const at of [0, 1, 2, 3]) expect(await read(at)).toHaveLength(size);
    await read(0);
    expect(files.map(file => file.starts().length)).toEqual([1, 1, 1, 1, 0]);
    await read(4);
    await read(0);
    await read(1);
    expect(files.map(file => file.starts().length)).toEqual([1, 2, 1, 1, 1]);
  });
});

const CATALOG_ID = `existing:${"ab".repeat(32)}`;
const UUID_ID = "0193f5a2-7c1e-7b3a-9f00-123456789abc";

describe("subtitle routes", () => {
  const plugin = [{ trackId: "sub-1", lang: "en", format: "srt", source: "embedded" }];
  const build = (options: { authorized?: boolean; path?: string | null; roots?: string[]; legacy?: boolean } = {}) => {
    let probed = !options.legacy;
    const calls: string[] = [];
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (operation: string, payload: Record<string, unknown>) => {
        calls.push(`${operation}:${String(payload.fileId ?? payload.trackId)}`);
        if (operation === "playback-candidates") return [payload.fileId];
        if (operation === "negotiate") return {
          decision: { mode: "hls", streamOffsetMs: payload.startPositionMs },
          fileId: UUID_ID, trackFallbacks: ["audio", "subtitle"],
        };
        if (operation === "authorize" || operation === "subtitle-inventory") {
          if (options.authorized === false) throw new Error("forbidden: library not visible");
          return operation === "authorize" ? { ok: true } : { tracks: plugin };
        }
        if (operation === "subtitle-content") return { trackId: payload.trackId, format: "srt", content: "plugin content" };
        throw new Error(`unexpected ${operation}`);
      },
      resolvePath: (fileId: string) => [CATALOG_ID, UUID_ID, "file/1"].includes(fileId) ? (options.path === undefined ? media : options.path) : null,
      mediaRoots: async () => options.roots ?? [root],
      probeDetail: () => probed ? detail : { streams: [], durationMs: 5000 },
      prepareProbe: async () => { probed = true; return true; },
    } as never);
    return { app, calls };
  };
  const inventory = "/api/v1/library/file%2F1/subtitles";

  it("refreshes duration-only probe data before listing subtitles", async () => {
    const { app } = build({ legacy: true });
    try {
      expect((await app.inject(inventory)).json().tracks).toContainEqual(expect.objectContaining({ label: "English" }));
    } finally { await app.close(); }
  });

  it("keeps disk subtitles on an offset restart of the selected version", async () => {
    const { app } = build();
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/negotiate/file%2F1",
        payload: { startPositionMs: 3000, canDirectSubtitles: ["vtt"],
          trackPreferences: { subtitle: { lang: "eng", format: "vtt", source: "embedded" } } } });
      expect(response.json()).toMatchObject({
        decision: { subtitleTrackId: `disk.r${UUID_ID}.e2`, streamOffsetMs: 3000 },
        trackFallbacks: ["audio"],
      });
    } finally { await app.close(); }
  });

  it("adds disk tracks to the plugin inventory and serves them as WebVTT", async () => {
    const { app, calls } = build();
    try {
      const listed = await app.inject(inventory);
      expect(listed.statusCode).toBe(200);
      const { tracks } = listed.json() as { tracks: Array<{ trackId: string; format: string; lang: string; source: string }> };
      expect(tracks[0]).toEqual(plugin[0]);
      expect(tracks.slice(1).map(track => [track.format, track.source, track.lang])).toEqual([
        ["vtt", "external", "de"], ["vtt", "external", "en"], ["vtt", "external", "und"], ["vtt", "embedded", "eng"],
      ]);
      expect(listed.body).not.toContain(base);
      const prefix = `disk.b${Buffer.from("file/1").toString("base64url")}.`;
      for (const track of tracks.slice(1)) expect(track.trackId.startsWith(prefix)).toBe(true);
      expect(tracks[4]!.trackId).toBe(`${prefix}e2`);
      calls.length = 0;
      const english = tracks.find(track => track.lang === "en" && track.format === "vtt")!;
      const served = await app.inject(`/api/v1/library/subtitles/${english.trackId}`);
      expect(served.statusCode).toBe(200);
      expect(served.headers["content-type"]).toBe("text/vtt; charset=utf-8");
      expect(served.body).toContain("00:00:01.000 --> 00:00:02.500");
      expect(calls).toEqual(["authorize:file/1"]);
    } finally { await app.close(); }
  });

  it("keeps the plugin content route for other ids", async () => {
    const { app } = build();
    try {
      const response = await app.inject("/api/v1/library/subtitles/sub-1");
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("plugin content");
    } finally { await app.close(); }
  });

  it("keeps the authorization and containment checks", async () => {
    const denied = build({ authorized: false });
    const missing = build({ path: null });
    const escaped = build({ roots: [outside] });
    try {
      expect((await denied.app.inject(inventory)).statusCode).toBe(403);
      // A file without a readable source keeps its plugin tracks.
      expect((await missing.app.inject(inventory)).json()).toEqual({ tracks: plugin });
      expect((await escaped.app.inject(inventory)).json()).toEqual({ tracks: plugin });
      const sidecar = (await build().app.inject(inventory)).json().tracks[2].trackId as string;
      expect((await denied.app.inject(`/api/v1/library/subtitles/${sidecar}`)).statusCode).toBe(403);
      expect((await missing.app.inject(`/api/v1/library/subtitles/${sidecar}`)).statusCode).toBe(404);
      const response = await escaped.app.inject(`/api/v1/library/subtitles/${sidecar}`);
      expect(response.statusCode).toBe(403);
      expect(response.body).not.toContain(base);
    } finally { await Promise.all([denied.app.close(), missing.app.close(), escaped.app.close()]); }
  });

  it("rejects malformed and foreign disk ids", async () => {
    const { app, calls } = build();
    try {
      const encoded = `b${Buffer.from("file/1").toString("base64url")}`;
      for (const id of ["disk.", `disk.${encoded}.sxyz`, `disk.${encoded}.e3x`, `disk.${encoded}..%2F..%2Fetc%2Fpasswd`]) {
        expect((await app.inject(`/api/v1/library/subtitles/${id}`)).statusCode).toBe(404);
      }
      expect(calls).toEqual([]);
      expect((await app.inject(`/api/v1/library/subtitles/disk.${encoded}.e3`)).statusCode).toBe(404);
      const otherFile = `b${Buffer.from("file/2").toString("base64url")}`;
      expect((await app.inject(`/api/v1/library/subtitles/disk.${otherFile}.e2`)).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  for (const [name, fileId, prefix] of [
    ["a catalog id", CATALOG_ID, `disk.x${"ab".repeat(32)}.`],
    ["a UUID", UUID_ID, `disk.r${UUID_ID}.`],
  ] as const) {
    it(`lists and serves tracks of ${name} within the parameter limit`, async () => {
      const { app, calls } = build();
      try {
        const listed = await app.inject(`/api/v1/library/${encodeURIComponent(fileId)}/subtitles`);
        expect(listed.statusCode).toBe(200);
        const disk = (listed.json() as { tracks: Array<{ trackId: string; format: string }> }).tracks.slice(1);
        expect(disk).toHaveLength(4);
        for (const track of disk) {
          expect(track.trackId.startsWith(prefix)).toBe(true);
          expect(track.trackId.length).toBeLessThanOrEqual(100);
          calls.length = 0;
          const served = await app.inject(`/api/v1/library/subtitles/${track.trackId}`);
          if (track.trackId.endsWith(".e2")) {
            // The fixture media is not a real file, so FFmpeg fails; the id still routes.
            expect(served.statusCode).toBe(502);
          } else {
            expect(served.statusCode).toBe(200);
            expect(served.body.startsWith("WEBVTT")).toBe(true);
          }
          expect(calls).toEqual([`authorize:${fileId}`]);
        }
      } finally { await app.close(); }
    });
  }

  it("finishes the conversion of a disconnected client for the next request", async () => {
    const marker = join(base, "http-running");
    const slow = join(base, "http-ffmpeg");
    writeFileSync(slow, `#!/bin/sh\necho $$ >> '${marker}'\nsleep 0.5\necho WEBVTT\n`, { mode: 0o755 });
    const previous = process.env["TANTALAR_FFMPEG_COMMAND"];
    process.env["TANTALAR_FFMPEG_COMMAND"] = slow;
    const { app } = build();
    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const url = `/api/v1/library/subtitles/disk.r${UUID_ID}.e2`;
      const controller = new AbortController();
      const request = fetch(`${address}${url}`, { signal: controller.signal }).catch(() => "aborted");
      for (let wait = 0; wait < 50 && !existsSync(marker); wait++) await new Promise(resolveWait => setTimeout(resolveWait, 20));
      controller.abort();
      expect(await request).toBe("aborted");
      const next = await app.inject(url);
      expect([next.statusCode, next.body]).toEqual([200, "WEBVTT\n"]);
      expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
      // A viewer without access gets no cached text.
      const denied = build({ authorized: false });
      expect((await denied.app.inject(url)).statusCode).toBe(403);
      await denied.app.close();
    } finally {
      if (previous === undefined) delete process.env["TANTALAR_FFMPEG_COMMAND"];
      else process.env["TANTALAR_FFMPEG_COMMAND"] = previous;
      await app.close();
    }
  });
});
