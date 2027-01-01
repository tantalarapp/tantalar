import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { grabPauseMessage, grabPauseOf } from "@tantalar/contracts";
import { cacheReleaseSource } from "../packages/plugin-sdk/src/release-source.js";
import { PUBLIC, standInNames } from "./support/public-stand-in.js";

vi.mock("node:net", async (original) => (await import("./support/public-stand-in.js")).publicStandIn(original));

type Route = (request: IncomingMessage, response: ServerResponse) => void;
let root: string;
let site: Server;
let home: Server;
let siteRoute: Route;
let homeRoute: Route;
let homeRequests: string[] = [];
const portOf = (server: Server) => (server.address() as AddressInfo).port;
const go = (location: string): Route => (_request, response) => void response.writeHead(302, { location }).end();
const send = (body: string | Buffer, headers = {}): Route => (_request, response) => void response.writeHead(200, headers).end(body);

let restoreNames: () => void;

beforeAll(async () => {
  restoreNames = standInNames();
  root = mkdtempSync(join(tmpdir(), "tantalar-source-"));
  site = createServer((request, response) => siteRoute(request, response));
  home = createServer((request, response) => { homeRequests.push(request.url!); homeRoute(request, response); });
  await new Promise<void>((done) => site.listen(0, PUBLIC, done));
  await new Promise<void>((done) => home.listen(0, "127.0.0.1", done));
});
afterAll(async () => {
  restoreNames();
  await Promise.all([site, home].map((server) => new Promise((done) => server.close(done))));
  rmSync(root, { recursive: true, force: true });
});

const siteUrl = (path = "/api?apikey=private-key", name = "site.example") => `http://${name}:${portOf(site)}${path}`;
const homeUrl = (path = "/api", name = "127.0.0.1") => `http://${name}:${portOf(home)}${path}`;
const FAILED = /^Indexer release fetch failed\. Check the indexer connection and retry\.$/;

it("fetches bounded release files through redirects and redacts failed sources", async () => {
  for (const extension of [".nzb", ".torrent"] as const) {
    siteRoute = (request, response) => (request.url === "/file" ? send("fixture") : go("/file"))(request, response);
    const file = await cacheReleaseSource(siteUrl(), root, extension, 10);
    expect(file.endsWith(extension)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("fixture");
  }
  siteRoute = send("oversized fixture");
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 10)).rejects.toThrow("metadata size limit");
  siteRoute = (_request, response) => { response.write("oversized "); response.end("fixture"); };
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 10)).rejects.toThrow("metadata size limit");
  siteRoute = send(gzipSync("x".repeat(500)), { "content-encoding": "gzip" });
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 100)).rejects.toThrow("metadata size limit");
  expect(readFileSync(await cacheReleaseSource(siteUrl(), root, ".nzb", 500), "utf8")).toBe("x".repeat(500));
  siteRoute = (_request, response) => void response.writeHead(403).end();
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 10)).rejects.toThrow("HTTP 403");
  // Node reports no answer and no error for this one, only the end of the connection.
  siteRoute = (request) => void request.socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n");
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 10)).rejects.toThrow(FAILED);
  await expect(cacheReleaseSource("invalid private-key", root, ".nzb", 10)).rejects.toThrow(FAILED);
});

it("does not follow a site into the home network", async () => {
  homeRequests = [];
  let siteRequests = 0;
  homeRoute = send("fixture");
  for (const target of [homeUrl(), homeUrl("/", "localhost"), homeUrl("/", "home.example"), homeUrl("/", "2130706433"), homeUrl("/", "[::ffff:127.0.0.1]")]) {
    siteRoute = (request, response) => { siteRequests++; go(target)(request, response); };
    await expect(cacheReleaseSource(siteUrl(), root, ".torrent", 10)).rejects.toThrow(FAILED);
  }
  expect(siteRequests).toBe(5);
  // The site's own name gets a private address after the first request.
  siteRoute = (request, response) => { siteRequests++; go(homeUrl("/", "changing.example"))(request, response); };
  await expect(cacheReleaseSource(siteUrl("/", "changing.example"), root, ".torrent", 10)).rejects.toThrow(FAILED);
  expect(siteRequests).toBe(6);
  // A site file gave these links.
  for (const link of [homeUrl(), homeUrl("/", "home.example")]) {
    await expect(cacheReleaseSource(link, root, ".torrent", 10, true)).rejects.toThrow(FAILED);
  }
  expect(homeRequests).toEqual([]);
});

