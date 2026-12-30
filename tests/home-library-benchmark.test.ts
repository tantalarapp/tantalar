import { it, expect } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { LibraryRepository } from "@tantalar/db";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { boot } from "../apps/server/src/kernel.js";

// Home must stay bounded for a large synthetic library: one page of items,
// Continue watching, and no metadata lookups for files that Home does not show.
it("loads Home from a bounded query on a large library", async () => {
  const dir = mkdtempSync(join(tmpdir(), "home-bench-"));
  const rootPath = join(dir, "media");
  mkdirSync(rootPath);
  const options = { env: {}, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "bench.db") } },
  } };
  const count = 2_000;
  let kernel: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    kernel = await boot(options);
    const lib = await new LibraryRepository(kernel.db).create({ name: "Movies", rootPath, kind: "movie" });
    const now = new Date().toISOString();
    for (let i = 0; i < count; i += 500) {
      const rows = Array.from({ length: Math.min(500, count - i) }, (_, k) => {
        const id = String(i + k);
        return {
          fileId: `f${id}`, libraryId: lib.id, itemKey: `movie-${id}`, path: join(rootPath, `Movie-${id}.mkv`), quality: "1080p",
          method: "existing" as const, sourceHash: id, importedAt: now, updatedAt: now,
        };
      });
      await kernel.db.insertInto("media_catalog").values(rows).execute();
    }
    await kernel.shutdown();
    kernel = await boot(options);
    const url = await kernel.listen("127.0.0.1", 0);

    // Count managed-record and provider lookups (both item count and IPC count) made while serving a request.
    const counts = new Map<string, number>();
    const ipcCounts = new Map<string, number>();
    const resolve = kernel.container.resolve.bind(kernel.container);
    (kernel.container as { resolve: typeof resolve }).resolve = ((capability: string) => {
      const provider = resolve(capability);
      if (!/automation\.(movies|series)|metadata-provider/.test(capability)) return provider;
      return { ...provider, invoke: (op: string, payload: unknown) => {
        // This asks for the state of the provider, not for a title.
        if (op === "revision") return provider.invoke(op, {});
        const body = payload as Record<string, unknown> | undefined;
        const batchSize = op === "get-movies" && Array.isArray(body?.movieIds) ? body.movieIds.length
          : op === "get-series-batch" && Array.isArray(body?.seriesIds) ? body.seriesIds.length
          : op === "details-batch" && Array.isArray(body?.items) ? body.items.length
          : 1;
        counts.set(capability, (counts.get(capability) ?? 0) + batchSize);
        ipcCounts.set(capability, (ipcCounts.get(capability) ?? 0) + 1);
        return provider.invoke(op, payload as Record<string, unknown>);
      } };
    }) as typeof resolve;

    await kernel.auth.createUser("bench-admin", "password-bench-admin-1", "admin");
    const login = await fetch(`${url}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "bench-admin", password: "password-bench-admin-1" }),
    });
    const cookie = (login.headers.getSetCookie?.() ?? []).map(value => value.split(";")[0]).join("; ");
    const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
    const headers = { cookie: `${cookie}; tantalar_csrf=${csrf}`, "x-csrf-token": csrf, "content-type": "application/json" };

    // Resume one file deep in the catalog so Continue watching must find it.
    expect((await fetch(`${url}/api/v1/library/f1990/resume`, {
      method: "POST", headers, body: JSON.stringify({ positionMs: 60_000, durationMs: 600_000 }),
    })).status).toBe(200);

    const measure = async (path: string) => {
      counts.clear();
      ipcCounts.clear();
      const start = performance.now();
      const response = await fetch(`${url}${path}`, { headers });
      const text = await response.text();
      const ms = Math.round(performance.now() - start);
      const lookups = [...counts.values()].reduce((sum, value) => sum + value, 0);
      const ipcs = [...ipcCounts.values()].reduce((sum, value) => sum + value, 0);
      console.log(`${path}: ${response.status} ${ms} ms, ${text.length} bytes, ${lookups} metadata lookups (${ipcs} IPCs)`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: response.status, body: JSON.parse(text) as Record<string, any>, ms, lookups, ipcs };
    };

    const home = await measure("/api/v1/library?view=home");
    expect(home.status).toBe(200);

    // Full browse stays complete for other clients. It asks only for the titles that Home did not show.
    const full = await measure("/api/v1/library");
    expect(full.status).toBe(200);
    expect(full.body.items).toHaveLength(count);
    expect(home.body.total).toBe(count);
    expect(home.body.items.slice(0, 12).map((item: { fileId: string }) => item.fileId)).toEqual(full.body.items.slice(0, 12).map((item: { fileId: string }) => item.fileId));
    expect(home.body.continueWatching).toEqual([expect.objectContaining({ fileId: "f1990", positionMs: 60_000 })]);
    expect(home.body.items.some((item: { fileId: string }) => item.fileId === "f1990")).toBe(true);
    expect(home.body.items.find((item: { fileId: string }) => item.fileId === "f0")).toMatchObject({ qualityProfile: "1080p" });
    expect(home.body.items.length).toBeLessThanOrEqual(13);
    expect(full.lookups).toBe(count - 13);
    expect(full.ipcs).toBeLessThanOrEqual(2);
    expect(home.lookups).toBe(13);
    expect(home.ipcs).toBeLessThanOrEqual(2);
    // Nothing changed, so Home reads no title again.
    expect((await measure("/api/v1/library?view=home")).lookups).toBe(0);

    // Discovery shelves load after the hero: a bounded, enriched sample of distinct titles.
    counts.clear();
    const discover = await measure("/api/v1/library?view=discover");
    expect(discover.status).toBe(200);
    expect(discover.lookups).toBeLessThanOrEqual(18 + 3 + 120);
    expect(discover.body.totals).toEqual({ movie: count, series: 0 });
    expect(discover.body.shelves[0]).toMatchObject({ id: "new", title: "New in your library" });
    expect(discover.body.items.length).toBeLessThanOrEqual(discover.body.shelves.length * 18);
  } finally {
    await kernel?.shutdown();
    cleanupTempDirectories();
  }
}, 180_000);
