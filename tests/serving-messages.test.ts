import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { registerServingRoutes } from "../apps/server/src/serving.js";

const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");

describe("playback at the conversion limit", () => {
  it("says what the viewer can do, without the internal code", async () => {
    const app = Fastify();
    registerServingRoutes(app, {
      requireAuth: async () => ({ kind: "session", scopes: [], userId: "viewer", role: "viewer" }),
      // The code of the serving plugin arrives as text.
      invoke: async () => { throw new Error("session_limit: worker cap reached (1)"); },
      resolvePath: () => null, mediaRoots: [],
    } as never);
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/transcode-session", payload: { fileId: "film" } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: "The server is already converting as many videos as it can. Try again when another video stops." });
    } finally { await app.close(); }
  });
});
