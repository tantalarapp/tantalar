/** Site files: reading, searching and downloading from an invented torrent site. No request leaves this computer. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { gzipSync } from "node:zlib";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { EventBus } from "../apps/server/src/events.js";
import { CONFIGURED_INDEXERS, IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import { GrabPipeline } from "../apps/server/src/acquisition/pipeline.js";
import { releaseSourceRef, toCandidate } from "../apps/server/src/acquisition/comparer.js";
import { runSiteJob, type SiteJob } from "../plugins/indexer-torznab-newznab/dist/site-runner.js";
import { readSiteFile, resolveSiteDownload, searchSite, type SiteRequest } from "../plugins/indexer-torznab-newznab/src/site-file.js";
import { siteValues } from "../plugins/indexer-torznab-newznab/src/site-settings.js";
import { applyFilters, fill, parseAge, parseAnyDate, parseDate, parseSize } from "../plugins/indexer-torznab-newznab/src/site-text.js";
import { isPublicAddress } from "../packages/plugin-sdk/src/public-address.js";
import { fetchSitePage } from "../plugins/indexer-torznab-newznab/src/site-net.js";

const HASH = "0123456789abcdef0123456789abcdef01234567";
const NOW = Date.UTC(2026, 5, 15, 12);

/** An invented site. `search` and `extra` replace parts of it. */
const siteFile = ({ head = "", settings = "settings: []", search = "", download = "" } = {}) => `
id: harbour
name: Harbour Films
description: An invented site for tests
language: en-US
type: public
encoding: UTF-8
links:
  - https://harbour.example/
  - https://mirror.harbour.example/
${head}
caps:
  categorymappings:
    - {id: 10, cat: Movies/HD, desc: Films}
    - {id: 20, cat: TV/HD, desc: Series}
    - {id: 30, cat: Audio, desc: Songs}
  modes:
    search: [q]
${settings}
${download}
search:
${search || `  paths:
    - path: "find/{{ .Keywords }}/"
  inputs:
    $raw: "{{ range .Categories }}c[]={{.}}&{{ end }}"
    sort: "{{ .Config.sitelink }}"
  rows:
    selector: table.list > tbody > tr:has(a.name)
  fields:
    category:
      selector: a.kind
      attribute: href
      filters:
        - name: querystring
          args: kind
    title:
      selector: a.name
    details:
      selector: a.name
      attribute: href
    magnet:
      selector: a[href^="magnet:?"]
      attribute: href
    size:
      selector: td.size
    date:
      selector: td.date
      filters:
        - name: dateparse
          args: "dd MMM yyyy HH:mm zzz"
    seeders:
      selector: td.up
    leechers:
      selector: td.down`}
`;

const row = (title: string, kind: number, hash = HASH) => `<tr><td><a class="kind" href="/list?kind=${kind}">k</a></td>
  <td><a class="name" href="/item/1">${title}</a> <a href="magnet:?xt=urn:btih:${hash}&amp;dn=x">m</a></td>
  <td class="size">1.5 GB</td><td class="date">05 Mar 2026 10:30 +02:00</td><td class="up">1,204</td><td class="down">7</td></tr>`;
const page = (...rows: string[]) => `<html><body><table class="list"><tr><th>Name</th></tr>${rows.join("")}</table></body></html>`;

const target = (source: string, values = {}) => ({ file: readSiteFile(source), baseUrl: "https://harbour.example/", values });
const answering = (...bodies: string[]) => {
  const requests: SiteRequest[] = [];
  return { requests, fetchPage: async (request: SiteRequest) => {
    requests.push(request);
    return { status: 200, url: request.url, body: Buffer.from(bodies[Math.min(requests.length, bodies.length) - 1]!) };
  } };
};

