import { afterEach, describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import type { AddressInfo } from "node:net";
import {
  MemoryNntpEngine, MemoryPar2Repairer, MemoryUnpacker, type NntpServerConfig,
} from "../plugins/usenet-native/src/engine.js";
import { encodeYenc } from "../plugins/usenet-native/src/fixtures.js";
import { TlsNntpTransport } from "../plugins/usenet-native/src/nntp.js";

const CERT = readFileSync(resolve("tests/fixtures/usenet/localhost-cert.pem"), "utf8");
const KEY = readFileSync(resolve("tests/fixtures/usenet/localhost-key.pem"), "utf8");

const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>(done => { server.close(() => done()); });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A news server that says goodbye on an idle connection, as RFC 3977 section 3.1 permits (400), then closes it. */
async function newsServer(reply: (id: string) => string) {
  let connections = 0;
  const open = new Set<TLSSocket>();
  const server = createServer({ key: KEY, cert: CERT }, socket => {
    connections += 1;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => undefined);
    socket.write("200 ready\r\n");
    let buffer = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line.startsWith("AUTHINFO USER")) socket.write("381 password\r\n");
        else if (line.startsWith("AUTHINFO PASS")) socket.write("281 ok\r\n");
        else if (line.startsWith("ARTICLE ")) { socket.write(reply(line.slice(8)), "latin1"); }
        else if (line === "QUIT") socket.end("205 bye\r\n");
        else socket.write("500 what\r\n");
      }
    });
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as AddressInfo).port, connections: () => connections, goodbye: async (text: string) => {
    const closed = [...open].map(socket => new Promise<void>(done => socket.once("close", () => done())));
    for (const socket of open) socket.end(text);
    await Promise.all(closed);
    await new Promise(done => setTimeout(done, 50));
  } };
}

function config(port: number, name = "primary", priority = 0): NntpServerConfig & { tls: true; ca: string } {
  return { name, host: "127.0.0.1", port, tls: true, username: "u", password: "p", priority, maxConnections: 1, ca: CERT };
}

type Config = ReturnType<typeof config>;
function engineWith(configs: Config[]): MemoryNntpEngine {
  return new MemoryNntpEngine({ passMs: 0, servers: configs, transports: configs.map(cfg => new TlsNntpTransport(cfg)), repairer: new MemoryPar2Repairer(new Map()), unpacker: new MemoryUnpacker(new Map()) });
}
function release(count: number) {
  const root = mkdtempSync(join(tmpdir(), "tantalar-nntp-recovery-"));
  roots.push(root);
  const parts = Array.from({ length: count }, (_, n) => Buffer.from(`synthetic part ${n} `));
  const nzbPath = join(root, "movie.nzb");
  writeFileSync(nzbPath, `<nzb><file subject="&quot;movie.mkv&quot; yEnc (1/${count})"><segments>${parts.map((part, n) =>
    `<segment bytes="${part.length}" number="${n + 1}">a${n}@fixture.invalid</segment>`).join("")}</segments></file></nzb>`);
  const article = (id: string) => {
    const n = Number(/a(\d+)@/.exec(id)![1]);
    return `220 article\r\nX: y\r\n\r\n${encodeYenc(parts[n]!, "movie.mkv", n + 1, count).replace(" crc32=", " pcrc32=")}.\r\n`;
  };
  return { source: { sourceKind: "nzb-path" as const, sourcePath: nzbPath, downloadPath: join(root, "job") }, article, bytes: Buffer.concat(parts) };
}

describe("connections that the news server closes while idle", () => {
  it.each(["a plain close", "400 idle timeout"])("fetches the next article on a new connection after %s", async text => {
    const server = await newsServer(() => "220 article\r\nX: y\r\n\r\nbody\r\n.\r\n");
    const transport = new TlsNntpTransport(config(server.port));
    await transport.article("one@fixture.invalid");
    await server.goodbye(text.startsWith("400") ? `${text}\r\n` : "");
    await expect(transport.article("two@fixture.invalid")).resolves.toMatchObject({ body: "body\r\n" });
    expect(server.connections()).toBe(2);
    await transport.close();
  });

  it("opens a new connection when the server says goodbye in answer to the next request", async () => {
    let first = true;
    const server = await newsServer(() => {
      const reply = first ? "400 idle timeout\r\n" : "220 article\r\nX: y\r\n\r\nbody\r\n.\r\n";
      first = false;
      return reply;
    });
    const transport = new TlsNntpTransport(config(server.port));
    await expect(transport.article("one@fixture.invalid")).resolves.toMatchObject({ body: "body\r\n" });
    expect(server.connections()).toBe(2);
    await transport.close();
  });

  it("continues a download that was paused longer than the idle time", async () => {
    const r = release(3);
    const server = await newsServer(r.article);
    const engine = engineWith([config(server.port)]);
    const job = await engine.add(r.source);
    await engine.advance(job.id);
    engine.pause(job.id);
    await server.goodbye("400 idle timeout\r\n");
    engine.resume(job.id);
    for (let i = 0; i < 4 && engine.get(job.id)!.state === "downloading"; i++) await engine.advance(job.id);
    const { state, failureReason } = engine.get(job.id)!;
    await engine.close();
    expect({ state, failureReason }).toEqual({ state: "completed", failureReason: undefined });
  });

  it("uses a fill server again after its idle connection closed", async () => {
    const r = release(100);
    const missing = ["<a1@fixture.invalid>", "<a90@fixture.invalid>"];
    const primary = await newsServer(id => missing.includes(id) ? "430 no such article\r\n" : r.article(id));
    const fill = await newsServer(r.article);
    const engine = engineWith([config(primary.port), config(fill.port, "fill", 1)]);
    const job = await engine.add(r.source);
    for (let i = 0; i < 10; i++) await engine.advance(job.id);
    expect(fill.connections()).toBe(1);
    await fill.goodbye("400 idle timeout\r\n");
    for (let i = 0; i < 100 && engine.get(job.id)!.state === "downloading"; i++) await engine.advance(job.id);
    const { state, failureReason } = engine.get(job.id)!;
    await engine.close();
    expect({ state, failureReason }).toEqual({ state: "completed", failureReason: undefined });
  });
});

