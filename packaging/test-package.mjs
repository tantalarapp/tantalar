#!/usr/bin/env node
// Use a finished package the way a new user does, on the system that it is for.
//
//   node packaging/test-package.mjs <server folder> [folder with the media tools]
//
// The second argument saves the download of the tools when they are already there.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const app = resolve(process.argv[2]);
const windows = process.platform === "win32";
const node = join(app, "runtime", windows ? "node.exe" : "node");
const { version } = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
const { commit } = JSON.parse(readFileSync(join(app, "build.json"), "utf8"));
// A space and an accent: real home folders have them.
const home = join(realpathSync(mkdtempSync(join(tmpdir(), "tantalar-package-"))), "Tantalar für dich");
// Windows and macOS also open "Media" as "media". People type both.
const media = join(home, "..", process.platform === "linux" ? "Media" : "media");
const tools = join(home, "tools");
const config = join(home, "config", "tantalar.yaml");
mkdirSync(join(home, "..", "Media"), { recursive: true });
if (process.argv[3]) cpSync(resolve(process.argv[3]), tools, { recursive: true });

// Only what a program gets when a user opens it: no Node.js, FFmpeg or 7-Zip in PATH.
const systemPath = windows ? [join(process.env.SystemRoot, "System32"), process.env.SystemRoot].join(delimiter) : "/usr/bin:/bin";
const keep = ["SystemRoot", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HOME", "TMPDIR", "TANTALAR_TOOLS_MIRROR"];
const env = {
  ...Object.fromEntries(keep.filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
  PATH: systemPath, TANTALAR_HOME: home, TANTALAR_APP: "1", TANTALAR_MEDIA_ROOTS: media,
};

let child;
async function start() {
  child = spawn(node, [join(app, "packaging", "launch.mjs")], { env, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit").then(([code]) => code);
  const events = [];
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.startsWith("@tantalar ")) continue;
    const event = JSON.parse(line.slice(10));
    events.push(event);
    assert.notEqual(event.status, "error", event.message);
    if (event.status !== "ready") continue;
    child.stdout.resume();
    return { events, url: event.url, async stop() {
      child.stdin.end();
      const code = await Promise.race([exited, delay(30_000, "still running", { ref: false })]);
      assert.equal(code, 0, "Closing the app must stop the server");
    } };
  }
  throw new Error(`The server stopped with code ${await exited} before it was ready`);
}

const session = { "content-type": "application/json" };
let base;
async function api(path, body) {
  const response = await fetch(`${base}/api/v1${path}`, { headers: session, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  assert(response.ok, `${path} returned ${response.status}: ${response.ok ? "" : await response.text()}`);
  if (path === "/auth/login") session.cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  return response.headers.get("content-type")?.includes("json") ? response.json() : Buffer.from(await response.arrayBuffer());
}
async function until(what, check) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await check().catch(() => null);
    if (result) return result;
    await delay(500);
  }
  throw new Error(`Timed out: ${what}`);
}

// Test packages trust a test key (packaging/test-release.mjs). A real one trusts only these two.
const { RELEASE_KEYS } = await import(pathToFileURL(join(app, "apps/server/dist/update-feed.js")).href);
assert.deepEqual(RELEASE_KEYS, {
  "tantalar-release-v1": "MCowBQYDK2VwAyEA4XY3KXcjl3nvC7eRTXe/BpDUCiBr1yjrjwmiBEVulMs=",
  "tantalar-release-spare-v1": "MCowBQYDK2VwAyEAANm73Vh+ZVBPYa5pLO+Kb72keLd3XC6KYHj0S5TI1sY=",
});

try {
  // The first start writes the settings. The test then moves to a free port.
  execFileSync(node, [join(app, "packaging", "launch.mjs"), "prepare"], { env, stdio: ["ignore", "ignore", "inherit"] });
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  const settings = readFileSync(config, "utf8");
  assert.match(settings, /^  port: 8790$/m);
  writeFileSync(config, settings.replace("port: 8790", `port: ${port}`).replace("host: 0.0.0.0", "host: 127.0.0.1"));

  let server = await start();
  base = server.url;
  assert.equal(base, `http://localhost:${port}`);
  await until("readiness", async () => (await fetch(`${base}/readyz`)).ok);
  const identity = await api("/version");
  assert.deepEqual([identity.version, identity.build.version, identity.build.commit], [version, version, commit]);
  assert.match(await (await fetch(base)).text(), /<title>Tantalar/);
  const admin = { username: "test-admin", password: "package-test-only" };
  assert.equal((await api("/bootstrap/status")).required, true);
  await api("/bootstrap/admin", admin);
  session["x-csrf-token"] = (await api("/auth/login", admin)).csrfToken;
  console.log("ok  first start, web page and admin account");

  const ffmpeg = join(tools, windows ? "ffmpeg.exe" : "ffmpeg");
  execFileSync(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24", "-f", "lavfi", "-i", "sine=frequency=440",
    "-t", "6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", join(media, "Test.Film.2026.mkv")]);
  const { folders } = await api(`/libraries/folders?path=${encodeURIComponent(media)}`);
  assert(Array.isArray(folders));
  const { library } = await api("/libraries", { name: "Films", rootPath: media, kind: "movie" });
  await api(`/libraries/${library.id}/rescan`, {});
  const item = await until("library scan", async () => (await api("/library")).items[0]);
  const range = await fetch(`${base}/api/v1/stream/${item.fileId}`, { headers: { cookie: session.cookie, range: "bytes=0-1023" } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), readFileSync(join(media, "Test.Film.2026.mkv")).subarray(0, 1024));
  console.log("ok  library scan and direct play");

  const { decision } = await api(`/negotiate/${item.fileId}`, { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"], canDirectSubtitles: [], playback: { mode: "transcode" } });
  assert.equal(decision.mode, "hls");
  await api(`/hls/${decision.sessionId}/start`, {});
  const playlist = await until("converted video", async () => {
    const text = String(await api(`/hls/${decision.sessionId}/0/playlist.m3u8`));
    return /^[^#].*\.ts$/m.test(text) && text;
  });
  const segment = await api(`/hls/${decision.sessionId}/0/${/^[^#].*\.ts$/m.exec(playlist)[0]}`);
  assert.equal(segment[0], 0x47, "An MPEG-TS segment starts with a sync byte");
  await fetch(`${base}/api/v1/playback-session/${decision.sessionId}`, { method: "DELETE", headers: { cookie: session.cookie, "x-csrf-token": session["x-csrf-token"] } });
  console.log("ok  video conversion");

  await testDownloads();
  console.log("ok  unpack and repair");

  await server.stop();
  assert.equal(existsSync(join(home, "before-update")), false);
  writeFileSync(join(home, "installed-version"), "0.0.0\n");
  server = await start();
  assert.equal(readFileSync(join(home, "before-update", "version"), "utf8"), "0.0.0\n");
  assert(readdirSync(join(home, "before-update")).includes("tantalar.db"));
  assert.equal((await api("/bootstrap/status")).required, false);
  await api("/auth/login", admin);
  assert.equal((await api("/library")).items.length, 1);
  await server.stop();
  console.log("ok  update keeps the account, the library and a copy of the database");
} finally {
  child?.stdin.end();
  await Promise.race([child?.exitCode === null && once(child, "exit"), delay(30_000, undefined, { ref: false })]);
  // Windows cannot delete a file in use. That must not hide the first error.
  try { rmSync(join(home, ".."), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (error) { console.error(error.message); }
}

/** The packaged download plugin unpacks and repairs with the packaged tools. */
async function testDownloads() {
  const work = join(home, "..", "work");
  mkdirSync(join(work, "Release"), { recursive: true });
  const video = join(work, "Release", "Movie.mkv");
  cpSync(join(media, "Test.Film.2026.mkv"), video);
  const tool = (name) => join(tools, windows ? `${name}.exe` : name);
  execFileSync(tool(windows ? "7z" : "7zz"), ["a", "release.7z", "Release"], { cwd: work, stdio: "ignore" });
  execFileSync(tool("par2"), ["c", "-q", "-s1024", "-c64", "release.par2", "release.7z"], { cwd: work, stdio: "ignore" });
  const damaged = readFileSync(join(work, "release.7z"));
  damaged.fill(0, 5000, 9000);
  writeFileSync(join(work, "release.7z"), damaged);
  const script = `
    const { ArchiveUnpacker, Par2FileRepairer } = await import(${JSON.stringify(pathToFileURL(join(app, "plugins/usenet-native/dist/postprocess.js")).href)});
    const steps = new Set(), work = process.argv[1];
    await new Par2FileRepairer(1e9, 0).repair(work, ["release.7z"], undefined, ({ step, percent }) => { if (percent > 0) steps.add(step); });
    const { files } = await new ArchiveUnpacker(1e9, 0).unpack(work + "/release.7z", work + "/out");
    console.log(JSON.stringify({ steps: [...steps], files }));`;
  const output = execFileSync(node, ["--input-type=module", "-e", script, work], { env: { ...env, PATH: [tools, systemPath].join(delimiter) }, encoding: "utf8" });
  const result = JSON.parse(output);
  console.log("    repair steps:", result.steps.join(", "));
  assert(result.steps.includes("scanning") && result.steps.includes("rebuilding"), "PAR2 progress is not readable");
  assert.deepEqual(readFileSync(join(work, "out", "Release", "Movie.mkv")), readFileSync(video));
}
