// Run inside the actual container. Use only its shipped code and Node built-ins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:tls";

const [, , phase, version, revision] = process.argv;
const base = "http://127.0.0.1:8790";
const headers = { "content-type": "application/json" };
async function api(path, body) {
  const response = await fetch(base + "/api/v1" + path, {
    headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  assert(response.ok, path + " returned " + response.status);
  if (path === "/auth/login") {
    headers.cookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  }
  return response.json();
}

for (let attempt = 0; attempt < 60; attempt++) {
  const ready = await fetch(base + "/readyz").catch(() => null);
  if (ready?.ok) break;
  if (attempt === 59) throw new Error("Server did not become ready");
  await delay(1000);
}
const identity = await api("/version");
assert.equal(identity.version, version);
if (phase !== "baseline") {
  assert.equal(identity.build.commit, revision);
  assert.equal(identity.build.version, version);
  // Compare the actual migration ledger to a clean migration of the shipped code.
  const { openDatabase, migrate } = await import("./packages/db/dist/index.js");
  const scratch = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
  const expected = await migrate(scratch);
  await scratch.destroy();
  assert(expected.length > 0);
  const db = new DatabaseSync("/data/tantalar.db", { readOnly: true });
  assert.deepEqual(db.prepare("SELECT name FROM kysely_migration ORDER BY name").all().map(row => row.name), expected);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  db.close();
  console.log("Verified migrations through", expected.at(-1));
}
const admin = { username: "test-admin", password: "release-test-only" };
const firstBoot = phase === "fresh" || phase === "baseline";
assert.equal((await api("/bootstrap/status")).required, firstBoot);
if (firstBoot) await api("/bootstrap/admin", admin);
headers["x-csrf-token"] = (await api("/auth/login", admin)).csrfToken;
assert(headers["x-csrf-token"]);
if (phase === "fresh") await testMedia();

async function testMedia() {
  const { TlsNntpTransport } = await import("./plugins/usenet-native/dist/nntp.js");
  const { decodeYenc } = await import("./plugins/usenet-native/dist/engine.js");
  const { encodeYenc } = await import("./plugins/usenet-native/dist/fixtures.js");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-movflags", "+faststart", "/tmp/sample.mp4"]);
  const video = readFileSync("/tmp/sample.mp4");
  const body = encodeYenc(video, "Sample.mp4", 1, 1).replace(/^\./gm, "..");
  const cert = readFileSync("/tmp/localhost-cert.pem");
  const server = createServer({ cert, key: readFileSync("/tmp/localhost-key.pem") }, socket => {
    socket.write("200 test server\r\n");
    let request = "";
    socket.on("data", chunk => {
      request += chunk;
      if (request === "ARTICLE <sample@fixture.invalid>\r\n") {
        socket.write("220 article follows\r\n\r\n" + body + ".\r\n", "latin1");
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new TlsNntpTransport({ host: "127.0.0.1", port: server.address().port, tls: true, ca: cert });
  const rootPath = "/data/movies";
  mkdirSync(rootPath);
  try {
    const article = await client.article("sample@fixture.invalid");
    const { data } = decodeYenc(article.body);
    assert.deepEqual(data, video);
    writeFileSync(rootPath + "/Sample.2026.mp4", data);
    writeFileSync(rootPath + "/Film.2026.mp4", data);
  } finally {
    await client.close();
    server.close();
  }
  const { library } = await api("/libraries", { name: "Sample", rootPath, kind: "movie" });
  await api("/libraries/" + library.id + "/rescan", {});
  const { items } = await api("/library");
  assert.equal(items.length, 1);
  const url = base + "/api/v1/stream/" + items[0].fileId;
  const full = await fetch(url, { headers: { cookie: headers.cookie } });
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), video);
  const stream = await fetch(url, {
    headers: { cookie: headers.cookie, range: "bytes=0-1023" },
  });
  assert.equal(stream.status, 206);
  assert.deepEqual(Buffer.from(await stream.arrayBuffer()), video.subarray(0, 1024));
  console.log("Verified NNTP download, library scan and playback range");
}
