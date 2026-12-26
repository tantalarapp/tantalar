/**
 * The real library plugin when the recycle folder is on another disk than the library file. The plugin process
 * gets the errors that link(2), rename(2) and write(2) give there.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { LibraryService } from "../apps/server/src/library.js";
import { QualitySettings } from "../apps/server/src/quality-settings.js";
import { registerLibraryJobs } from "../apps/server/src/runtime-jobs.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const IMPORTER = "dev.tantalar.capability.importer";

describe("recycle folder on another disk", () => {
  let kernel: Kernel, library: string, downloads: string, fault: string, title: string;
  let count = 0;

  beforeAll(async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-recycle-other-disk-")));
    [library, downloads, fault] = [join(dir, "library"), join(dir, "downloads"), join(dir, "fault")];
    mkdirSync(library);
    mkdirSync(downloads);
    const plugin = join(dir, "other-disk.mjs");
    writeFileSync(plugin, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const fault = () => fs.existsSync(${JSON.stringify(fault)}) ? fs.readFileSync(${JSON.stringify(fault)}, "utf8") : "";
const fail = (code, text) => { throw Object.assign(new Error(code + ": " + text), { code }); };
const crosses = (from, to) => String(from).includes(".tantalar-recycle") !== String(to).includes(".tantalar-recycle");
const { renameSync, linkSync, statfsSync } = fs, { open } = fs.promises;
fs.linkSync = (from, to) => crosses(from, to) ? fail("EXDEV", "cross-device link not permitted, link") : linkSync(from, to);
fs.renameSync = (from, to) => {
  if (crosses(from, to)) fail("EXDEV", "cross-device link not permitted, rename");
  if (fault() === "swap" && String(from).includes(".tantalar-import-")) fail("EIO", "rename");
  renameSync(from, to);
};
fs.statfsSync = (path, options) => ({ ...statfsSync(path, options), ...(fault() === "full" && String(path).includes(".tantalar-recycle") ? { bavail: 0n } : {}) });
fs.promises.open = async (path, ...rest) => {
  const file = await open(path, ...rest);
  const write = file.write.bind(file);
  if (["write", "stop", "wait"].includes(fault()) && String(path).includes(".tantalar-recycle")) file.write = async (chunk, offset, length) => {
    if (fault() === "wait") {
      while (fault()) await new Promise(done => setTimeout(done, 20));
      return write(chunk, offset, length);
    }
    await write(chunk, offset, 1);
    if (fault() === "stop") process.kill(process.pid, "SIGKILL");
    fail("ENOSPC", "no space left on device, write");
  };
  return file;
};
syncBuiltinESMExports();
await import(${JSON.stringify(resolve("plugins/library/dist/plugin.js"))});`);
    kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { database: { dialect: "sqlite", sqlite: { path: join(dir, "test.db") } } } });
    kernel.scheduler.stop();
    await kernel.scheduler.drain();
    await kernel.supervisor.mount({ id: "dev.tantalar.plugin.library", version: "0.1.0", protocolVersion: 1, provides: [IMPORTER], requires: [], subscriptions: [],
      entry: { command: `node ${plugin}` } }, { importRoots: [library], sourceRoots: [downloads] });
  });
  afterAll(async () => { try { await kernel?.shutdown(); } finally { cleanupTempDirectories(); } });
  beforeEach(() => { title = `Film ${++count}`; });

  const run = (quality: string, content: string, jobId?: string) => {
    const sourcePath = join(downloads, `${title}.${content}.mkv`);
    writeFileSync(sourcePath, content);
    return kernel.container.resolve(IMPORTER).invoke("import", { itemKey: `movie-${title}`, versionId: "default", sourcePath, force: true,
      destinationRoot: library, quality, title, kind: "movie", year: 2021, ...(jobId ? { jobId } : {}) })
      .then(result => (result as { destinationPath: string }).destinationPath);
  };
  const entries = async () => (await kernel.container.resolve(IMPORTER).invoke("recycle-preview", {}) as { entries: Array<{ name: string; size: number; directory: string }> })
    .entries.filter(entry => entry.name.startsWith(`${title} (`));
  const bin = () => join(library, ".tantalar-recycle");
  const ids = () => existsSync(bin()) ? readdirSync(bin()).sort() : [];
  const folders = () => ids().length;

  it.each([{ next: "2160p", name: "another name" }, { next: "1080p", name: "the same name" }])("replaces the old film with a better one that has $name", async ({ next }) => {
    const old = await run("1080p", "old film");
    const upgrade = await run(next, "better").catch((error: Error) => error.message);
    expect(upgrade).toBe(join(library, `${title} (2021)`, `${title} (2021) ${next}.mkv`));
    expect(readFileSync(upgrade, "utf8")).toBe("better");
    expect(readdirSync(dirname(upgrade))).toEqual([basename(upgrade)]);
    const [entry, ...others] = await entries();
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ name: basename(old), size: 8 });
    expect(readFileSync(join(library, ".tantalar-recycle", readdirSync(join(library, ".tantalar-recycle"))
      .find(id => readFileSync(join(library, ".tantalar-recycle", id, "entry.json"), "utf8").includes(basename(old)))!, "file"), "utf8")).toBe("old film");
  });

  it.each([{ kind: "full", when: "the other disk is full" }, { kind: "write", when: "the copy stops" }])("keeps the old film in the library and says so when $when", async ({ kind }) => {
    const old = await run("1080p", "old film"), before = folders();
    writeFileSync(fault, kind);
    let message: string;
    try { message = await run("2160p", "better").catch((error: Error) => error.message); } finally { rmSync(fault); }
    expect(message).toMatch(/The file stays in the library, because it could not be copied to the recycle bin: .*(?:not enough free space|ENOSPC)/i);
    expect(readFileSync(old, "utf8")).toBe("old film");
    expect(readdirSync(dirname(old))).toEqual([basename(old)]);
    expect(folders()).toBe(before);
    // The retry works after the person makes space.
    expect(readFileSync(await run("2160p", "better"), "utf8")).toBe("better");
  });

  const importer = (operation: string, payload: Record<string, unknown> = {}) => kernel.container.resolve(IMPORTER).invoke(operation, payload) as Promise<any>;
  /** The files in the recycle folders that `known` does not name. */
  const copies = (known: string[]) => ids().filter(id => !known.includes(id))
    .flatMap(id => readdirSync(join(bin(), id)).filter(name => name !== "entry.json").map(name => join(bin(), id, name)));
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

  it("removes the rest of a copy that a stop of the server left, and keeps the old film", async () => {
    const old = await run("1080p", "old film"), known = ids();
    writeFileSync(fault, "stop");
    try { await expect(run("2160p", "better")).rejects.toThrow(/exited/); } finally { rmSync(fault); }
    expect(readFileSync(old, "utf8")).toBe("old film");
    await expect.poll(() => importer("recycle-cleanup", { days: 7 }).catch(() => null), { timeout: 10_000 }).toEqual({ removed: 0, bytes: 0 });
    // Another server can still write a copy that is so new.
    const [partial, ...others] = copies(known);
    expect(others).toEqual([]);
    expect(statSync(partial!).size).toBe(1);
    utimesSync(partial!, daysAgo(2), daysAgo(2));
    // An approved list removes only what the person saw.
    expect(await importer("recycle-cleanup", { days: 7, entries: [] })).toEqual({ removed: 0, bytes: 0 });
    expect(await importer("recycle-cleanup", { days: 7 })).toEqual({ removed: 1, bytes: 1 });
    expect(ids()).toEqual(known);
    expect(readFileSync(old, "utf8")).toBe("old film");
    expect(readFileSync(await run("2160p", "better"), "utf8")).toBe("better");
  }, 30_000);

  it.each([{ days: 0, left: 0 }, { days: 7, left: 1 }])("removes the rest of a stopped copy in a library scan when the recycle folder keeps files for $days days", async ({ days, left }) => {
    const old = await run("1080p", "old film");
    const settings = new QualitySettings(kernel.db);
    await settings.save({ ...await settings.read(), recycleBinDays: days });
    const known = ids(), stopped = join(bin(), randomUUID()), running = join(bin(), randomUUID()), kept = join(bin(), randomUUID());
    for (const [entry, file, age] of [[stopped, "file.partial", 2], [running, "file.partial", 0], [kept, "file", 400]] as const) {
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, "entry.json"), JSON.stringify({ version: 1, originalPath: "a.mkv", name: "a.mkv", recycledAt: daysAgo(age).toISOString(), size: 5 }));
      writeFileSync(join(entry, file), "video");
      utimesSync(join(entry, file), daysAgo(age), daysAgo(age));
    }
    const libraries = new LibraryRepository(kernel.db);
    const service = new LibraryService({ bus: kernel.bus, libraries, mediaCatalog: new MediaCatalogRepository(kernel.db) });
    const { id } = await libraries.create({ name: `Films ${days}`, kind: "movie", rootPath: library });
    const stop = await registerLibraryJobs(kernel.scheduler, service, kernel.container, kernel.bus, kernel.db);
    try {
      await kernel.scheduler.runNow(`core.library.${id}::scan`);
      await kernel.scheduler.drain();
      expect((await kernel.scheduler.listRuns(`core.library.${id}::scan`)).runs[0]).toMatchObject({ state: "succeeded" });
      // The daily cleanup removes it when the recycle folder does not keep files forever.
      expect(existsSync(stopped)).toBe(left === 1);
      expect([running, kept].map(entry => existsSync(entry))).toEqual([true, true]);
      expect(ids().filter(entry => known.includes(entry))).toEqual(known);
      expect(readFileSync(old, "utf8")).toBe("old film");
    } finally {
      await stop();
      await libraries.remove(id);
      for (const entry of [stopped, running, kept]) rmSync(entry, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["file", "other.mkv"])("keeps a folder that has a partial copy and %s", async name => {
    await run("1080p", "old film");
    const entry = join(bin(), randomUUID());
    mkdirSync(entry, { recursive: true });
    for (const file of ["file.partial", name]) { writeFileSync(join(entry, file), "video"); utimesSync(join(entry, file), daysAgo(9), daysAgo(9)); }
    expect(await importer("recycle-cleanup", { days: 7 })).toEqual({ removed: 0, bytes: 0 });
    expect(readdirSync(entry).sort()).toEqual(["file.partial", name].sort());
    rmSync(entry, { recursive: true });
  });

  it("does not remove a copy that is still running", async () => {
    await run("1080p", "old film");
    const known = ids();
    writeFileSync(fault, "wait");
    const upgrade = run("2160p", "better");
    let cleanup: Promise<unknown>;
    try {
      await expect.poll(() => copies(known), { timeout: 5_000 }).toHaveLength(1);
      utimesSync(copies(known)[0]!, daysAgo(2), daysAgo(2));
      cleanup = importer("recycle-cleanup", { days: 7 });
      await new Promise(done => setTimeout(done, 300));
      expect(copies(known)).toHaveLength(1);
    } finally { rmSync(fault); }
    expect(readFileSync(await upgrade, "utf8")).toBe("better");
    expect(await cleanup).toEqual({ removed: 0, bytes: 0 });
    expect(copies(known).map(path => basename(path))).toEqual(["file"]);
    expect(await entries()).toHaveLength(1);
  }, 30_000);

  it("reports the progress of the copy of the old film, so a large film does not stop the import after 30 minutes", async () => {
    await run("1080p", "old film");
    writeFileSync(fault, "wait");
    const upgrade = run("2160p", "better", "large-film");
    try {
      await expect.poll(() => kernel.supervisor.getImportProgress("large-film"), { timeout: 5_000 }).toMatchObject({ phase: "recycling", bytes: 0, totalBytes: 8 });
    } finally { rmSync(fault); }
    expect(readFileSync(await upgrade, "utf8")).toBe("better");
  }, 30_000);

  it("keeps the old film when the better one cannot get its place", async () => {
    const old = await run("1080p", "old film"), before = folders();
    writeFileSync(fault, "swap");
    let message: string;
    try { message = await run("1080p", "better").catch((error: Error) => error.message); } finally { rmSync(fault); }
    expect(message).toMatch(/EIO/);
    expect(readFileSync(old, "utf8")).toBe("old film");
    expect(readdirSync(dirname(old))).toEqual([basename(old)]);
    expect(folders()).toBe(before);
  });
});
