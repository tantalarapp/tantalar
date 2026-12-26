/**
 * A sudden stop of the whole server while a viewer saves positions: the real
 * server process, a real SQLite file, HTTP requests, and `kill -9` of the
 * server together with its plugins.
 *
 * One viewer sends one request after the other. For this order, a position is
 * in the database when its reply arrives. A stop can lose only the request
 * that has no reply yet.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { LibraryRepository, MediaCatalogRepository, migrate, openDatabase } from "@tantalar/db";
import { AuthService } from "../apps/server/src/auth.js";

const SERVING = "dev.tantalar.plugin.serving";
const LOGIN = { username: "admin", password: "password-admin-1" };
const DURATION = 6_000_000;
const TITLES = 100;
const dir = mkdtempSync(join(tmpdir(), "tantalar-sudden-stop-"));
const file = join(dir, "tantalar.db");
const configFile = join(dir, "tantalar.yaml");
const fileIds: string[] = [];
let server: Awaited<ReturnType<typeof startServer>> | undefined;
let session: Record<string, string> | undefined;

beforeAll(async () => {
  const db = await openDatabase({ dialect: "sqlite", sqlitePath: file });
  await migrate(db);
  await new AuthService(db).createUser(LOGIN.username, LOGIN.password, "admin");
  const { id } = await new LibraryRepository(db).create({ name: "Films", kind: "movie", rootPath: join(dir, "films") });
  const catalog = new MediaCatalogRepository(db);
  for (let i = 0; i < TITLES; i++) {
    await catalog.put({ libraryId: id, itemKey: `movie-${i}`, versionId: "default", path: join(dir, "films", `Film ${i}.mkv`),
      quality: "1080p", method: "existing", sourceHash: `hash-${i}` });
  }
  fileIds.push(...(await catalog.listByLibrary(id)).map(record => record.fileId));
  await db.destroy();
  // JSON is valid YAML. Only the serving plugin starts, so that each start is short.
  const off = ["fixture-indexer", "fixture-download-client", "usenet-native", "torrent-native", "library", "metadata-tmdb-tvdb", "movies", "series", "vpn-manager"];
  writeFileSync(configFile, JSON.stringify({
    server: { host: "127.0.0.1", port: 0 },
    database: { dialect: "sqlite", sqlite: { path: file } },
    plugins: { set: Object.fromEntries(off.map(name => [`dev.tantalar.plugin.${name}`, { enabled: false }])), requiredCapabilities: [] },
  }));
});
afterAll(async () => {
  if (server) await server.stop("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

async function startServer() {
  // Its own process group: one signal then stops the server and its plugins at the same moment.
  const child: ChildProcess = spawn(process.execPath, [resolve("apps/server/dist/main.js")], {
    detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TANTALAR_CONFIG_FILE: configFile },
  });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  const url = await new Promise<string>((done, fail) => {
    let output = "";
    child.stdout!.on("data", chunk => {
      const found = /listening on (http:\S+)/.exec(output += chunk);
      if (found) done(found[1]!);
    });
    void exited.then(() => fail(new Error(`server stopped at its start: ${output.slice(-500)}`)));
  });
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...session }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    if (response.status !== 200) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return { headers: response.headers, json: JSON.parse(text) };
  };
  if (!session) {
    const { headers, json } = await send("POST", "/api/v1/auth/login", LOGIN);
    session = { cookie: headers.getSetCookie().map(value => value.split(";")[0]).join("; "), "x-csrf-token": json.csrfToken };
  }
  return {
    url, send,
    async stop(signal: "SIGKILL" | "SIGTERM") {
      // The plugins are in the group too, so a normal stop signals only the server, as Docker does.
      try { process.kill(signal === "SIGKILL" ? -child.pid! : child.pid!, signal); } catch { /* already stopped */ }
      await exited;
    },
  };
}

/** Reads the closed database file, as the next start finds it. */
function savedDocuments() {
  const db = new Database(file, { readonly: true });
  try {
    const read = (key: string) => {
      const row = db.prepare("SELECT doc FROM plugin_documents WHERE plugin_id = ? AND doc_key = ?").get(SERVING, key) as { doc: string } | undefined;
      return row && JSON.parse(row.doc);
    };
    return { state: read("state"), journal: read("watch-journal") };
  } finally { db.close(); }
}