describe("site text", () => {
  const scope = new Map<string, string | string[] | null>([[".Keywords", "blue boat"], [".Categories", ["10", "20"]], [".Config.fast", null], [".Config.sort", "date"]]);

  it.each([
    ["{{ if .Keywords }}find/{{ .Keywords }}{{ else }}new{{ end }}", "find/blue boat"],
    ["{{ if and (.Keywords) (eq .Config.fast .False) }}slow{{ else }}fast{{ end }}", "slow"],
    ["{{ if or .Config.fast .Config.none }}a{{ else }}{{ if ne .Config.sort \"size\" }}b{{ else }}c{{ end }}{{ end }}", "b"],
    ["{{ join .Categories \",\" }}|{{ range $i, $c := .Categories }}{{ $i }}={{ $c }};{{ end }}", "10,20|0=10;1=20;"],
    ["{{ re_replace .Keywords \"[^a-z]+\" \".\" }}", "blue.boat"],
  ])("fills %s", (template, text) => expect(fill(template, scope)).toBe(text));

  it("applies filters in order and with .NET patterns", () => {
    const filters = [{ name: "re_replace", args: ["(?i)^THE\\s+(\\w+)", "${1}"] }, { name: "append", args: [" {{ .Config.sort }}"] }, { name: "toupper", args: [] }];
    expect(applyFilters("The Boat 2026", filters, scope)).toBe("BOAT 2026 DATE");
    expect(applyFilters("a/b/c", [{ name: "split", args: ["/", "-1"] }], scope)).toBe("c");
    expect(applyFilters("Лодка Boat", [{ name: "re_replace", args: ["[\\p{IsCyrillic}]+\\s*", ""] }], scope)).toBe("Boat");
  });

  it("reads dates, ages and sizes", () => {
    expect(new Date(parseDate("Mar 5, 2026, 1:05 pm -05:00", "MMM d, yyyy, h:mm tt zzz", NOW)!).toISOString()).toBe("2026-03-05T18:05:00.000Z");
    // No year: the last such day in the past.
    expect(new Date(parseDate("12-30 08:00", "MM-dd HH:mm", NOW)!).toISOString()).toBe("2025-12-30T08:00:00.000Z");
    expect(parseDate("yesterday", "yyyy-MM-dd", NOW)).toBeNull();
    expect(parseAge("1 day and 2 hours ago", NOW)).toBe(NOW - 26 * 3_600_000);
    expect(parseAge("2 months ago", NOW)).toBe(NOW - 60 * 86_400_000);
    expect(parseAnyDate("Today 09:15", NOW)).toBe(Date.UTC(2026, 5, 15, 9, 15));
    expect(parseAnyDate("Sat, 05 Dec 2026 10:00:00 +0000", NOW)).toBe(Date.UTC(2026, 11, 5, 10));
    expect(parseAnyDate("1767225600", NOW)).toBe(1_767_225_600_000);
    expect(["1.5 GB", "1,234.5 MiB", "1,5 GB", "700 Mo", "2048"].map(parseSize)).toEqual([1_610_612_736, 1_294_467_072, 1_610_612_736, 734_003_200, 2048]);
  });
});

describe("reading a site file", () => {
  it("shows the site and its choices", () => {
    const file = readSiteFile(siteFile({ settings: `settings:
  - {name: sort, type: select, label: Order, default: date, options: {date: Newest, size: Largest}}
  - {name: safe, type: checkbox, label: Only trusted, default: true}
  - {name: note, type: info_flaresolverr}` }));
    expect(file).toMatchObject({ name: "Harbour Films", links: ["https://harbour.example/", "https://mirror.harbour.example/"], browserCheck: true });
    expect(file.settings.map(({ name }) => name)).toEqual(["sort", "safe"]);
    expect(siteValues(file.settings, { sort: "unknown", safe: false, other: "x" })).toEqual({ sort: "date", safe: false });
  });

  it.each([
    ["a private site", siteFile().replace("type: public", "type: private"), /needs an account/],
    ["a sign-in", siteFile({ head: "login: {path: enter, method: post}" }), /needs an account/],
    ["an unknown filter", siteFile().replace("name: querystring", "name: constructor"), /filter "constructor"/],
    ["an unknown template function", siteFile().replace("{{ .Config.sitelink }}", "{{ exec .Keywords }}"), /function "exec"/],
    ["a selector that is not valid", siteFile().replace("td.size", "td:sized"), /selector "td:sized"/],
    ["no download link", siteFile().replace("    magnet:", "    other:"), /where the download is/],
    ["no web address", siteFile().replaceAll("https://", "file://"), /no web address/],
    ["text that is not YAML", "{ not: [valid", /not a valid YAML/],
    ["another YAML file", "name: test\n", /does not describe a torrent site/],
  ])("refuses %s with the reason", (_name, source, reason) => expect(() => readSiteFile(source)).toThrow(reason));
});

