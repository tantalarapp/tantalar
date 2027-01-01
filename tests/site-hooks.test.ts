/** The hooks of a site file job: the caller counts each request. No request leaves this computer. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { IndexerError } from "@tantalar/contracts";
import { runSiteJob, type SiteHooks, type SiteJob } from "../plugins/indexer-torznab-newznab/src/site-runner.js";

// The built worker runs, with one change: each name goes to this computer.
vi.mock("node:worker_threads", async (original) => {
  const real = await original<typeof import("node:worker_threads")>();
  const loopback = `import http from "node:http";
    const request = http.request;
    const lookup = (_name, options, done) => options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
    http.request = (url, options, done) => request(url, { ...options, lookup }, done);`;
  class Worker extends real.Worker {
    constructor(_url: URL, options: import("node:worker_threads").WorkerOptions) {
      super(new URL("../plugins/indexer-torznab-newznab/dist/site-worker.js", import.meta.url), { ...options, execArgv: ["--import", `data:text/javascript,${encodeURIComponent(loopback)}`] });
    }
  }
  return { ...real, Worker };
});

const siteFile = (paths: readonly string[]) => `
id: harbour
name: Harbour Films
description: An invented site for tests
language: en-US
type: public
encoding: UTF-8
links:
  - https://harbour.example/
caps:
  categorymappings:
    - {id: 10, cat: Movies/HD, desc: Films}
  modes:
    search: [q]
settings: []
download:
  selectors:
    - {selector: a.get, attribute: href}
search:
  paths:
${paths.map((path) => `    - path: ${path}`).join("\n")}
  rows:
    selector: tr
  fields:
    title:
      selector: a.name
    download:
      selector: a.name
      attribute: href
`;
const PAGE = "<table><tr><td><a class='name' href='/item/7'>Blue Boat</a></td></tr></table><a class='get' href='magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'>Get</a>";

describe("the hooks of a site job", () => {
  let server: Server;
  let baseUrl: string;
  let log: string[];
  let answer: RequestListener;

  beforeEach(async () => {
    log = [];
    answer = (_request, response) => void response.end(PAGE);
    server = createServer((request, response) => {
      log.push(request.url!);
      answer(request, response);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    baseUrl = `http://site.example:${(server.address() as AddressInfo).port}/`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  const search = (...paths: string[]): SiteJob => ({ kind: "search", source: siteFile(paths), baseUrl, values: {}, query: { query: "boat", categories: [] } });
  const hooks = (over: Partial<SiteHooks> = {}): SiteHooks => ({
    beforeRequest: async () => { log.push("ask"); },
    limited: async (retryAfter) => { log.push(`limited ${retryAfter}`); },
    ...over,
  });

  it("asks before each page and each redirect", async () => {
    answer = (request, response) => void (request.url === "/one" ? response.writeHead(302, { location: "/moved" }).end() : response.end(PAGE));
    const found = await runSiteJob(search("one", "two"), 10_000, hooks()) as { releases: unknown[] };
    expect(found.releases).toHaveLength(1);
    expect(log).toEqual(["ask", "/one", "ask", "/moved", "ask", "/two"]);
  });

  it("asks before it reads the page of a release", async () => {
    const job: SiteJob = { kind: "resolve", source: siteFile(["one"]), baseUrl, values: {}, url: `${baseUrl}item/7`, title: "Blue Boat" };
    expect(await runSiteJob(job, 10_000, hooks())).toMatch(/^magnet:/);
    expect(log).toEqual(["ask", "/item/7"]);
  });

  it("sends the request only after the hook ends", async () => {
    let allow!: () => void;
    const asked = new Promise<void>((seen) => {
      const wait = new Promise<void>((done) => { allow = done; });
      answer = (_request, response) => void response.end(PAGE);
      void runSiteJob(search("one"), 10_000, hooks({ beforeRequest: () => { seen(); return wait; } })).then(() => log.push("done"));
    });
    await asked;
    await new Promise((done) => setTimeout(done, 100));
    expect(log).toEqual([]);
    allow();
    await vi.waitFor(() => expect(log).toEqual(["/one", "done"]));
  });

  it("ends with the same error when a hook rejects, also after a page that worked", async () => {
    const own = Object.assign(new Error("no request left"), { left: 0 });
    await expect(runSiteJob(search("one", "two"), 10_000, hooks({ beforeRequest: async () => { throw own; } }))).rejects.toBe(own);
    expect(log).toEqual([]);
    let asked = 0;
    await expect(runSiteJob(search("one", "two"), 10_000, hooks({ beforeRequest: async () => { if (++asked > 1) throw own; } }))).rejects.toBe(own);
    expect(log).toEqual(["/one"]);
    // A hook that throws at once is the same.
    await expect(runSiteJob(search("one"), 10_000, hooks({ beforeRequest: () => { throw own; } }))).rejects.toBe(own);
    answer = (_request, response) => void response.writeHead(429).end();
    await expect(runSiteJob(search("one"), 10_000, hooks({ limited: async () => { throw own; } }))).rejects.toBe(own);
  });

  it.each([[429, "120"], [429, "Wed, 01 Jul 2026 10:00:00 GMT"], [429, undefined], [503, "60"]] as const)("reports HTTP %s with wait time %s before it rejects", async (status, retryAfter) => {
    // The page never ends and is not packed as it says: the limit counts at once.
    answer = (_request, response) => void response.writeHead(status, { "content-encoding": "gzip", ...(retryAfter ? { "retry-after": retryAfter } : {}) }).write("slow");
    const failure = await runSiteJob(search("one"), 5_000, hooks()).catch((error: unknown) => { log.push("rejected"); return error; });
    expect(failure).toBeInstanceOf(IndexerError);
    expect(failure).toMatchObject({ code: "rate_limited", message: "the site is rate limited" });
    expect(log).toEqual(["ask", "/one", `limited ${retryAfter}`, "rejected"]);
  });

  it("treats a 503 without a waiting time as an unavailable site", async () => {
    answer = (_request, response) => void response.writeHead(503).end();
    await expect(runSiteJob(search("one"), 5_000, hooks())).rejects.toMatchObject({ code: "unavailable" });
    expect(log).toEqual(["ask", "/one"]);
  });

  it("does not ask for an address that it refuses", async () => {
    answer = (_request, response) => void response.writeHead(302, { location: "http://127.0.0.1:9/" }).end();
    await expect(runSiteJob({ ...search("one"), baseUrl: "http://192.168.1.1/" } as SiteJob, 10_000, hooks())).rejects.toThrow("not on the public internet");
    expect(log).toEqual([]);
    await expect(runSiteJob(search("one"), 10_000, hooks())).rejects.toThrow("not on the public internet");
    expect(log).toEqual(["ask", "/one"]);
  });

  it("keeps the time limit of the job while a hook waits", async () => {
    let allow!: () => void;
    const wait = new Promise<void>((done) => { allow = done; });
    await expect(runSiteJob(search("one"), 1_000, hooks({ beforeRequest: () => wait }))).rejects.toThrow("did not end within 1 seconds");
    allow();
    await new Promise((done) => setTimeout(done, 50));
    expect(log).toEqual([]);
  });

  it("works without hooks", async () => {
    expect(await runSiteJob(search("one"))).toMatchObject({ requests: 1 });
    answer = (_request, response) => void response.writeHead(429).end();
    await expect(runSiteJob(search("one"))).rejects.toMatchObject({ code: "rate_limited" });
    expect(log).toEqual(["/one", "/one"]);
  });
});
