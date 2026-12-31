/** Retry and failure handling for pinned media tool downloads and Windows install diagnostics. */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
// @ts-expect-error plain JavaScript, shipped as it is
import { ChecksumError, installTools } from "../packaging/tools.mjs";

const folder = () => mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "tantalar-tools-"));
const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length) {
    const server = servers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
afterAll(cleanupTempDirectories);

/** Builds a minimal uncompressed (STORE) ZIP archive containing one file. */
function makeStoredZip(name: string, payload: Buffer): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 8); // STORE
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(local, 30);

  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 10); // STORE
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42); // local header offset
  nameBytes.copy(central, 46);

  const centralOffset = local.length + payload.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);

  return Buffer.concat([local, payload, central, eocd]);
}

async function startMirror(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  vi.stubEnv("TANTALAR_TOOLS_MIRROR", `http://127.0.0.1:${port}/`);
  return server;
}

function makeFixtureTools(archive: Buffer) {
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const key = `${process.platform}-${process.arch}`;
  return {
    par2: {
      label: "PAR2",
      version: "1.5.0-test",
      files: ["par2"],
      downloads: {
        [key]: ["https://downloads.example.test/par2-fixture.zip", sha256],
      },
    },
  };
}

describe("packaging/tools.mjs download retries", () => {
  const binaryName = process.platform === "win32" ? "par2.exe" : "par2";
  const binaryPayload = Buffer.from("#!/bin/sh\necho par2-fixture\n", "utf8");
  const archive = makeStoredZip(binaryName, binaryPayload);

  it("retries within the same startup after a stalled response header timeout and installs the tool", async () => {
    let attempts = 0;
    await startMirror((_request, response) => {
      attempts += 1;
      if (attempts === 1) return; // Hold connection open with no headers or data until idle timeout fires.
      response.writeHead(200, { "content-length": String(archive.length) });
      response.end(archive);
    });

    const dir = folder();
    const events: Array<{ type: string; percent?: number; message?: string }> = [];
    await installTools(dir, ["par2"], (event: { type: string }) => events.push(event), {
      tools: makeFixtureTools(archive),
      idleTimeoutMs: 120,
      maxAttempts: 3,
      retryDelaysMs: [10, 20],
    });

    expect(attempts).toBe(2);
    expect(events.some((event) => event.type === "warning")).toBe(false);
    expect(readFileSync(join(dir, ".par2-version"), "utf8")).toBe("1.5.0-test");
    expect(readFileSync(join(dir, binaryName))).toEqual(binaryPayload);
    expect(readdirSync(dir).sort()).toEqual([".par2-version", binaryName]);
  });

  it("retries after a mid-body stall, removes partial bytes, and verifies the full SHA-256", async () => {
    let attempts = 0;
    await startMirror((_request, response) => {
      attempts += 1;
      response.writeHead(200, { "content-length": String(archive.length) });
      if (attempts === 1) {
        response.write(archive.subarray(0, Math.floor(archive.length / 2)));
        return; // Stall mid-body without ending the stream.
      }
      response.end(archive);
    });

    const dir = folder();
    const events: Array<{ type: string; percent?: number; message?: string }> = [];
    await installTools(dir, ["par2"], (event: { type: string }) => events.push(event), {
      tools: makeFixtureTools(archive),
      idleTimeoutMs: 120,
      maxAttempts: 3,
      retryDelaysMs: [10, 20],
    });

    expect(attempts).toBe(2);
    expect(events.some((event) => event.type === "warning")).toBe(false);
    expect(readFileSync(join(dir, binaryName))).toEqual(binaryPayload);
  });

  it("retries transient HTTP 503 and dropped sockets up to maxAttempts before succeeding", async () => {
    let attempts = 0;
    await startMirror((_request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.writeHead(503);
        response.end("service busy");
        return;
      }
      if (attempts === 2) {
        response.socket?.destroy();
        return;
      }
      response.writeHead(200, { "content-length": String(archive.length) });
      response.end(archive);
    });

    const dir = folder();
    await installTools(dir, ["par2"], () => undefined, {
      tools: makeFixtureTools(archive),
      idleTimeoutMs: 200,
      maxAttempts: 3,
      retryDelaysMs: [10, 10],
    });

    expect(attempts).toBe(3);
    expect(readFileSync(join(dir, ".par2-version"), "utf8")).toBe("1.5.0-test");
  });

  it("reports one warning and leaves the folder clean when all retry attempts stall", async () => {
    let attempts = 0;
    await startMirror(() => {
      attempts += 1;
    });

    const dir = folder();
    const events: Array<{ type: string; message?: string }> = [];
    await installTools(dir, ["par2"], (event: { type: string; message?: string }) => events.push(event), {
      tools: makeFixtureTools(archive),
      idleTimeoutMs: 80,
      maxAttempts: 3,
      retryDelaysMs: [10, 10],
    });

    expect(attempts).toBe(3);
    expect(events.map((event) => event.type)).toEqual(["download", "warning"]);
    expect(events[1]!.message).toContain("PAR2 could not be installed: no data for 80 ms");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not retry permanent HTTP 404 errors or SHA-256 checksum mismatches", async () => {
    let notFoundAttempts = 0;
    await startMirror((_request, response) => {
      notFoundAttempts += 1;
      response.writeHead(404);
      response.end("missing");
    });

    const dir404 = folder();
    const events: Array<{ type: string; message?: string }> = [];
    await installTools(dir404, ["par2"], (event: { type: string; message?: string }) => events.push(event), {
      tools: makeFixtureTools(archive),
      maxAttempts: 3,
      retryDelaysMs: [10, 10],
    });
    expect(notFoundAttempts).toBe(1);
    expect(events[1]!.message).toContain("HTTP 404");

    let badHashAttempts = 0;
    await startMirror((_request, response) => {
      badHashAttempts += 1;
      response.writeHead(200);
      response.end("wrong archive bytes");
    });

    const dirBad = folder();
    await expect(installTools(dirBad, ["par2"], () => undefined, {
      tools: makeFixtureTools(archive),
      maxAttempts: 3,
      retryDelaysMs: [10, 10],
    })).rejects.toThrow(ChecksumError);
    expect(badHashAttempts).toBe(1);
    expect(readdirSync(dirBad)).toEqual([]);
  });
});

describe("packaging/test-install.ps1 diagnostics", () => {
  it("prints tantalar.log and the tools folder before failing on a missing tool", () => {
    const script = readFileSync(new URL("../packaging/test-install.ps1", import.meta.url), "utf8");
    expect(script).toContain("function Show-Log");
    expect(script).toContain("logs\\tantalar.log");
    const toolCheckStart = script.indexOf("foreach ($tool in 'ffmpeg.exe', 'ffprobe.exe', '7z.exe', 'par2.exe')");
    expect(toolCheckStart).toBeGreaterThan(0);
    const toolCheckBlock = script.slice(toolCheckStart, toolCheckStart + 400);
    expect(toolCheckBlock).toContain("Show-Log");
    expect(toolCheckBlock).toContain("is missing");
    expect(toolCheckBlock.indexOf("Show-Log")).toBeLessThan(toolCheckBlock.indexOf("throw "));
  });
});