describe("searching a site", () => {
  it.each([["Étoile", "Etoile"], ["Etoile", "Etoile\u0301"], ["カ\u3099ラス", "ガラス"]])(
    "matches equivalent spellings for %s without changing the typed query", async (query, title) => {
      const site = target(siteFile().replace("  rows:\n", "  rows:\n    filters: [{name: andmatch}]\n"));
      const { requests, fetchPage } = answering(page(row(title, 10), row("Unrelated", 10, "f".repeat(40))));
      const { releases } = await searchSite(site, { query, categories: [2000] }, fetchPage);
      expect(releases.map(r => r.title)).toEqual([title]);
      expect(decodeURIComponent(new URL(requests[0]!.url).pathname)).toBe(`/find/${query}/`);
    });


  it("asks for the words and the categories, and reads the page", async () => {
    const { requests, fetchPage } = answering(page(row("Blue Boat 2026 1080p", 10), row("Blue Boat Songs", 30, "f".repeat(40))));
    const { releases } = await searchSite(target(siteFile()), { query: "Blue Boat & Sea", categories: [2000] }, fetchPage);
    expect(requests.map(({ url }) => url)).toEqual(["https://harbour.example/find/Blue+Boat+%26+Sea/?c[]=10&sort=https%3A%2F%2Fharbour.example%2F"]);
    // The music release does not belong to a search for films.
    expect(releases).toEqual([{
      guid: `btih:${HASH}`, title: "Blue Boat 2026 1080p", kind: "torrent", downloadUrl: `magnet:?xt=urn:btih:${HASH}&dn=x`, infoUrl: "https://harbour.example/item/1",
      sizeBytes: 1_610_612_736, publishedAt: "2026-03-05T08:30:00.000Z", seeders: 1204, leechers: 7, categories: [2040],
    }]);
  });

  it("adds the episode to the words one time", async () => {
    const { requests, fetchPage } = answering(page());
    const site = target(siteFile());
    await searchSite(site, { query: "Blue Boat", categories: [5000], season: 1, episode: 2 }, fetchPage);
    await searchSite(site, { query: "Blue Boat S01E02", categories: [5000], season: 1, episode: 2 }, fetchPage);
    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual(["/find/Blue+Boat+S01E02/", "/find/Blue+Boat+S01E02/"]);
  });

  it("reads a JSON answer with several releases in one row", async () => {
    const source = siteFile({ search: `  paths:
    - path: api/list
      response: {type: json}
  inputs: {q: "{{ .Keywords }}"}
  rows:
    selector: data.films:has(files)
    attribute: files
    multiple: true
    count: {selector: data.total}
  fields:
    category: {text: 10}
    _quality: {selector: quality}
    title: {selector: ..name, filters: [{name: append, args: " {{ .Result._quality }}"}]}
    details: {selector: ..page}
    infohash: {selector: hash}
    size: {selector: bytes}
    date: {selector: added}
    seeders: {selector: up}` });
    const film = { name: "Blue Boat", page: "javascript:alert(1)", files: [{ quality: "720p", hash: HASH, bytes: 500, added: 1767225600, up: 3 }, { quality: "1080p", hash: "a".repeat(40), bytes: 900, added: 1767225600, up: 0 }] };
    const found = await searchSite(target(source), { query: "boat", categories: [] }, answering(JSON.stringify({ data: { total: 1, films: [film, { name: "No files" }] } })).fetchPage);
    expect(found.releases.map(({ title, sizeBytes, seeders }) => [title, sizeBytes, seeders])).toEqual([["Blue Boat 720p", 500, 3], ["Blue Boat 1080p", 900, 0]]);
    expect(found.releases[0]).toMatchObject({ downloadUrl: `magnet:?xt=urn:btih:${HASH}&dn=Blue%20Boat%20720p`, publishedAt: "2026-01-01T00:00:00.000Z" });
    // A script address never reaches the page.
    expect(found.releases[0]).not.toHaveProperty("infoUrl");
    expect((await searchSite(target(source), { query: "boat", categories: [] }, answering("{\"data\":{\"total\":0}}").fetchPage)).releases).toEqual([]);
    await expect(searchSite(target(source), { query: "boat", categories: [] }, answering("<html>").fetchPage)).rejects.toMatchObject({ code: "parse_error" });
  });

  it("sends no request for a kind that the site does not have", async () => {
    const { fetchPage, requests } = answering(page(row("Blue Boat", 10)));
    expect((await searchSite(target(siteFile()), { query: "boat", categories: [7000] }, fetchPage)).releases).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("reads a long open template at once", () => {
    const start = Date.now();
    readSiteFile(siteFile().replace("find/{{ .Keywords }}/", `find/{{${" ".repeat(100_000)}`));
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it("says when the pages of the site changed", async () => {
    const changed = page(row("Blue Boat", 10)).replace("magnet:?", "mag:?");
    await expect(searchSite(target(siteFile()), { query: "boat", categories: [] }, answering(changed).fetchPage)).rejects.toThrow("does not match the pages of the site");
  });

  it("keeps the results of the pages that work", async () => {
    const source = siteFile().replace("    - path: \"find/{{ .Keywords }}/\"", "    - path: one\n    - path: two");
    const result = await searchSite(target(source), { query: "boat", categories: [] }, async (request) =>
      request.url.includes("/one") ? { status: 503, url: request.url, body: Buffer.from("") } : { status: 200, url: request.url, body: Buffer.from(page(row("Blue Boat", 10))) });
    expect(result.releases).toHaveLength(1);
  });

  it("finds the download link on the page of a release", async () => {
    const source = siteFile({ download: "download:\n  selectors:\n    - {selector: a.missing, attribute: href}\n    - {selector: 'a[href$=\".torrent\"]', attribute: href}" });
    const { fetchPage } = answering("<a href='/get/7.torrent'>Get</a>");
    expect(await resolveSiteDownload(target(source), "https://harbour.example/item/7", "Blue Boat", fetchPage)).toBe("https://harbour.example/get/7.torrent");
    await expect(resolveSiteDownload(target(source), "https://harbour.example/item/7", "Blue Boat", answering("<p>Gone</p>").fetchPage)).rejects.toThrow("no download link");
    await expect(resolveSiteDownload(target(source), "https://harbour.example/item/7", "Blue Boat", answering("<a href='javascript:x.torrent'>Get</a>").fetchPage)).rejects.toThrow("no download link");
  });
});

describe("requests of a site file", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "100.101.102.103", "169.254.169.254", "0.0.0.0", "::1", "::ffff:192.168.1.1", "fd00::1", "fe80::1"])(
    "treats %s as private", (address) => expect(isPublicAddress(address)).toBe(false));
  it("treats internet addresses as public", () => expect(["203.0.113.5", "2001:db8::1"].every(isPublicAddress)).toBe(true));

  const job = (baseUrl: string, source = siteFile()): SiteJob => ({ kind: "search", source, baseUrl, values: {}, query: { query: "boat", categories: [] } });
  it.each(["http://127.0.0.1:9/", "http://localhost:9/", "http://[::1]:9/", "http://192.168.1.1/", "http://2130706433:9/"])(
    "refuses %s in the worker", (address) => expect(runSiteJob(job(address))).rejects.toThrow("not on the public internet"));

  it("refuses a redirect to a private address and reads a packed page", async () => {
    let origin = "";
    const server: Server = createServer((request, response) => {
      if (request.url === "/away") return void response.writeHead(302, { location: "http://127.0.0.1:9/secret" }).end();
      if (request.url === "/check") return void response.writeHead(403, { "cf-mitigated": "challenge" }).end("no");
      if (request.url === "/move") return void response.writeHead(302, { location: `${origin}/page` }).end();
      response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("hello"));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    // The name stands for a public site. Only the test sends it to this computer.
    origin = `http://site.example:${(server.address() as AddressInfo).port}`;
    const lookup: LookupFunction = (_name, options, done) => (options.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4));
    const ask = (path: string) => fetchSitePage({ url: `${origin}${path}`, headers: [] }, lookup);
    try {
      const moved = await ask("/move");
      expect([Buffer.from(moved.body).toString(), moved.url]).toEqual(["hello", `${origin}/page`]);
      await expect(ask("/away")).rejects.toThrow("not on the public internet");
      await expect(ask("/check")).rejects.toThrow("browser check");
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("ends a pattern that never finishes, while the server keeps working", async () => {
    // The first field runs before any request, so that no network is necessary.
    const source = siteFile().replace("  rows:\n", "  keywordsfilters:\n    - {name: re_replace, args: [\"^(a+)+$\", \"\"]}\n  rows:\n");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const slow = { ...job("https://harbour.example/", source), query: { query: `${"a".repeat(60)}!`, categories: [] } } as SiteJob;
    await expect(runSiteJob(slow, 1_000)).rejects.toThrow("did not end within 1 seconds");
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(20);
  });
});

describe("a site file as an indexer", () => {
  let db: Kysely<Db>;
  let service: IndexerSettingsService;
  let jobs: SiteJob[];
  const release = { guid: `btih:${HASH}`, title: "Blue Boat 2026 1080p WEB-DL", kind: "torrent" as const, downloadUrl: "https://harbour.example/item/7", sizeBytes: 5, publishedAt: "2026-03-05T08:30:00.000Z", seeders: 4, categories: [2040] };

  beforeEach(async () => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    service = new IndexerSettingsService(db);
    jobs = [];
    service.setSiteRunner(async (job) => {
      jobs.push(job);
      return job.kind === "search" ? { releases: [release], requests: 1 } : `magnet:?xt=urn:btih:${HASH}`;
    });
  });
  afterEach(async () => { await db.destroy(); });

  const add = (over = {}) => service.add({ name: "Harbour", protocol: "site", baseUrl: "https://harbour.example/", siteFile: siteFile({ settings: "settings:\n  - {name: safe, type: checkbox, label: Safe, default: false}" }), siteValues: { safe: true }, ...over });

  it("saves the file, returns no file text, and keeps it when only a choice changes", async () => {
    const saved = await add();
    expect(saved).toMatchObject({ protocol: "site", hasApiKey: false, site: { name: "Harbour Films", values: { safe: true } } });
    expect(JSON.stringify(await service.list())).not.toContain("categorymappings");
    expect((await service.update(saved.id, { siteValues: { safe: false } })).site?.values).toEqual({ safe: false });
    expect((await service.update(saved.id, { name: "Harbour 2" })).site?.values).toEqual({ safe: false });
    await expect(service.update(saved.id, { protocol: "torznab" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(add({ name: "Other", siteFile: "name: x" })).rejects.toMatchObject({ statusCode: 400, message: "Tantalar cannot use this site file: it does not describe a torrent site." });
    await expect(add({ name: "Other", siteFile: undefined })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("reads a file that takes too long away from the server", async () => {
    const start = Date.now();
    // Large enough to exceed the 5s read timeout without exhausting the worker's 256 MB heap limit.
    const reading = service.inspectSiteFile(`[${",".repeat(120_000)}`);
    let ticks = 0;
    const clock = setInterval(() => { ticks += 1; }, 50);
    await expect(reading).rejects.toMatchObject({ statusCode: 400, message: "Tantalar cannot use this site file: it takes too long to read." });
    clearInterval(clock);
    expect(Date.now() - start).toBeLessThan(10_000);
    expect(ticks).toBeGreaterThan(20);
    const deep = siteFile().replace("find/{{ .Keywords }}/", `find/{{ ${"(".repeat(60_000)} }}/`);
    await expect(service.inspectSiteFile(deep)).rejects.toMatchObject({ statusCode: 400, message: "Tantalar cannot use this site file: it is too complex to read." });
  }, 15_000);

  it("keeps the last slash of the address, because the links of the file need it", async () => {
    const saved = await add({ baseUrl: "https://mirror.harbour.example/films/" });
    expect(saved.baseUrl).toBe("https://mirror.harbour.example/films/");
    await service.search({ mode: "interactive", query: "Blue Boat" });
    expect(jobs[0]).toMatchObject({ baseUrl: "https://mirror.harbour.example/films/" });
    expect((await service.update(saved.id, { baseUrl: "https://harbour.example/" })).baseUrl).toBe("https://harbour.example/");
    expect((await service.update(saved.id, { name: "Harbour 2" })).baseUrl).toBe("https://harbour.example/");
    // Only the last slash changes.
    for (const baseUrl of ["https://mirror.harbour.example/films", "https://mirror.harbour.example/films/"]) {
      expect((await service.update(saved.id, { baseUrl })).baseUrl).toBe(baseUrl);
    }
    await expect(service.update(saved.id, { baseUrl: "films" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("searches it together with the other indexers and tests it", async () => {
    const saved = await add();
    const { releases } = await service.search({ mode: "interactive", query: "Blue Boat", categories: [1000] });
    expect(releases).toEqual([{ ...release, indexerId: saved.id }]);
    expect(jobs[0]).toMatchObject({ kind: "search", values: { safe: true }, query: { query: "Blue Boat", categories: [2000] } });
    expect(await service.test(saved.id)).toMatchObject({ ok: true, detail: "found 1 release" });
    service.setSiteRunner(async () => ({ releases: [], requests: 1 }));
    expect(await service.test(saved.id)).toMatchObject({ ok: false, code: "parse_error" });
  });

  it("shares the allowance between site requests and stops a fallback at the limit", async () => {
    const saved = await add({ limits: { automaticPerHour: 1, spacingSeconds: 0 } });
    const sent: string[] = [];
    service.setSiteRunner(async (_job, _timeout, hooks) => {
      for (const page of ["main", "fallback"]) {
        await hooks!.beforeRequest();
        sent.push(page);
      }
      return { releases: [], requests: sent.length };
    });
    const result = await service.search({ mode: "automatic", query: "Blue Boat" });
    expect(result.deferred).toBe(true);
    expect(sent).toEqual(["main"]);
    expect((await service.get(saved.id)).allowance.remainingHour).toBe(0);
  });

  it("keeps the request delay of the site between two searches", async () => {
    await add({ siteFile: siteFile({ head: "requestDelay: 0.3" }) });
    const start = Date.now();
    await Promise.all([service.search({ mode: "interactive", query: "a" }), service.search({ mode: "interactive", query: "b" })]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(290);
  });

  it("gives the download client the link from the page, and the job keeps the link of the search", async () => {
    const saved = await add();
    const container = new ServiceContainer();
    const added: Array<Record<string, unknown>> = [];
    container.register({ pluginId: CONFIGURED_INDEXERS, capability: "dev.tantalar.capability.indexer", invoke: async (operation, input) => {
      expect(operation).toBe("resolve-download");
      const { indexerId, url, title } = input as Record<string, string>;
      return service.resolveDownload(indexerId!, url!, title!);
    } });
    container.register({ pluginId: "dev.tantalar.plugin.torrent-native", capability: "dev.tantalar.capability.download-client", invoke: async (_operation, input) => {
      added.push(input as Record<string, unknown>);
      return { downloadId: "job-1", itemKey: "movie-1", kind: "torrent", title: release.title, state: "queued", progressPercent: 0, sizeBytes: 5, savePath: "/downloads" };
    } });
    const kept: string[] = [];
    const store = { siblingSourceRefs: async () => [], findActive: async () => null, findByProvider: async () => null,
      create: async (input: { sourceRef: string }) => { kept.push(input.sourceRef); return { created: true, record: { jobId: "1", providerJobId: "job-1" } }; }, updateProgress: async () => undefined };
    const pipeline = new GrabPipeline({ bus: new EventBus(db), container, jobs: store as never });
    const candidate = toCandidate({ ...release, indexerId: saved.id });
    const grab = () => pipeline.decide({ itemKey: "movie-1", candidates: [candidate], profile: { name: "hd", preferredQualities: ["1080p"] }, mode: "interactive", chosenGuid: release.guid });
    expect((await grab()).grabbed).toBe(true);
    expect(added[0]).toMatchObject({ sourceUrl: `magnet:?xt=urn:btih:${HASH}`, publicOnly: true });
    expect(kept).toEqual([releaseSourceRef(release.downloadUrl)]);

    service.setSiteRunner(async () => { throw new Error("secret detail"); });
    await expect(grab()).rejects.toMatchObject({ statusCode: 409, message: "Harbour: the site could not be read. Choose another release." });
    expect(added).toHaveLength(1);
  });
});

it("stops a site search before a second path after a refusal", async () => {
  const site = target(siteFile().replace('  inputs:', '    - path: other\n  inputs:'));
  let count = 0;
  await expect(searchSite(site, { query: "boat", categories: [] }, async request => {
    count++;
    return { status: 429, body: Buffer.alloc(0), url: request.url };
  })).rejects.toMatchObject({ code: "rate_limited" });
  expect(count).toBe(1);
});
