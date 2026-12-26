/** The signed release file: only a release from Tantalar can start an update. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { compareVersions, downloadReleaseFile, fetchRelease, readRelease, RELEASE_KEYS, releaseAddress, type Release } from "../apps/server/src/update-feed.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keys = { test: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const bytes = Buffer.from("the new version".repeat(10_000));
const release: Release = {
  format: 1, version: "1.1.0", label: "1.1", publishedAt: "2027-01-02T03:04:05Z",
  notes: [{ version: "1.1.0", label: "1.1", changes: ["Faster scans"] }],
  files: { "tantalar.tar.gz": { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } },
};
const signed = (value: unknown, keyId = "test") => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return JSON.stringify({ keyId, signature: sign(null, Buffer.from(text), privateKey).toString("base64"), release: text });
};
afterAll(cleanupTempDirectories);

describe("order of versions", () => {
  it("follows the example of semver.org", () => {
    const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.2.0", "1.10.0", "2.0.0"];
    for (let i = 0; i < order.length; i++) for (let j = 0; j < order.length; j++) expect(Math.sign(compareVersions(order[i]!, order[j]!)), `${order[i]} and ${order[j]}`).toBe(Math.sign(i - j));
  });
  it("puts a nightly build after its release and before the next one", () => {
    const nightly = "0.0.1-alpha.1.nightly.20261225.gabcdef0.1.1";
    expect(compareVersions(nightly, "0.0.1-alpha.1")).toBeGreaterThan(0);
    expect(compareVersions(nightly, "0.0.1-alpha.2")).toBeLessThan(0);
  });
  it("ignores build data and refuses other text", () => {
    expect(compareVersions("1.0.0+a", "1.0.0+b")).toBe(0);
    for (const text of ["1.0", "1.0.0-alpha.01", "1.0.0-"]) expect(() => compareVersions(text, "1.0.0"), text).toThrow("is not a version");
  });
});

describe("signature", () => {
  it("accepts only a valid image digest inside the signature", () => {
    const imageDigest = "sha256:" + "a".repeat(64);
    const feed = signed({ ...release, imageDigest });
    expect(readRelease(feed, keys).imageDigest).toBe(imageDigest);
    expect(() => readRelease(feed.replace(imageDigest, "sha256:" + "b".repeat(64)), keys)).toThrow("does not come from Tantalar");
    expect(() => readRelease(signed({ ...release, imageDigest: "latest" }), keys)).toThrow("damaged");
  });

  it("reads a release that a trusted key signed", () => expect(readRelease(signed(release), keys)).toEqual(release));
  it("holds two different real keys, and neither is a test key", () => {
    expect(new Set(Object.values(RELEASE_KEYS)).size).toBe(2);
    expect(() => readRelease(signed(release))).toThrow("does not come from Tantalar");
  });
  it.each([
    ["a changed release", () => { const file = JSON.parse(signed(release)); file.release = file.release.replace("1.1.0", "1.1.1"); return JSON.stringify(file); }],
    ["an unknown key", () => signed(release, "other")],
    ["a key name of the language", () => signed(release, "constructor")],
    ["no signature", () => JSON.stringify({ ...JSON.parse(signed(release)), signature: "" })],
  ])("refuses %s", (_name, file) => expect(() => readRelease(file(), keys)).toThrow("does not come from Tantalar"));
  it.each([
    ["text", "<html>"], ["a list", "[]"],
    ["signed text that is not JSON", signed("not JSON")],
    ["a future format", signed({ ...release, format: 2 })],
    ["a file name with a folder", signed({ ...release, files: { "../a": release.files["tantalar.tar.gz"] } })],
    ["a file without a size", signed({ ...release, files: { a: { sha256: "0".repeat(64) } } })],
    ["notes that are not text", signed({ ...release, notes: [{ version: "1.1.0", label: "1.1", changes: [{}] }] })],
  ])("refuses %s", (_name, file) => expect(() => readRelease(file, keys)).toThrow("damaged"));
});

describe("download", () => {
  let server: Server, env: NodeJS.ProcessEnv, target: string;
  let answer: { status?: number; body: Buffer | string };
  beforeEach(async () => {
    server = createServer((_request, response) => response.writeHead(answer.status ?? 200).end(answer.body)).listen(0, "127.0.0.1");
    await once(server, "listening");
    env = { TANTALAR_DOWNLOAD_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
    target = join(mkdtempSync(join(process.env["TMPDIR"] ?? "/tmp", "tantalar-update-feed-")), "download");
  });
  afterEach(() => void server.close());

  it("uses the address of one version for its files", () => {
    expect(releaseAddress("update.json", undefined, {})).toBe("https://github.com/tantalarapp/tantalar/releases/latest/download/update.json");
    expect(releaseAddress("a.tar.gz", "1.1.0", {})).toBe("https://github.com/tantalarapp/tantalar/releases/download/v1.1.0/a.tar.gz");
  });
  it("reads the release file", async () => {
    answer = { body: signed(release) };
    expect(await fetchRelease({ keys, env })).toEqual(release);
  });
  it("explains a missing release, an error and no connection", async () => {
    answer = { status: 404, body: "" };
    await expect(fetchRelease({ keys, env })).rejects.toThrow("no release to read yet");
    answer = { status: 503, body: "" };
    await expect(fetchRelease({ keys, env })).rejects.toThrow("503");
    await expect(fetchRelease({ keys, env: { TANTALAR_DOWNLOAD_URL: "http://127.0.0.1:9" } })).rejects.toThrow("Check the internet connection");
  });
  it("stops at a release file that is too large", async () => {
    answer = { body: "x".repeat(600 * 1024) };
    await expect(fetchRelease({ keys, env })).rejects.toThrow("damaged");
  });
  it("saves the signed file and reports the progress", async () => {
    answer = { body: bytes };
    const steps: number[] = [];
    await downloadReleaseFile(release, "tantalar.tar.gz", target, (percent) => steps.push(percent), env);
    expect(readFileSync(target)).toEqual(bytes);
    expect(steps.at(-1)).toBe(100);
  });
  it.each([
    ["other bytes of the same size", Buffer.alloc(bytes.length)], ["a short file", bytes.subarray(1)], ["a long file", Buffer.concat([bytes, bytes])],
  ])("deletes %s", async (_name, body) => {
    answer = { body };
    await expect(downloadReleaseFile(release, "tantalar.tar.gz", target, undefined, env)).rejects.toThrow("Nothing was changed");
    expect(existsSync(target)).toBe(false);
  });
  it("never replaces a file that is already there", async () => {
    answer = { body: bytes };
    writeFileSync(target, "mine");
    await expect(downloadReleaseFile(release, "tantalar.tar.gz", target, undefined, env)).rejects.toThrow("EEXIST");
    expect(readFileSync(target, "utf8")).toBe("mine");
    answer = { status: 500 };
    await expect(downloadReleaseFile(release, "tantalar.tar.gz", target, undefined, env)).rejects.toThrow("EEXIST");
    expect(readFileSync(target, "utf8")).toBe("mine");
  });
  it("leaves nothing behind when the server does not answer, so the next try can start", async () => {
    for (let i = 0; i < 50; i++) await expect(downloadReleaseFile(release, "tantalar.tar.gz", target, undefined, { TANTALAR_DOWNLOAD_URL: "http://127.0.0.1:1" })).rejects.toThrow("did not answer");
    expect(existsSync(target)).toBe(false);
  });
  it("refuses a file that the release does not name", async () => {
    await expect(downloadReleaseFile(release, "toString", target, undefined, env)).rejects.toThrow("no download for this computer");
    expect(existsSync(target)).toBe(false);
  });
});
