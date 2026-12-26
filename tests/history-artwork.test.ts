import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { registerServingRoutes } from "../apps/server/src/serving.js";
const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

// My activity showed a placeholder for every row: the serving plugin returns
// `artworkUrl: null` because it holds no metadata. The route now asks the
// metadata service for the same proxied poster URL that Home cards use.
describe("watch history artwork", () => {
  const row = (fileId: string, itemKey: string) => ({
    fileId, itemKey, title: fileId, kind: "movie", positionMs: 60_000, durationMs: 600_000,
    completed: false, lastWatchedAt: "2026-12-15T20:52:00.000Z", artworkUrl: null,
  });

  const build = (enrichItems: (items: Array<{ fileId: string; itemKey: string; kind?: string }>) => Promise<unknown[]>) => {
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      invoke: async (operation: string) => {
        if (operation === "history") return { history: [row("with-art", "movie-1"), row("no-art", "movie-2")] };
        throw new Error(`unexpected ${operation}`);
      },
      enrichItems: enrichItems as never, resolvePath: () => null, mediaRoots: [],
    } as never);
    return app;
  };

  it("returns the proxied poster URL and keeps the response shape", async () => {
    const enrichItems = vi.fn(async (items: Array<{ fileId: string; itemKey: string; kind?: string }>) => items.map(item => item.fileId === "with-art"
      ? { ...item, artworkUrl: `/api/v1/library/${item.fileId}/artwork/poster`, title: "Not used" }
      : item));
    const app = build(enrichItems);
    try {
      const response = await app.inject("/api/v1/history");
      expect(response.statusCode).toBe(200);
      const { history } = response.json() as { history: Array<Record<string, unknown>> };
      expect(enrichItems).toHaveBeenCalledTimes(1);
      expect(enrichItems).toHaveBeenCalledWith([
        { fileId: "with-art", itemKey: "movie-1", kind: "movie" },
        { fileId: "no-art", itemKey: "movie-2", kind: "movie" },
      ]);
      expect(history.map(entry => entry.artworkUrl)).toEqual(["/api/v1/library/with-art/artwork/poster", null]);
      expect(history[0]!.title).toBe("with-art");
      expect(Object.keys(history[0]!).sort()).toEqual([
        "artworkUrl", "completed", "durationMs", "fileId", "kind", "lastWatchedAt", "positionMs", "title",
      ]);
    } finally { await app.close(); }
  });

  it("keeps history available when metadata fails", async () => {
    const app = build(async () => { throw new Error("metadata offline"); });
    try {
      const response = await app.inject("/api/v1/history");
      expect(response.statusCode).toBe(200);
      expect((response.json() as { history: Array<{ artworkUrl: unknown }> }).history.map(entry => entry.artworkUrl)).toEqual([null, null]);
    } finally { await app.close(); }
  });

  it("never passes a provider URL through to the viewer", async () => {
    const app = build(async items => items.map(item => ({ ...item, artworkUrl: "https://image.tmdb.org/t/p/w342/x.jpg" })));
    try {
      const { history } = (await app.inject("/api/v1/history")).json() as { history: Array<{ artworkUrl: unknown }> };
      expect(history.map(entry => entry.artworkUrl)).toEqual([null, null]);
    } finally { await app.close(); }
  });
});