describe("a main news server that is not reachable", () => {
  it("takes the articles from the next server", async () => {
    const r = release(2);
    const down = await newsServer(() => "430 no\r\n");
    const port = down.port;
    await new Promise<void>(done => { servers.splice(servers.length - 1, 1)[0]!.close(() => done()); });
    const second = await newsServer(r.article);
    const engine = engineWith([config(port), config(second.port, "second", 1)]);
    const job = await engine.add(r.source);
    for (let i = 0; i < 4 && ["queued", "downloading"].includes(engine.get(job.id)!.state); i++) await engine.advance(job.id);
    const { state, failureReason, warnings } = engine.get(job.id)!;
    await engine.close();
    expect(warnings).toEqual(state === "completed" ? ["News server primary failed: NNTP TLS connection failed"] : []);
    expect({ state, failureReason, second: second.connections() }).toEqual({ state: "completed", failureReason: undefined, second: 1 });
  });
});

describe("an article that the main server removed after a complaint", () => {
  it.each(["430 no such article", "451 article removed"])("takes it from the next server after %s", async text => {
    const r = release(2);
    const primary = await newsServer(id => id === "<a1@fixture.invalid>" ? `${text}\r\n` : r.article(id));
    const second = await newsServer(r.article);
    const engine = engineWith([config(primary.port), config(second.port, "second", 1)]);
    const job = await engine.add(r.source);
    for (let i = 0; i < 4 && ["queued", "downloading"].includes(engine.get(job.id)!.state); i++) await engine.advance(job.id);
    const { state, failureReason } = engine.get(job.id)!;
    await engine.close();
    expect({ state, failureReason }).toEqual({ state: "completed", failureReason: undefined });
  });
});

describe("an unreachable news server and an article that the other server does not have", () => {
  const missing = "<a1@fixture.invalid>";
  /** movie.mkv in three articles and a PAR2 file. The memory repairer returns the original video. */
  function repairable() {
    const r = release(3);
    const nzb = r.source.sourcePath;
    writeFileSync(nzb, readFileSync(nzb, "utf8").replace("</nzb>",
      `<file subject="&quot;movie.par2&quot; yEnc (1/1)"><segments><segment bytes="5" number="1">p1@fixture.invalid</segment></segments></file></nzb>`));
    const article = (id: string) => id.startsWith("<p")
      ? `220 article\r\nX: y\r\n\r\n${encodeYenc(Buffer.from("parity"), "movie.par2", 1, 1)}.\r\n` : r.article(id);
    const video = join(r.source.downloadPath, "movie.mkv");
    const repairer = Object.assign(new MemoryPar2Repairer(new Map([[video, r.bytes]])), { available: true });
    return { ...r, article, video, repairer };
  }
  async function closedPort(): Promise<number> {
    const { port } = await newsServer(() => "430 no\r\n");
    await new Promise<void>(done => { servers.pop()!.close(() => done()); });
    return port;
  }
  async function run(configs: Config[], source: ReturnType<typeof release>["source"], repairer = new MemoryPar2Repairer(new Map())) {
    const engine = new MemoryNntpEngine({ servers: configs, transports: configs.map(cfg => new TlsNntpTransport(cfg)), repairer, unpacker: new MemoryUnpacker(new Map()) });
    const job = await engine.add(source);
    for (let i = 0; i < 10 && ["queued", "downloading"].includes(engine.get(job.id)!.state); i++) await engine.advance(job.id);
    const { state, failureReason } = engine.get(job.id)!;
    await engine.close();
    return { state, failureReason };
  }

  it("repairs the video with PAR2 when only the fill server is unreachable", async () => {
    const r = repairable();
    const primary = await newsServer(id => id === missing ? "430 no such article\r\n" : r.article(id));
    expect(await run([config(primary.port), config(await closedPort(), "fill", 1)], r.source, r.repairer)).toEqual({ state: "completed", failureReason: undefined });
    expect(readFileSync(r.video)).toEqual(r.bytes);
  });

  it("names the unreachable main server and does not report the article as missing", async () => {
    const r = repairable();
    const fill = await newsServer(id => id === missing ? "430 no such article\r\n" : r.article(id));
    const result = await run([config(await closedPort()), config(fill.port, "fill", 1)], r.source, r.repairer);
    expect(result).toEqual({ state: "failed", failureReason: expect.stringMatching(/^NNTP server primary failed: /) });
  });

  it("names the unreachable fill server when no recovery data exists", async () => {
    const r = release(2);
    const primary = await newsServer(id => id === missing ? "430 no such article\r\n" : r.article(id));
    const result = await run([config(primary.port), config(await closedPort(), "fill", 1)], r.source);
    expect(result).toEqual({ state: "failed", failureReason: expect.stringMatching(/^NNTP server fill failed: /) });
  });
});

