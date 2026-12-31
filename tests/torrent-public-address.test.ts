/** What a torrent can make Tantalar contact when internet downloads are on. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { createSocket, type Socket } from "node:dgram";
import { createServer, type Server } from "node:http";
import { createServer as createPeer, type AddressInfo, type Server as PeerServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { PUBLIC, standInNames } from "./support/public-stand-in.js";
import { makeSyntheticTorrent } from "../plugins/torrent-native/src/synthetic.js";
import { WebTorrentEngine } from "../plugins/torrent-native/src/webtorrent-engine.js";

vi.mock("node:net", async (original) => (await import("./support/public-stand-in.js")).publicStandIn(original));

const HOME = "127.0.0.1";
const seen: string[] = [];
let site: Server;
let home: Server;
let homeUdp: Socket;
let peers: Array<{ address: string; server: PeerServer }>;
const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
const compact = (address: string, value: number) => Buffer.from([...address.split(".").map(Number), value >> 8, value & 255]);

let restoreNames: () => void;

beforeAll(async () => {
  restoreNames = standInNames();
  peers = [HOME, PUBLIC].map((address) => ({ address, server: createPeer((socket) => { seen.push(`peer ${address}`); socket.on("error", () => undefined); socket.destroy(); }) }));
  home = createServer((request, response) => { seen.push(`home ${request.url!.split("?")[0]}`); response.end(); });
  homeUdp = createSocket("udp4").on("message", () => seen.push("home udp"));
  site = createServer((request, response) => {
    const path = request.url!.split("?")[0]!;
    seen.push(`site ${path}`);
    if (path === "/to-home" || path.startsWith("/to-home/")) return void response.writeHead(302, { location: `http://${HOME}:${port(home)}/redirect` }).end();
    if (path === "/to-int-home") return void response.writeHead(302, { location: `http://2130706433:${port(home)}/redirect` }).end();
    if (path === "/to-rel-home") return void response.writeHead(302, { location: `//home.example:${port(home)}/redirect` }).end();
    if (path === "/to-creds") return void response.writeHead(302, { location: `http://user:pass@site.example:${port(site)}/announce` }).end();
    if (path === "/to-name") return void response.writeHead(302, { location: `http://home.example:${port(home)}/redirect` }).end();
    if (path === "/to-tls") return void response.writeHead(302, { location: `https://site.example:${port(site)}/tls` }).end();
    if (path === "/bad-port" || path.startsWith("/bad-port/")) return void response.writeHead(302, { location: "http://site.example:99999/announce" }).end();
    if (path === "/bad-tls-port") return void response.writeHead(302, { location: "https://site.example:99999/announce" }).end();
    if (path === "/zero-port") return void response.writeHead(302, { location: "http://site.example:0/announce" }).end();
    if (path === "/non-numeric-port") return void response.writeHead(302, { location: "http://site.example:abc/announce" }).end();
    if (path === "/bad-scheme" || path.startsWith("/bad-scheme/")) return void response.writeHead(302, { location: "ftp://site.example/announce" }).end();
    if (path === "/file-scheme") return void response.writeHead(302, { location: "file:///etc/hosts" }).end();
    if (path === "/empty-host") return void response.writeHead(302, { location: "http:///announce" }).end();
    if (path === "/bad-gzip") return void response.writeHead(200, { "content-encoding": "gzip" }).end("not-gzip-data");
    if (path === "/loop") return void response.writeHead(302, { location: "/loop" }).end();
    if (path === "/moved") return void response.writeHead(302, { location: "/announce" }).end();
    const list = Buffer.concat(peers.map(({ address, server }) => compact(address, port(server))));
    response.end(Buffer.concat([Buffer.from(`d8:intervali1800e5:peers${list.length}:`), list, Buffer.from("e")]));
  });
  await new Promise<void>((done) => site.listen(0, PUBLIC, done));
  await new Promise<void>((done) => home.listen(0, HOME, done));
  await new Promise<void>((done) => homeUdp.bind(0, HOME, done));
  for (const { address, server } of peers) await new Promise<void>((done) => server.listen(0, address, done));
});
afterAll(async () => {
  restoreNames();
  homeUdp.close();
  await Promise.all([site, home, ...peers.map(({ server }) => server)].map((server) => new Promise((done) => server.close(done))));
  cleanupTempDirectories();
});

it.each(["file", "magnet"] as const)("contacts only public trackers and peers of a %s", async (sourceKind) => {
  seen.length = 0;
  const directory = mkdtempSync(join(tmpdir(), "tantalar-public-address-"));
  const root = join(directory, "downloads");
  mkdirSync(root);
  const at = (path: string) => `http://site.example:${port(site)}${path}`;
  const announceUrls = [
    at("/moved"), at("/to-home"), at("/to-name"), at("/to-tls"),
    `http://${HOME}:${port(home)}/direct`, `http://home.example:${port(home)}/direct`,
    `udp://${HOME}:${homeUdp.address().port}/announce`, `udp://2130706433:${homeUdp.address().port}/announce`,
  ];
  const torrent = makeSyntheticTorrent(directory, `Public-${sourceKind}`, { fileCount: 1, fileBytes: 32 * 1024, pieceLength: 16 * 1024, announceUrls });
  const engine = new WebTorrentEngine({ trackerMode: "public", dhtBootstrap: false, metadataTimeoutMs: 3_000 });
  const added = engine.add({
    source: sourceKind === "file" ? torrent.torrentPath : `magnet:?xt=urn:btih:${torrent.infoHash}${announceUrls.map((url) => `&tr=${encodeURIComponent(url)}`).join("")}`,
    sourceKind,
    downloadPath: join(root, torrent.name),
  });
  try {
    if (sourceKind === "file") await added;
    else await expect(added).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(seen).toEqual(expect.arrayContaining(["site /announce", "site /to-home", "site /to-name", "site /to-tls", `peer ${PUBLIC}`])), 5_000);
    await new Promise((done) => setTimeout(done, 500));
    expect(seen.filter((entry) => entry.startsWith("home") || entry === `peer ${HOME}`)).toEqual([]);
  } finally {
    await engine.destroy();
  }
});

it("survives hostile tracker redirects to bad ports, schemes, or invalid addresses", async () => {
  seen.length = 0;
  const directory = mkdtempSync(join(tmpdir(), "tantalar-hostile-redirect-"));
  const root = join(directory, "downloads");
  mkdirSync(root);
  const at = (path: string) => `http://site.example:${port(site)}${path}`;
  const announceUrls = [
    at("/bad-port"),
    at("/bad-tls-port"),
    at("/zero-port"),
    at("/non-numeric-port"),
    at("/bad-scheme"),
    at("/file-scheme"),
    at("/empty-host"),
    at("/to-int-home"),
    at("/to-rel-home"),
    at("/to-creds"),
    at("/bad-gzip"),
    at("/loop"),
    "udp://site.example:0/announce",
    at("/moved"),
  ];
  const torrent = makeSyntheticTorrent(directory, "HostileRedirects", {
    fileCount: 1,
    fileBytes: 32 * 1024,
    pieceLength: 16 * 1024,
    announceUrls,
  });
  const engine = new WebTorrentEngine({ trackerMode: "public", dhtBootstrap: false, metadataTimeoutMs: 3_000 });
  try {
    await engine.add({
      source: torrent.torrentPath,
      sourceKind: "file",
      downloadPath: join(root, torrent.name),
    });
    await vi.waitFor(() => expect(seen).toEqual(expect.arrayContaining([
      "site /bad-port",
      "site /bad-tls-port",
      "site /zero-port",
      "site /non-numeric-port",
      "site /bad-scheme",
      "site /file-scheme",
      "site /empty-host",
      "site /to-int-home",
      "site /to-rel-home",
      "site /to-creds",
      "site /bad-gzip",
      "site /loop",
      "site /announce",
      `peer ${PUBLIC}`,
    ])), 5_000);
    await new Promise((done) => setTimeout(done, 500));
    expect(seen.filter((entry) => entry.startsWith("home") || entry === `peer ${HOME}`)).toEqual([]);
  } finally {
    await engine.destroy();
  }
});

it("survives hostile tracker redirects and port-zero UDP trackers in loopback mode", async () => {
  const localHits: string[] = [];
  const localTracker = createServer((request, response) => {
    const path = request.url!.split("?")[0]!;
    localHits.push(path);
    if (path === "/bad-port") return void response.writeHead(302, { location: "http://127.0.0.1:99999/x" }).end();
    if (path === "/bad-scheme") return void response.writeHead(302, { location: "ftp://127.0.0.1/x" }).end();
    response.end("d8:intervali1800e5:peers0:e");
  });
  await new Promise<void>((done) => localTracker.listen(0, HOME, done));
  const localPort = port(localTracker);
  const directory = mkdtempSync(join(tmpdir(), "tantalar-loopback-hostile-"));
  const root = join(directory, "downloads");
  mkdirSync(root);
  const torrent = makeSyntheticTorrent(directory, "LoopbackHostile", {
    fileCount: 1,
    fileBytes: 32 * 1024,
    pieceLength: 16 * 1024,
    announceUrls: [
      `http://${HOME}:${localPort}/bad-port`,
      `http://${HOME}:${localPort}/bad-scheme`,
      `udp://${HOME}:0/announce`,
      `http://${HOME}:${localPort}/ok`,
    ],
  });
  const engine = new WebTorrentEngine({ trackerMode: "loopback", metadataTimeoutMs: 3_000 });
  try {
    await engine.add({
      source: torrent.torrentPath,
      sourceKind: "file",
      downloadPath: join(root, torrent.name),
    });
    await vi.waitFor(() => expect(localHits).toEqual(expect.arrayContaining(["/bad-port", "/bad-scheme", "/ok"])), 5_000);
  } finally {
    await engine.destroy();
    await new Promise((done) => localTracker.close(done));
  }
});

it("downloads via public web seeds while blocking private web seeds and hostile web seed redirects", async () => {
  seen.length = 0;
  const directory = mkdtempSync(join(tmpdir(), "tantalar-web-seed-"));
  const root = join(directory, "downloads");
  mkdirSync(root);

  const webSeedPayloads = new Map<string, Buffer>();
  const seedServer = createServer((request, response) => {
    const pathname = decodeURIComponent(request.url!.split("?")[0]!);
    if (pathname.startsWith("/moved/")) {
      response.writeHead(302, { location: `/files/${pathname.slice("/moved/".length)}` }).end();
      return;
    }
    const payload = webSeedPayloads.get(pathname);
    if (!payload) {
      response.writeHead(404).end();
      return;
    }
    const rangeHeader = request.headers.range;
    const match = typeof rangeHeader === "string" ? /^bytes=(\d+)-(\d+)$/.exec(rangeHeader) : null;
    if (match) {
      const start = Number(match[1]);
      const end = Math.min(payload.length - 1, Number(match[2]));
      const slice = payload.subarray(start, end + 1);
      response.writeHead(206, {
        "content-range": `bytes ${start}-${end}/${payload.length}`,
        "content-length": String(slice.length),
      }).end(slice);
      return;
    }
    response.writeHead(200, { "content-length": String(payload.length) }).end(payload);
  });
  await new Promise<void>((done) => seedServer.listen(0, PUBLIC, done));
  const seedPort = port(seedServer);

  const torrent = makeSyntheticTorrent(directory, "ArchiveRelease", {
    // Non-piece-aligned files so pieces span file 0 -> file 1 -> file 2 boundaries.
    fileCount: 3,
    fileBytes: 20_000,
    pieceLength: 16 * 1024,
    announceUrls: [`http://site.example:${port(site)}/bad-port`],
    webSeeds: [
      `http://${HOME}:${port(home)}/private/`,
      `http://home.example:${port(home)}/private-name/`,
      `http://site.example:${port(site)}/to-home/`,
      `http://site.example:${port(site)}/bad-port/`,
      `http://site.example:${port(site)}/bad-scheme/`,
      `http://site.example:${seedPort}/moved/`,
    ],
  });
  for (const [relativePath, bytes] of Object.entries(torrent.payloads)) {
    webSeedPayloads.set(`/files/${torrent.name}/${relativePath}`, Buffer.from(bytes));
  }

  const engine = new WebTorrentEngine({ trackerMode: "public", dhtBootstrap: false, metadataTimeoutMs: 5_000 });
  try {
    const added = await engine.add({
      source: torrent.torrentPath,
      sourceKind: "file",
      downloadPath: join(root, torrent.name),
    });
    await vi.waitFor(() => expect(engine.get(added.infoHash)?.done).toBe(true), 10_000);
    const verified = await engine.verify(added.infoHash);
    expect(verified).toEqual({
      verifiedPieces: torrent.piecesTotal,
      totalPieces: torrent.piecesTotal,
      corruptedFiles: [],
    });
    for (const [relativePath, bytes] of Object.entries(torrent.payloads)) {
      expect(readFileSync(join(root, torrent.name, relativePath))).toEqual(Buffer.from(bytes));
    }
    await new Promise((done) => setTimeout(done, 300));
    expect(seen.filter((entry) => entry.startsWith("home") || entry === `peer ${HOME}`)).toEqual([]);
  } finally {
    await engine.destroy();
    await new Promise((done) => seedServer.close(done));
  }
}, 20_000);
