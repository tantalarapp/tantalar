/**
 * The real library plugin on a disk that has no hard links (exFAT, many SMB shares).
 * The plugin process gets the error that link(2) gives there. docs/guides/unraid.md promises a copy in this case.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";

const IMPORTER = "dev.tantalar.capability.importer";

describe.each([{ links: true }, { links: false }])("library disk with hard links: $links", ({ links }) => {
  let db: Kysely<Db>, supervisor: Supervisor, container: ServiceContainer, library: string, downloads: string, failSwap: string;

  beforeAll(async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-no-hardlinks-")));
    library = join(dir, "library");
    downloads = join(dir, "downloads");
    mkdirSync(library);
    mkdirSync(downloads);
    const preload = join(dir, "no-links.mjs");
    failSwap = join(dir, "fail-swap");
    // The new file cannot get its final name while the fail-swap file exists.
    writeFileSync(preload, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => { if (String(from).includes(".tantalar-import-") && fs.existsSync(${JSON.stringify(failSwap)})) throw Object.assign(new Error("EIO: rename"), { code: "EIO" }); rename(from, to); };
if (${!links}) fs.linkSync = (from, to) => { throw Object.assign(new Error("EPERM: operation not permitted, link '" + from + "' -> '" + to + "'"), { code: "EPERM", syscall: "link" }); };
syncBuiltinESMExports();`);
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    container = new ServiceContainer();
    for (const capability of ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"]) {
      container.register({ pluginId: "core", capability, invoke: async () => ({ ok: true }) });
    }
    const config = { importRoots: [library], sourceRoots: [downloads] };
    supervisor = new Supervisor({
      bus: new EventBus(db), container, scheduler: new Scheduler(db, 100_000), healthIntervalMs: 500, documents: new PluginDocumentStore(db),
      restartPolicy: { initialBackoffMs: 100, maxBackoffMs: 500, backoffMultiplier: 2, windowMs: 10_000, maxRestartsInWindow: 5 },
      resolveEntry: () => ({ command: "node", args: ["--import", preload, resolve("plugins/library/dist/plugin.js")], env: { TANTALAR_PLUGIN_CONFIG: JSON.stringify(config) } }),
    });
    const mounted = await supervisor.mount({
      id: "dev.tantalar.plugin.library", version: "0.1.0", protocolVersion: 1, provides: [IMPORTER],
      requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"], subscriptions: [], entry: { command: "node dist/plugin.js" },
    }, config);
    expect(mounted.state).toBe("healthy");
  });
  afterAll(async () => { try { await supervisor?.stopAll(); await db?.destroy(); } finally { cleanupTempDirectories(); } });

  it("imports a film and then replaces it with a better release", async () => {
    const run = async (quality: string) => {
      const source = join(downloads, `Dune.2021.${quality}.mkv`);
      writeFileSync(source, `video ${quality}`);
      return container.resolve(IMPORTER).invoke("import", { itemKey: "movie-dune", versionId: "default", sourcePath: source,
        destinationRoot: library, quality, title: "Dune", kind: "movie", year: 2021 }) as Promise<{ destinationPath: string; method: string }>;
    };
    const first = await run("1080p");
    expect(first.method).toBe(links ? "hardlink" : "copy");
    const upgrade = await run("2160p").catch((error: Error) => error.message);
    expect(upgrade).toMatchObject({ destinationPath: join(library, "Dune (2021)", "Dune (2021) 2160p.mkv") });
    expect(readFileSync((upgrade as { destinationPath: string }).destinationPath, "utf8")).toBe("video 2160p");
    expect(existsSync(first.destinationPath)).toBe(false);
    const bin = join(library, ".tantalar-recycle"), [entry, ...others] = readdirSync(bin);
    expect(others).toEqual([]);
    expect(readdirSync(join(bin, entry!)).sort()).toEqual(["entry.json", "file"]);
    expect(readFileSync(join(bin, entry!, "file"), "utf8")).toBe("video 1080p");
    const { entries } = await container.resolve(IMPORTER).invoke("recycle-preview", {}) as { entries: Array<{ name: string }> };
    expect(entries.map(row => row.name)).toEqual(["Dune (2021) 1080p.mkv"]);
  });

  it.each([{ next: "2160p", path: "another name" }, { next: "1080p", path: "the same name" }])(
    "keeps the old film in its place when the new file with $path cannot be put in the library", async ({ next }) => {
      const title = `Heat ${next}`;
      const run = async (quality: string, content: string) => {
        const source = join(downloads, `${title}.${content}.mkv`);
        writeFileSync(source, content);
        return container.resolve(IMPORTER).invoke("import", { itemKey: `movie-${title}`, versionId: "default", sourcePath: source, force: true,
          destinationRoot: library, quality, title, kind: "movie", year: 1995 }) as Promise<{ destinationPath: string }>;
      };
      const bin = join(library, ".tantalar-recycle");
      const binned = () => existsSync(bin) ? readdirSync(bin).length : 0;
      const old = (await run("1080p", "old")).destinationPath, before = binned();
      writeFileSync(failSwap, "");
      // With hard links, the new file gets another name through link(2), so only a replacement in place uses a rename.
      const fails = !links || next === "1080p";
      try {
        const result = await run(next, "new").then(() => "done", (error: Error) => error.message);
        if (fails) expect(result).toMatch(/EIO/); else expect(result).toBe("done");
      } finally { rmSync(failSwap); }
      if (fails) {
        expect(readFileSync(old, "utf8")).toBe("old");
        expect(readdirSync(join(old, ".."))).toEqual([basename(old)]);
        expect(binned()).toBe(before);
        // The retry succeeds after the disk works again.
        const upgraded = (await run(next, "new")).destinationPath;
        expect(readFileSync(upgraded, "utf8")).toBe("new");
      }
      expect(binned()).toBe(before + 1);
    });

  it("renames a library file", async () => {
    const source = join(library, "Old name.mkv"), destination = join(library, "New name.mkv");
    writeFileSync(source, "video");
    const info = statSync(source);
    const result = await container.resolve(IMPORTER).invoke("rename-file", { root: library, source, destination,
      fingerprint: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` }).catch((error: Error) => error.message);
    expect(result).toMatchObject({ destination });
    expect(readFileSync(destination, "utf8")).toBe("video");
  });

  it("does not rename over another file", async () => {
    const source = join(library, "Source.mkv"), destination = join(library, "Taken.mkv");
    writeFileSync(source, "source");
    writeFileSync(destination, "taken");
    const info = statSync(source);
    await expect(container.resolve(IMPORTER).invoke("rename-file", { root: library, source, destination,
      fingerprint: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` })).rejects.toThrow(/already exists/);
    expect(readFileSync(source, "utf8")).toBe("source");
    expect(readFileSync(destination, "utf8")).toBe("taken");
  });
});