describe("a failed main server during a longer download", () => {
  /** A server that fails each request, the attempts it got, and a job with a clock that the test moves. */
  async function start(code: string, message: string, count = 12, missing: string[] = []) {
    const r = release(count);
    let attempts = 0, down = true, time = 1_000_000;
    const main = config(1), fill = config(2, "second", 1);
    const body = (id: string) => ({ messageId: id, body: r.article(`<${id}>`).split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\.\r\n$/, "") });
    const primary = { article: async (id: string) => {
      attempts++;
      if (down) throw Object.assign(new Error(message), { code });
      return body(id);
    }, close: async () => undefined, connect: async () => undefined };
    const second = { ...primary, article: async (id: string) => {
      if (missing.includes(id)) throw Object.assign(new Error("missing"), { code: "ARTICLE_MISSING" });
      return body(id);
    } };
    const engine = (servers: Config[]) => new MemoryNntpEngine({ passMs: 0, servers, transports: [primary, second].slice(0, servers.length), now: () => time,
      repairer: new MemoryPar2Repairer(new Map()), unpacker: new MemoryUnpacker(new Map()) });
    return { r, main, fill, engine, attempts: () => attempts, up: () => { down = false; }, wait: (ms: number) => { time += ms; } };
  }

  it("asks a silent main server once in 60 seconds, and uses it again when it answers", async () => {
    const t = await start("NNTP_CONNECT_TIMEOUT", "NNTP TLS connection timed out");
    const engine = t.engine([t.main, t.fill]);
    const { id } = await engine.add(t.r.source);
    for (let i = 0; i < 4; i++) await engine.advance(id);
    expect(t.attempts()).toBe(1);
    t.wait(60_000);
    for (let i = 0; i < 2; i++) await engine.advance(id);
    expect(t.attempts()).toBe(2);
    t.up();
    t.wait(60_000);
    for (let i = 0; i < 6; i++) await engine.advance(id);
    expect(t.attempts()).toBe(8);
    expect(engine.get(id)!.state).toBe("completed");
    await engine.close();
  });

  it("sends a refused login only once for each job", async () => {
    const t = await start("NNTP_AUTH_FAILED", "NNTP authentication failed (481): credentials rejected");
    const engine = t.engine([t.main, t.fill]);
    const { id } = await engine.add(t.r.source);
    for (let i = 0; i < 12; i++) { t.wait(3_600_000); await engine.advance(id); }
    expect(engine.get(id)!.state).toBe("completed");
    expect(t.attempts()).toBe(1);
    await engine.close();
  });

  it("asks the skipped server again before it fails the job for an article that no other server has", async () => {
    const t = await start("NNTP_CONNECT_TIMEOUT", "NNTP TLS connection timed out", 4, ["a2@fixture.invalid"]);
    const engine = t.engine([t.main, t.fill]);
    const { id } = await engine.add(t.r.source);
    await engine.advance(id);
    t.up();
    for (let i = 0; i < 3; i++) await engine.advance(id);
    expect(engine.get(id)!.state).toBe("completed");
    await engine.close();
  });

  it("fails at the first error with only one server, as before", async () => {
    const t = await start("NNTP_CONNECT_TIMEOUT", "NNTP TLS connection timed out");
    const engine = t.engine([t.main]);
    const { id } = await engine.add(t.r.source);
    await engine.advance(id);
    expect(engine.get(id)).toMatchObject({ state: "failed", failureReason: "NNTP server primary failed: NNTP TLS connection timed out" });
    expect(t.attempts()).toBe(1);
    await engine.close();
  });
});
