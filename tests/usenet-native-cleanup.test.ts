/**
 * Automatic removal of native Usenet staging after a verified import.
 * Only temporary fixture folders are used. Each refusal case proves that the
 * files and the record survive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const fixture = vi.hoisted(() => ({ articles: new Map<string, string>() }));

// Production uses TLS NNTP; these tests serve legal synthetic articles from memory.
vi.mock("../plugins/usenet-native/src/nntp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/nntp.js")>();
  const { MemoryNntpTransport } = await import("../plugins/usenet-native/src/engine.js");
  class FixtureTransport extends MemoryNntpTransport {
    constructor(server: ConstructorParameters<typeof MemoryNntpTransport>[0]) {
      super(server, fixture.articles);
    }
  }
  return { ...actual, TlsNntpTransport: FixtureTransport };
});

import plugin, { setPassTime } from "../plugins/usenet-native/src/plugin.js";
import { makeSyntheticNzb, yencBodyFor } from "../plugins/usenet-native/src/fixtures.js";

const CLIENT = "dev.tantalar.capability.download-client";
const ENGINE = "dev.tantalar.capability.usenet.engine";
const SERVER = {
  id: "fixture",
  name: "Fixture",
  host: "127.0.0.1",
  port: 563,
  tls: "implicit",
  username: "fixture",
  passwordEnv: "TANTALAR_SECRET_TEST_USENET_PASSWORD",
  priority: 0,
  connections: 1,
};

interface Stored {
  itemKey: string;
  title: string;
  jobId: string;
  nzbPath: string;
  downloadPath: string;
  queuePosition: number;
  resume?: { cursor: number; segmentsDone: number; receivedBytes: number; warnings: string[]; files: Array<{ fileName: string; bytesWritten: number; declaredCrc: string | null }> };
  failedReason?: string;
  ownershipConflict?: string;
  stagingOwned?: boolean;
}
interface Status {
  downloadId: string;
  itemKey: string;
  state: string;
  receivedBytes?: number;
  error?: string;
}

let root: string;
let downloads: string;
let nzbs: string;
let docs: Map<string, unknown>;
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const stored = () => (docs.get("resume-state") as { jobs: Record<string, Stored>; seq: number }).jobs;

function nzb(name: string, dir = nzbs, fileCount = 3) {
  const made = makeSyntheticNzb(dir, name, { fileCount, fileBytes: 4 * 1024 });
  for (const [index, fileName] of made.fileNames.entries()) {
    fixture.articles.set(`<synthetic-${name}-${index + 1}@fixture.invalid>`, yencBodyFor(made.payloads, fileName));
  }
  return made;
}

/** A record written by an earlier process. */
function legacy(itemKey: string, jobId: string, nzbPath: string, downloadId: string, queuePosition: number, resumeFile = "old.part1"): Stored {
  return {
    itemKey,
    title: itemKey,
    jobId,
    nzbPath,
    downloadPath: join(downloads, downloadId),
    queuePosition,
    resume: { cursor: 0, segmentsDone: 0, receivedBytes: 0, warnings: [], files: [{ fileName: resumeFile, bytesWritten: 0, declaredCrc: null }] },
  };
}

async function mount(): Promise<void> {
  await plugin.mount!(ctx);
  mounted = true;
}
async function unmount(): Promise<void> {
  if (mounted) await plugin.unmount!(ctx);
  mounted = false;
}
async function add(itemKey: string, nzbPath: string): Promise<Status> {
  return (await client("add", { kind: "nzb", itemKey, title: itemKey, sourceUrl: nzbPath })) as Status;
}
async function advance(): Promise<Status[]> {
  return ((await client("advance")) as { downloads: Status[] }).downloads;
}

beforeEach(() => {
  setPassTime(0); // One group of articles for each `advance`.
  // The worker interval would advance jobs between assertions; the tests drive it explicitly.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = mkdtempSync(join(tmpdir(), "tantalar-usenet-cleanup-"));
  downloads = join(root, "downloads");
  nzbs = join(root, "nzb");
  mkdirSync(downloads);
  mkdirSync(nzbs);
  fixture.articles.clear();
  process.env.TANTALAR_SECRET_TEST_USENET_PASSWORD = "fixture-password";
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], maxConcurrent: 2, servers: [SERVER] });
  docs = new Map();
  ctx = {
    pluginId: "dev.tantalar.plugin.usenet-native",
    config: {},
    emit: async () => undefined,
    log: () => undefined,
    invoke: async () => ({ allowDispatch: true }),
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});

afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

interface Cleanup { cleaned: boolean; removedFiles: number; reason?: string }
const cleanup = async (downloadId: string, destinationPath: string, sourcePath = join(downloads, downloadId, "movie.mkv")) =>
  (await client("cleanup-imported", { downloadId, destinationPath, sourcePath })) as Cleanup;

/** Complete one fresh download and give it an imported copy outside the download root. */
async function completed(name: string, names = ["movie.mkv", "movie.r00", "movie.r01"]): Promise<{ id: string; dir: string; files: string[]; destination: string }> {
  const fileCount = names.length;
  const made = nzb(name, nzbs, fileCount);
  let xml = readFileSync(made.nzbPath, "utf8");
  for (const [index, original] of made.fileNames.entries()) {
    const filename = names[index]!;
    xml = xml.replace(original, filename);
    fixture.articles.set(`<synthetic-${name}-${index + 1}@fixture.invalid>`,
      yencBodyFor(new Map([[filename, made.payloads.get(original)!]]), filename));
  }
  writeFileSync(made.nzbPath, xml);
  const { downloadId } = await add(`movie:${name}`, made.nzbPath);
  for (let step = 0; step < fileCount + 1 && (await status(downloadId)).state !== "completed"; step++) await advance();
  expect((await status(downloadId)).state).toBe("completed");
  const files = ((await client("completed-files", { downloadId })) as { files: Array<{ path: string }> }).files.map((file) => file.path);
  expect(files).toHaveLength(fileCount);
  const destination = join(library, `${name}.mkv`);
  writeFileSync(destination, "imported copy");
  return { id: downloadId, dir: join(downloads, downloadId), files, destination };
}

let library: string;

