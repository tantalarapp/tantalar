import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { routeSchemas } from "../apps/server/src/route-schemas.js";

const fromServer = createRequire(new URL("../apps/server/package.json", import.meta.url));
const { fastify: Fastify } = fromServer("fastify") as typeof import("fastify");
const { Type } = fromServer("@sinclair/typebox") as typeof import("@sinclair/typebox");

const app = (atStart: boolean) => {
  const server = Fastify({ schemaController: { compilersFactory: { buildValidator: routeSchemas(atStart) } } });
  server.post("/films/:year", {
    schema: {
      params: Type.Object({ year: Type.Integer({ minimum: 1900 }) }),
      querystring: Type.Object({ limit: Type.Integer({ default: 20, maximum: 100 }) }),
      body: Type.Object({ title: Type.String({ minLength: 1 }), tags: Type.Optional(Type.Array(Type.String())) }, { additionalProperties: false }),
    },
  }, async (request) => ({ params: request.params, query: request.query, body: request.body }));
  server.post("/numbers", { schema: { body: Type.Integer() } }, async (request) => ({ body: request.body }));
  return server;
};

describe("route schemas", () => {
  it("answers the same when a schema is prepared at the first request", async () => {
    const start = app(true), first = app(false);
    const requests = [
      { url: "/films/1999", payload: { title: "Heat" } },
      { url: "/films/1999?limit=7", payload: { title: "Heat", tags: "crime", extra: 1 } },
      { url: "/films/1850", payload: { title: "Heat" } },
      { url: "/films/1999?limit=500", payload: { title: "Heat" } },
      { url: "/films/1999", payload: { title: "" } },
      { url: "/films/1999", payload: { title: "Heat", tags: [{}] } },
      { url: "/films/1999" },
      { url: "/films/1999", payload: { title: "Ronin" } },
      { url: "/numbers", payload: "12", headers: { "content-type": "application/json" } },
      { url: "/numbers", payload: "\"13\"", headers: { "content-type": "application/json" } },
      { url: "/numbers", payload: "\"x\"", headers: { "content-type": "application/json" } },
    ];
    const answers = [];
    for (const request of requests) {
      const expected = await start.inject({ method: "POST", ...request });
      const answer = await first.inject({ method: "POST", ...request });
      expect([answer.statusCode, answer.json()], request.url).toEqual([expected.statusCode, expected.json()]);
      answers.push(answer.statusCode);
    }
    expect(answers).toEqual([200, 200, 400, 400, 400, 400, 400, 200, 200, 200, 400]);
    await start.close();
    await first.close();
  });

  it("finds a schema with an error at the start of a test, and at its first request in use", async () => {
    const wrong = (atStart?: boolean) => {
      const server = Fastify({ schemaController: { compilersFactory: { buildValidator: routeSchemas(atStart) } } });
      server.get("/wrong", { schema: { querystring: { type: "film" } } }, async () => "ok");
      server.get("/right", async () => "ok");
      return server;
    };
    await expect(wrong().ready()).rejects.toThrow("Failed building the validation schema");
    const server = wrong(false);
    expect((await server.inject("/right")).statusCode).toBe(200);
    expect((await server.inject("/wrong")).statusCode).toBe(500);
    await server.close();
  });
});
