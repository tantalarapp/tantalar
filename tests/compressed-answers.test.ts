import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { compressAnswers } from "../apps/server/src/compress-answers.js";

const { fastify } = createRequire(join(process.cwd(), "apps/server/package.json"))("fastify") as typeof import("fastify");
const titles = Array.from({ length: 400 }, (_, index) => ({ id: `film-${index}`, title: `Título ${index} 映画 – "ü"`, year: 1950 + index % 70 }));
const ACCEPT = { "accept-encoding": "gzip, deflate, br, zstd" };

describe("compressed answers", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = fastify();
    compressAnswers(app);
    app.get("/api/v1/library", async () => ({ titles }));
    app.post("/api/v1/library", async () => ({ titles }));
    app.get("/api/v1/small", async () => ({ ok: true }));
    app.get("/api/v1/auth/me", async () => ({ csrfToken: "secret", titles }));
    app.get("/api/v1/failure", async (_request, reply) => reply.code(503).send({ titles }));
    app.get("/api/v1/image", async (_request, reply) => reply.type("image/jpeg").send(Buffer.alloc(9_000, 7)));
    app.get("/api/v1/playlist", async (_request, reply) => reply.type("application/vnd.apple.mpegurl").send("#EXTM3U\n".repeat(900)));
    app.get("/api/v1/stream", async (_request, reply) => reply.type("application/json").send(Readable.from([JSON.stringify({ titles })])));
    app.get("/api/v1/encoded", async (_request, reply) => reply.type("application/json").header("content-encoding", "identity").send(JSON.stringify({ titles })));
    app.get("/api/v1/export", async (_request, reply) => reply.header("content-disposition", 'attachment; filename="export.json"').send({ titles }));
    app.get("/api/v1/varies", async (_request, reply) => reply.header("vary", "Origin").header("content-length", Buffer.byteLength(JSON.stringify({ titles }))).send({ titles }));
    // A route in its own scope, like the static files and the sockets of the server.
    await app.register(async scope => { scope.get("/scoped", async () => ({ titles })); });
  });
  afterEach(() => app.close());

  it("sends a large list compressed, with the same content", async () => {
    for (const url of ["/api/v1/library", "/scoped"]) {
      const answer = await app.inject({ url, headers: ACCEPT });
      expect(answer.headers["content-encoding"]).toBe("gzip");
      expect(answer.headers.vary).toBe("Accept-Encoding");
      expect(answer.headers["content-type"]).toMatch(/^application\/json/);
      expect(Number(answer.headers["content-length"])).toBe(answer.rawPayload.length);
      expect(JSON.parse(gunzipSync(answer.rawPayload).toString("utf8"))).toEqual({ titles });
      expect(answer.rawPayload.length * 5).toBeLessThan(Buffer.byteLength(JSON.stringify({ titles })));
    }
  });

  it("keeps an earlier Vary value and corrects an earlier length", async () => {
    const answer = await app.inject({ url: "/api/v1/varies", headers: ACCEPT });
    expect(answer.headers.vary).toBe("Origin, Accept-Encoding");
    expect(Number(answer.headers["content-length"])).toBe(answer.rawPayload.length);
    expect(JSON.parse(gunzipSync(answer.rawPayload).toString("utf8"))).toEqual({ titles });
  });

  it("sends plain text to a client that does not accept gzip", async () => {
    for (const value of [undefined, "", "br", "identity", "gzip;q=0", "gzip; q=0.0", "gzipped", "*;q=0"]) {
      const answer = await app.inject({ url: "/api/v1/library", headers: value === undefined ? {} : { "accept-encoding": value } });
      expect(answer.headers["content-encoding"], String(value)).toBeUndefined();
      expect(answer.headers.vary).toBe("Accept-Encoding");
      expect(answer.json()).toEqual({ titles });
    }
    for (const value of ["gzip", "GZIP;q=0.5", "br;q=1.0, gzip;q=0.001", "deflate,gzip ; q=1"]) {
      expect((await app.inject({ url: "/api/v1/library", headers: { "accept-encoding": value } })).headers["content-encoding"], value).toBe("gzip");
    }
  });

  it("never compresses an answer with a sign-in secret", async () => {
    for (const url of ["/api/v1/auth/me", "/api/v1/auth/me?x=1", "/api/v1/%61uth/me"]) {
      const answer = await app.inject({ url, headers: ACCEPT });
      expect(answer.headers["content-encoding"]).toBeUndefined();
      expect(answer.json().csrfToken).toBe("secret");
    }
  });

  it("does not change small answers, failures, changes, images, playlists and streams", async () => {
    for (const url of ["/api/v1/small", "/api/v1/failure", "/api/v1/image", "/api/v1/playlist", "/api/v1/stream", "/api/v1/export"]) {
      const [plain, answer] = [await app.inject({ url }), await app.inject({ url, headers: ACCEPT })];
      expect(answer.headers["content-encoding"], url).toBeUndefined();
      expect(answer.rawPayload.equals(plain.rawPayload), url).toBe(true);
    }
    expect((await app.inject({ url: "/api/v1/encoded", headers: ACCEPT })).headers["content-encoding"]).toBe("identity");
    const saved = await app.inject({ method: "POST", url: "/api/v1/library", headers: ACCEPT });
    expect(saved.headers["content-encoding"]).toBeUndefined();
    expect(saved.json()).toEqual({ titles });
    const head = await app.inject({ method: "HEAD", url: "/api/v1/library", headers: ACCEPT });
    expect(head.statusCode).toBe(200);
    expect(head.rawPayload.length).toBe(0);
    const get = await app.inject({ url: "/api/v1/library", headers: ACCEPT });
    for (const name of ["content-encoding", "content-length", "vary"]) expect(head.headers[name], name).toBe(get.headers[name]);
  });
});
