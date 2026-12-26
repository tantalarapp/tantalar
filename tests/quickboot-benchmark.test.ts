import { it, expect, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, writeFileSync, linkSync, renameSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { LibraryRepository, PluginDocumentStore } from "@tantalar/db";
import { catalogProbes } from "../apps/server/src/catalog-probes.js";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { boot } from "../apps/server/src/kernel.js";
import * as probes from "../apps/server/src/media-probe.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath), stat: vi.fn(fs.stat) };
});

// Exercise the first restart after upgrade, with no saved probes. Use a call
// count rather than a wall-clock assertion so this also works on busy runners.
it("opens both listeners and restores a large catalog without probing files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quickboot-"));
  const rootPath = join(dir, "media");
  mkdirSync(rootPath);
  const options = { env: {}, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: true, host: "127.0.0.1", port: 0 },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "bench.db") } },
  } };
  const count = 6_050;
  const calls = vi.spyOn(probes, "probeMedia").mockImplementation(async () => probes.parseFfprobeOutput("{}"));
  let kernel: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    kernel = await boot(options);
    const lib = await new LibraryRepository(kernel.db).create({ name: "Movies", rootPath, kind: "movie" });
    writeFileSync(join(dir, "fixture"), "media fixture");
    const now = new Date().toISOString();
    for (let i = 0; i < count; i += 100) {
      const rows = Array.from({ length: Math.min(100, count - i) }, (_, k) => {
        const id = String(i + k);
        const path = join(rootPath, `Movie-${id}.mkv`);
        linkSync(join(dir, "fixture"), path);
        return {
          fileId: id, libraryId: lib.id, itemKey: `existing:${id}`, path, quality: "unknown",
          method: "existing" as const, sourceHash: id, importedAt: now, updatedAt: now,
        };
      });
      await kernel.db.insertInto("media_catalog").values(rows).execute();
    }
    await kernel.shutdown();
    kernel = undefined;

    // Make the entire media share unavailable until both listeners are ready.
    renameSync(rootPath, join(dir, "offline"));
    vi.mocked(realpath).mockClear();
    vi.mocked(stat).mockClear();
    const start = performance.now();
    kernel = await boot(options);
    const url = await kernel.listen("127.0.0.1", 0);
    expect((await fetch(`${url}/readyz`)).status).toBe(200);
    expect((await fetch(`${kernel.jellyfinAddress}/System/Info/Public`)).status).toBe(200);
    console.log(`Catalog restart with ${count} files took ${Math.round(performance.now() - start)} ms`);
    const serving = kernel.container.resolve("dev.tantalar.capability.serving");
    await serving.invoke("set-viewer", { userId: "tester", libraries: [lib.id] });
    const result = await serving.invoke("browse", { userId: "tester" }) as { items: unknown[] };
    expect(result.items).toHaveLength(count);
    expect(calls).not.toHaveBeenCalled();
    for (const fn of [realpath, stat]) {
      expect(vi.mocked(fn).mock.calls.some(([path]) => String(path).startsWith(rootPath))).toBe(false);
    }
    renameSync(join(dir, "offline"), rootPath);
    // Positive control through the same module the kernel uses. Both readers
    // must receive the fallback if a shared probe fails.
    const index = catalogProbes(kernel.db, new PluginDocumentStore(kernel.db));
    const path = join(rootPath, "Movie-0.mkv");
    const pending = Promise.withResolvers<probes.MediaProbeResult>();
    calls.mockImplementationOnce(() => pending.promise);
    const playback = index.read("0", path, false);
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
    const scan = index.read("0", path, true);
    await vi.mocked(stat).mock.results.at(-1)!.value;
    pending.resolve(probes.parseFfprobeOutput("{}"));
    for (const result of await Promise.all([playback, scan])) expect(result?.detail.streams).toEqual([]);
    // The list of managed titles shows the measured quality, so it must see each new result.
    expect(index.changes()).toBeGreaterThan(0);
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockClear();
    await kernel.shutdown();
    kernel = undefined;
    expect(calls).not.toHaveBeenCalled();
  } finally {
    calls.mockRestore();
    await kernel?.shutdown();
    cleanupTempDirectories();
  }
}, 60_000);