it("uses an indexer on the home network, which can send its own name or a site", async () => {
  homeRequests = [];
  siteRoute = send("fixture");
  homeRoute = (request, response) => (request.url === "/api" ? go("/file") : request.url === "/file" ? go(siteUrl("/")) : send("no"))(request, response);
  expect(readFileSync(await cacheReleaseSource(homeUrl(), root, ".torrent", 10), "utf8")).toBe("fixture");
  expect(homeRequests).toEqual(["/api", "/file"]);
  // The site that the indexer names cannot come back.
  siteRoute = go(homeUrl("/secret"));
  await expect(cacheReleaseSource(homeUrl(), root, ".torrent", 10)).rejects.toThrow(FAILED);
  expect(homeRequests).not.toContain("/secret");
});

it("reports one grab for one file, directly before its request, and sends nothing when core refuses", async () => {
  const seen: string[] = [];
  const report = { begin: async () => void seen.push("begin"), answered: async (status: number, retryAfter?: string) => void seen.push(`answered ${status} ${retryAfter ?? ""}`.trim()) };
  siteRoute = (request, response) => { seen.push(request.url!); (request.url === "/file" ? send("fixture") : go("/file"))(request, response); };
  await cacheReleaseSource(siteUrl("/start"), root, ".nzb", 100, false, report);
  expect(seen).toEqual(["begin", "/start", "/file", "answered 200"]);

  seen.length = 0;
  siteRoute = (_request, response) => void response.writeHead(429, { "retry-after": "60" }).end();
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 100, false, report)).rejects.toThrow("HTTP 429");
  expect(seen).toEqual(["begin", "answered 429 60"]);
  // Newznab can send its refusal with HTTP 200. It is no release file.
  for (const code of ["500", "501"]) {
    seen.length = 0;
    siteRoute = send(`<?xml version="1.0" encoding="UTF-8"?>\n<error code="${code}" description="Limit reached"/>`);
    await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 1_000, false, report)).rejects.toThrow("HTTP 429");
    expect(seen).toEqual(["begin", "answered 429"]);
  }
  siteRoute = (_request, response) => void response.writeHead(429).end();
  // Core answers with the pause. The release then waits and is no dead link.
  const pause = grabPauseMessage("Example refused more grabs.", "2026-01-01T00:01:00.000Z");
  const refused = await cacheReleaseSource(siteUrl(), root, ".nzb", 100, false, { ...report, answered: async () => { throw new Error(pause); } }).catch((error: unknown) => error);
  expect(grabPauseOf(refused)).toEqual({ cause: "Example refused more grabs.", until: "2026-01-01T00:01:00.000Z" });

  // An address that is never requested uses no place.
  seen.length = 0;
  await expect(cacheReleaseSource("ftp://site.example/file", root, ".nzb", 100, false, report)).rejects.toThrow(FAILED);
  await expect(cacheReleaseSource(homeUrl(), root, ".torrent", 100, true, report)).rejects.toThrow(FAILED);
  expect(seen).toEqual([]);

  siteRoute = () => { throw new Error("no request may arrive"); };
  const refusal = "Example reached your grab limit of 2. No grabs before 2026-01-02T00:00:00.000Z.";
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 100, false, { ...report, begin: async () => { throw new Error(refusal); } })).rejects.toThrow(refusal);
  await expect(cacheReleaseSource(siteUrl(), root, ".nzb", 100, false, { ...report, begin: async () => { throw new Error("database path"); } })).rejects.toThrow("could not count this request");
});
