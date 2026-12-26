/** What a torrent can make Tantalar contact when internet downloads are on. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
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
    if (path === "/to-home") return void response.writeHead(302, { location: `http://${HOME}:${port(home)}/redirect` }).end();
    if (path === "/to-name") return void response.writeHead(302, { location: `http://home.example:${port(home)}/redirect` }).end();
    if (path === "/to-tls") return void response.writeHead(302, { location: `https://site.example:${port(site)}/tls` }).end();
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
