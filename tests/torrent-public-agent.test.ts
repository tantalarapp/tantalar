/** Explicit and default port handling and non-throwing errors in PublicAgent. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import http, { type Server } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";

interface CapturedConnection {
  readonly transport: "tcp" | "tls";
  readonly host?: string;
  readonly port?: string | number;
  readonly servername?: string;
}

const calls: CapturedConnection[] = [];

vi.mock("node:net", async (original) => {
  const net = await original<typeof import("node:net")>();
  const connect = vi.fn((options: Record<string, unknown>) => {
    calls.push({
      transport: "tcp",
      host: options.host as string | undefined,
      port: options.port as string | number | undefined,
    });
    return net.connect(options as Parameters<typeof net.connect>[0]);
  });
  return { ...net, default: { ...net, connect }, connect };
});

vi.mock("node:tls", async (original) => {
  const tls = await original<typeof import("node:tls")>();
  const connect = vi.fn((options: Record<string, unknown>) => {
    calls.push({
      transport: "tls",
      host: options.host as string | undefined,
      port: options.port as string | number | undefined,
      servername: options.servername as string | undefined,
    });
    return tls.connect(options as Parameters<typeof tls.connect>[0]);
  });
  return { ...tls, default: { ...tls, connect }, connect };
});

import { PublicAgent } from "@tantalar/plugin-sdk/public-agent";
import {
  parseSafeTrackerHttpUrl,
  parseSafeUdpTrackerUrl,
  safeTrackerGetConcat,
} from "../plugins/torrent-native/src/tracker-transport.js";

function stopLookup(): http.AgentOptions["lookup"] {
  return ((_hostname: string, options: { all?: boolean }, done: (err: Error | null, ...rest: unknown[]) => void) => {
    // Stop after PublicAgent passes options to net.connect / tls.connect.
    const error = new Error("lookup stopped by test");
    if (options?.all) done(error, []);
    else done(error, "", 0);
  }) as unknown as http.AgentOptions["lookup"];
}

function send(
  run: (agent: PublicAgent) => http.ClientRequest,
): Promise<{ error: Error; hostHeader: string | number | string[] | undefined }> {
  return new Promise((resolve) => {
    const agent = new PublicAgent(stopLookup());
    const req = run(agent);
    const hostHeader = req.getHeader("host");
    req.on("error", (error) => {
      agent.destroy();
      resolve({ error, hostHeader });
    });
    req.end();
  });
}

describe("PublicAgent port resolution and error safety", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("preserves explicit port 80 on https:// addresses instead of rewriting to 443", async () => {
    const result = await send((agent) => https.request("https://tracker.example:80/announce", { agent }));
    expect(result.error.message).toBe("lookup stopped by test");
    expect(result.hostHeader).toBe("tracker.example:80");
    expect(calls).toEqual([
      { transport: "tls", host: "tracker.example", port: 80, servername: "tracker.example" },
    ]);
  });

  it("preserves explicit port 80 when passed as raw options (like redirect libraries)", async () => {
    const result = await send((agent) =>
      https.request({ hostname: "tracker.example", port: "80", protocol: "https:", path: "/announce", agent }),
    );
    expect(result.error.message).toBe("lookup stopped by test");
    expect(result.hostHeader).toBe("tracker.example:80");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.transport).toBe("tls");
    expect(Number(calls[0]!.port)).toBe(80);
  });

  it("defaults https:// without an explicit port to 443 and omits the default port in Host", async () => {
    const result = await send((agent) =>
      https.request({ hostname: "tracker.example", port: null, protocol: "https:", path: "/announce", agent }),
    );
    expect(result.error.message).toBe("lookup stopped by test");
    expect(result.hostHeader).toBe("tracker.example");
    expect(calls).toEqual([
      { transport: "tls", host: "tracker.example", port: 443, servername: "tracker.example" },
    ]);
  });

  it("preserves explicit port 443 on http:// and defaults http:// to 80", async () => {
    const httpDefault = await send((agent) => http.request("http://tracker.example/announce", { agent }));
    expect(httpDefault.hostHeader).toBe("tracker.example");
    expect(calls[0]).toEqual({ transport: "tcp", host: "tracker.example", port: 80, servername: undefined });

    calls.length = 0;
    const http443 = await send((agent) => http.request("http://tracker.example:443/announce", { agent }));
    expect(http443.hostHeader).toBe("tracker.example:443");
    expect(calls[0]).toEqual({ transport: "tcp", host: "tracker.example", port: 443, servername: undefined });
  });

  it("separates http and https socket pool names for the same host and port", () => {
    const agent = new PublicAgent(stopLookup());
    const httpName = agent.getName({ host: "tracker.example", port: 80, protocol: "http:" } as http.AgentOptions & { protocol: string });
    const httpsName = agent.getName({ host: "tracker.example", port: 80, protocol: "https:" } as http.AgentOptions & { protocol: string });
    expect(httpName).not.toBe(httpsName);
    agent.destroy();
  });

  it("reports invalid ports via the request error event instead of throwing", async () => {
    const badHigh = await send((agent) =>
      http.request({ hostname: "tracker.example", port: "99999", protocol: "http:", path: "/announce", agent }),
    );
    expect(badHigh.error.message).toMatch(/port/i);
    expect(calls).toHaveLength(0);

    const badZero = await send((agent) =>
      https.request({ hostname: "tracker.example", port: "0", protocol: "https:", path: "/announce", agent }),
    );
    expect(badZero.error.message).toMatch(/port/i);
    expect(calls).toHaveLength(0);
  });

  it("rejects private IP literals without calling connect", async () => {
    const agent = new PublicAgent(stopLookup());
    let received: Error | null = null;
    const socket = agent.createConnection(
      { host: "127.0.0.1", port: 8080, protocol: "http:" },
      (error: Error | null, _stream: Duplex) => {
        received = error;
      },
    );
    expect(socket).toBeUndefined();
    expect(received).toBeInstanceOf(Error);
    expect((received as Error | null)?.message).toMatch(/public internet/);
    expect(calls).toHaveLength(0);
    agent.destroy();
  });
});

describe("hardened tracker HTTP and UDP request helpers", () => {
  it("validates HTTP/HTTPS redirect URLs and rejects unsafe schemes, ports, and authorities", () => {
    const base = new URL("http://tracker.example:8080/announce");
    expect(parseSafeTrackerHttpUrl("/moved?x=1", base).href).toBe("http://tracker.example:8080/moved?x=1");
    expect(parseSafeTrackerHttpUrl("https://tracker.example:80/tls", base).port).toBe("80");

    for (const bad of [
      "ftp://tracker.example/announce",
      "file:///etc/hosts",
      "javascript:alert(1)",
      "http://tracker.example:0/announce",
      "http://tracker.example:99999/announce",
      "http://tracker.example:abc/announce",
      "http:///announce",
      "https:///announce",
      "http://user:pass@tracker.example/announce",
    ]) {
      expect(() => parseSafeTrackerHttpUrl(bad, base)).toThrow();
    }

    expect(parseSafeUdpTrackerUrl("udp://tracker.example:6969/announce").port).toBe("6969");
    expect(() => parseSafeUdpTrackerUrl("udp://tracker.example:0/announce")).toThrow();
    expect(() => parseSafeUdpTrackerUrl("udp://tracker.example:70000/announce")).toThrow();
  });

  it("handles gzipped responses, rejects corrupt gzip and oversized bodies, and aborts redirected hops", async () => {
    let hungClosed = false;
    let receivedAuthOnRedirect: string | undefined = "sentinel";
    const second: Server = http.createServer((req, res) => {
      receivedAuthOnRedirect = req.headers.authorization;
      res.end("redirected-ok");
    });
    const first: Server = http.createServer((req, res) => {
      if (req.url === "/gzip") {
        res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.from("d8:intervali60ee")));
        return;
      }
      if (req.url === "/bad-gzip") {
        res.writeHead(200, { "content-encoding": "gzip" }).end("not-gzip");
        return;
      }
      if (req.url === "/too-big") {
        res.writeHead(200, { "content-length": String(10 * 1024 * 1024) }).end();
        return;
      }
      if (req.url === "/to-second") {
        const secondPort = (second.address() as AddressInfo).port;
        res.writeHead(302, { location: `http://127.0.0.1:${secondPort}/target` }).end();
        return;
      }
      if (req.url === "/redirect-hang") {
        res.writeHead(302, { location: "/hang" }).end();
        return;
      }
      if (req.url === "/hang") {
        res.on("close", () => { hungClosed = true; });
        res.writeHead(200);
        res.flushHeaders();
        return;
      }
      res.end("ok");
    });

    await new Promise<void>((done) => first.listen(0, "127.0.0.1", done));
    await new Promise<void>((done) => second.listen(0, "127.0.0.1", done));
    const basePort = (first.address() as AddressInfo).port;
    const fetchOne = (url: string, headers?: Record<string, string>) =>
      new Promise<{ error: Error | null; data?: Buffer }>((resolve) => {
        safeTrackerGetConcat({ url, headers, timeout: 3_000 }, (error, _res, data) => {
          resolve({ error, data: data as Buffer | undefined });
        });
      });

    try {
      const okGzip = await fetchOne(`http://127.0.0.1:${basePort}/gzip`);
      expect(okGzip.error).toBeNull();
      expect(okGzip.data?.toString("utf8")).toBe("d8:intervali60ee");

      const badGzip = await fetchOne(`http://127.0.0.1:${basePort}/bad-gzip`);
      expect(badGzip.error).toBeInstanceOf(Error);

      const tooBig = await fetchOne(`http://127.0.0.1:${basePort}/too-big`);
      expect(tooBig.error?.message).toMatch(/size limit/i);

      const crossOrigin = await fetchOne(`http://127.0.0.1:${basePort}/to-second`, {
        authorization: "Bearer secret",
      });
      expect(crossOrigin.error).toBeNull();
      expect(crossOrigin.data?.toString("utf8")).toBe("redirected-ok");
      expect(receivedAuthOnRedirect).toBeUndefined();

      const handle = safeTrackerGetConcat(`http://127.0.0.1:${basePort}/redirect-hang`, () => undefined);
      await new Promise((done) => setTimeout(done, 100));
      handle.abort();
      await vi.waitFor(() => expect(hungClosed).toBe(true), 2_000);
    } finally {
      await Promise.all([first, second].map((srv) => new Promise((done) => srv.close(done))));
    }
  });
});