describe("usenet-native staging cleanup after a verified import", () => {
  beforeEach(() => {
    library = join(root, "library");
    mkdirSync(library);
  });

  it("removes only the owned staging of a verified import and keeps every other file", async () => {
    await mount();
    const unrelated = join(downloads, "unrelated.txt");
    writeFileSync(unrelated, "person's file");
    const torrentData = join(downloads, "torrent-seed");
    mkdirSync(torrentData);
    writeFileSync(join(torrentData, "seeding.mkv"), "seeding");
    const done = await completed("gremlins");
    const other = await add("movie:elf-me", nzb("elf-me").nzbPath);
    await advance();
    expect((await status(other.downloadId)).state).toBe("downloading");
    const otherFiles = readdirSync(join(downloads, other.downloadId));
    expect(otherFiles.length).toBeGreaterThan(0);

    expect(await cleanup(done.id, done.destination)).toEqual({ cleaned: true, removedFiles: 3 });
    expect(done.files.some((file) => existsSync(file))).toBe(false);
    expect(existsSync(done.dir)).toBe(false);
    expect(stored()[done.id]).toBeUndefined();
    await expect(status(done.id)).rejects.toThrow(/unknown download/);
    expect(existsSync(done.destination)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(join(torrentData, "seeding.mkv"))).toBe(true);
    expect(readdirSync(join(downloads, other.downloadId))).toEqual(otherFiles);
    expect((await status(other.downloadId)).state).toBe("downloading");

    // A second call is harmless.
    expect((await cleanup(done.id, done.destination)).cleaned).toBe(false);
  });

  it("removes the imported video and archive volumes but preserves sidecars and other media", async () => {
    await mount();
    const names = ["movie.mkv", "movie.r00", "movie.srt", "movie.nfo", "bonus.webm", "other.mpg", "other.m2ts"];
    const done = await completed("sidecars", names);
    expect((await cleanup(done.id, done.destination, join(done.dir, "wrong.mkv"))).cleaned).toBe(false);
    expect(done.files.every(file => existsSync(file))).toBe(true);
    expect(await cleanup(done.id, done.destination)).toEqual({ cleaned: true, removedFiles: 2 });
    expect(readdirSync(done.dir).sort()).toEqual(names.slice(2).sort());
    expect(existsSync(done.destination)).toBe(true);
  });

  it("removes the staging of an imported .m2ts video", async () => {
    await mount();
    const done = await completed("bluray", ["movie.m2ts"]);
    expect(await cleanup(done.id, done.destination, join(done.dir, "movie.m2ts"))).toMatchObject({ cleaned: true, removedFiles: 1 });
  });

  it("keeps the library copy when the import hardlinked a staging file", async () => {
    await mount();
    const done = await completed("hardlinked");
    rmSync(done.destination);
    linkSync(done.files[0]!, done.destination);
    expect((await cleanup(done.id, done.destination)).cleaned).toBe(true);
    expect(existsSync(done.destination)).toBe(true);
    expect(existsSync(done.dir)).toBe(false);
  });

  it("keeps a file and folder that the download did not write", async () => {
    await mount();
    const done = await completed("extra");
    const nested = join(done.dir, "Subs");
    mkdirSync(nested);
    writeFileSync(join(nested, "person.srt"), "added by a person");
    expect(await cleanup(done.id, done.destination)).toEqual({ cleaned: true, removedFiles: 3 });
    expect(done.files.some((file) => existsSync(file))).toBe(false);
    expect(existsSync(join(nested, "person.srt"))).toBe(true);
  });

  it("keeps active, paused and failed downloads", async () => {
    await mount();
    const destination = join(library, "copy.mkv");
    writeFileSync(destination, "copy");

    const queued = await add("movie:queued", nzb("queued").nzbPath);
    expect((await cleanup(queued.downloadId, destination)).reason).toMatch(/not complete/);
    await advance();
    expect((await status(queued.downloadId)).state).toBe("downloading");
    expect((await cleanup(queued.downloadId, destination)).reason).toMatch(/not complete/);

    await client("pause", { downloadId: queued.downloadId });
    expect((await cleanup(queued.downloadId, destination)).reason).toMatch(/not complete/);
    expect(readdirSync(join(downloads, queued.downloadId)).length).toBeGreaterThan(0);

    const failing = nzb("failing");
    const failed = await add("movie:failing", failing.nzbPath);
    for (const id of failing.messageIds) fixture.articles.delete(id);
    for (let step = 0; step < 3; step++) await advance();
    expect((await status(failed.downloadId)).state).toBe("failed");
    expect((await cleanup(failed.downloadId, destination)).cleaned).toBe(false);
    expect(stored()[failed.downloadId]).toBeDefined();
    expect(stored()[queued.downloadId]).toBeDefined();
    expect(existsSync(join(downloads, failed.downloadId))).toBe(true);
  });

  it("keeps staging when the import destination is missing, not absolute, a link to staging or inside staging", async () => {
    await mount();
    const done = await completed("unverified");
    expect((await cleanup(done.id, join(library, "missing.mkv"))).reason).toMatch(/cannot be checked/);
    expect((await cleanup(done.id, "")).reason).toMatch(/not an absolute path/);
    expect((await cleanup(done.id, "relative.mkv")).reason).toMatch(/not an absolute path/);
    expect((await cleanup(done.id, done.files[0]!)).reason).toMatch(/inside the staging folder/);
    const link = join(library, "link.mkv");
    symlinkSync(done.files[1]!, link);
    expect((await cleanup(done.id, link)).reason).toMatch(/inside the staging folder/);
    expect(done.files.every((file) => existsSync(file))).toBe(true);
    expect((await status(done.id)).state).toBe("completed");
  });

  it("keeps a folder that already had entries before the download started", async () => {
    await mount();
    // A reset resume document numbers the next download un-0001 again.
    const reused = join(downloads, "un-0001");
    mkdirSync(reused);
    writeFileSync(join(reused, "older-release.mkv"), "older");
    const done = await completed("reused");
    expect(done.id).toBe("un-0001");
    expect(stored()[done.id]!.stagingOwned).toBeUndefined();
    expect((await cleanup(done.id, done.destination)).reason).toMatch(/not created by this download/);
    expect(existsSync(join(reused, "older-release.mkv"))).toBe(true);
    expect(done.files.every((file) => existsSync(file))).toBe(true);
  });

  it("keeps old, ambiguous and restore-failed records, also after they complete", async () => {
    // A record from an older build has no staging marker.
    const old = nzb("old-build", nzbs, 1);
    const legacyRecord = legacy("movie:old-build", "un-0009", old.nzbPath, "un-0002", 1, old.fileNames[0]);
    delete legacyRecord.resume;
    docs.set("resume-state", { seq: 2, jobs: { "un-0002": legacyRecord } });
    await mount();
    await advance();
    expect((await status("un-0002")).state).toBe("completed");
    const destination = join(library, "old.mkv");
    writeFileSync(destination, "copy");
    expect((await cleanup("un-0002", destination)).reason).toMatch(/not created by this download/);
    expect(existsSync(join(downloads, "un-0002", old.fileNames[0]!))).toBe(true);

    // A fresh download whose restore fails loses its marker; a later retry does not restore it.
    const fresh = nzb("fresh", nzbs, 1);
    const movedNzb = join(root, "moved.nzb");
    const { downloadId } = await add("movie:fresh", fresh.nzbPath);
    expect(stored()[downloadId]!.stagingOwned).toBe(true);
    await unmount();
    rmSync(movedNzb, { force: true });
    linkSync(fresh.nzbPath, movedNzb);
    rmSync(fresh.nzbPath);
    await mount();
    expect((await status(downloadId)).error).toMatch(/Restart restore failed/);
    expect(stored()[downloadId]!.stagingOwned).toBeUndefined();
    linkSync(movedNzb, fresh.nzbPath);
    await client("retry", { downloadId });
    await advance();
    await advance();
    expect((await status(downloadId)).state).toBe("completed");
    expect((await cleanup(downloadId, destination)).reason).toMatch(/not created by this download/);
    expect(existsSync(join(downloads, downloadId, fresh.fileNames[0]!))).toBe(true);
  });

  it("keeps records that share an engine id or a staging folder", async () => {
    await mount();
    const done = await completed("shared");

    // A stale record that names the same engine job, as older builds wrote it.
    stored()["un-0090"] = { ...legacy("movie:stale", stored()[done.id]!.jobId, join(root, "gone.nzb"), "un-0090", 9) };
    expect((await cleanup(done.id, done.destination)).reason).toMatch(/also claims engine job/);

    // A record whose staging folder is the same folder.
    stored()["un-0090"] = { ...legacy("movie:stale", "", join(root, "gone.nzb"), "un-0090", 9), downloadPath: done.dir };
    expect((await cleanup(done.id, done.destination)).reason).toMatch(/shares the staging folder/);
    expect(done.files.every((file) => existsSync(file))).toBe(true);

    // An ambiguous record is never cleaned, even if a marker is present.
    stored()[done.id]!.ownershipConflict = "ambiguous";
    delete stored()["un-0090"];
    expect((await cleanup(done.id, done.destination)).reason).toMatch(/ambiguous/);
    expect((await cleanup("un-0404", done.destination)).reason).toMatch(/unknown download/);
    expect(done.files.every((file) => existsSync(file))).toBe(true);
  });

  it("keeps the staging marker across a clean restart restore", async () => {
    await mount();
    const done = await completed("restarted");
    expect(stored()[done.id]!.stagingOwned).toBe(true);
    // The engine verifies the last checkpoint on the first worker pass.
    await unmount();
    await mount();
    await advance();
    expect((await status(done.id)).state).toBe("completed");
    expect((await cleanup(done.id, done.destination)).cleaned).toBe(true);
    expect(existsSync(done.dir)).toBe(false);
  });

  it("does not process a finished download again after a restart when its record is dropped, and keeps its files", async () => {
    await mount();
    const done = await completed("dropped");
    await unmount();
    await mount(); // A download of an older version: it starts again until the server drops it.
    expect((await status(done.id)).state).not.toBe("completed");
    await client("remove", { downloadId: done.id, keepFiles: true });
    await unmount();
    await mount();
    expect(await advance()).toEqual([]);
    expect(stored()).toEqual({});
    for (const file of done.files) expect(existsSync(file)).toBe(true);
  });
});