describe("a sudden stop of the server", () => {
  /** What the server confirmed: a position, or a watched mark. */
  const confirmed = new Map<string, number | "watched">();
  /** The one request without a reply. After a stop, its old or its new value is correct. */
  let open: { fileId: string; value: number | "watched" } | undefined;

  const request = async (fileId: string, value: number | "watched") => {
    open = { fileId, value };
    if (value === "watched") await server!.send("POST", `/api/v1/library/${fileId}/watched`, { watched: true });
    else await server!.send("POST", `/api/v1/library/${fileId}/resume`, { positionMs: value, durationMs: DURATION, allowRewind: true });
    confirmed.set(fileId, value);
    open = undefined;
  };
  const check = async (moment: string) => {
    const { json } = await server!.send("GET", "/api/v1/history");
    const found = new Map<string, number | "watched">(json.history.map((row: { fileId: string; positionMs: number; completed: boolean }) =>
      [row.fileId, row.completed ? "watched" : row.positionMs]));
    // The open request can be complete. Then its new value is the correct one from now on.
    if (open && found.get(open.fileId) === open.value) confirmed.set(open.fileId, open.value);
    open = undefined;
    expect(Object.fromEntries(found), moment).toEqual(Object.fromEntries(confirmed));
  };

  it("keeps each confirmed position and mark through 10 stops during saves", async () => {
    let step = 0, withJournal = 0, withoutJournal = 0;
    // The number of saves before each stop. More than 64 titles also reach the limit of the journal.
    for (const saves of [3, 90, 14, 41, 1, 75, 26, 8, 58, 19]) {
      server = await startServer();
      await check(`start before ${saves} saves`);
      const next = () => {
        step++;
        const fileId = fileIds[(step * 7) % TITLES]!;
        return request(fileId, step % 9 === 0 ? "watched" : 1_000 * step);
      };
      for (let i = 0; i < saves; i++) {
        await next();
        // Another change of the state makes the next write a full document.
        if (step % 25 === 0) await server.send("POST", `/api/v1/library/${fileIds[0]}/subtitles`, { lang: "eng", format: "srt", content: "text" });
      }
      // Stop while one more save is on its way: before it arrives, during its write, or after it.
      const last = next().catch(() => undefined);
      await new Promise(done => setTimeout(done, step % 7));
      await server.stop("SIGKILL");
      await last;
      const { state, journal } = savedDocuments();
      if (journal?.revision === state.revision) withJournal++;
      else withoutJournal++;
    }
    server = await startServer();
    await check("last start");
    expect(confirmed.size).toBe(TITLES);
    // Without this, the test would not show that the journal survives.
    expect(withJournal).toBeGreaterThan(5);
    expect(withJournal + withoutJournal).toBe(10);
  }, 60_000);

  it("leaves everything in the document that an older release reads, at a normal stop", async () => {
    await request(fileIds[0]!, 123_000);
    await server!.stop("SIGTERM");
    const { state, journal } = savedDocuments();
    // The last position went to the journal. The stop then wrote a full document, so the journal has no use now.
    expect(journal.resumes).toContainEqual([expect.stringContaining(fileIds[0]!), expect.objectContaining({ positionMs: 123_000 })]);
    expect(state.revision).not.toBe(journal.revision);
    const positions = new Map(state.resumes.map((row: { fileId: string; positionMs: number }) => [row.fileId, row.positionMs]));
    for (const [fileId, value] of confirmed) if (value !== "watched") expect(positions.get(fileId), fileId).toBe(value);
    expect(state.watched.filter((row: { watched: boolean }) => row.watched).length).toBeGreaterThanOrEqual([...confirmed.values()].filter(value => value === "watched").length);
    server = await startServer();
    await check("start after a normal stop");
  });

  it("does this first, because Docker ends a stop that takes too long", async () => {
    await request(fileIds[1]!, 234_000);
    // A request that never ends holds the stop for 5 seconds.
    const { hostname, port } = new URL(server!.url);
    const slow = connect(Number(port), hostname).on("error", () => undefined);
    slow.write("POST /api/v1/auth/login HTTP/1.1\r\nhost: tantalar\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{");
    await server!.send("GET", "/api/v1/history");
    const stopped = server!.stop("SIGTERM");
    const saved = () => savedDocuments().state.resumes.some((row: { fileId: string; positionMs: number }) => row.fileId === fileIds[1] && row.positionMs === 234_000);
    for (let waited = 0; waited < 4_000 && !saved(); waited += 100) await new Promise(done => setTimeout(done, 100));
    await server!.stop("SIGKILL");
    await stopped;
    slow.destroy();
    expect(saved()).toBe(true);
    server = await startServer();
    await check("start after a stop that took too long");
  });
});
