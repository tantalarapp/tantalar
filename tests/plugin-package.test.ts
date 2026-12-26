import { afterEach, describe, expect, it } from "vitest";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  canonicalSignatureStatement, DEFAULT_PLUGIN_PACKAGE_LIMITS, extractPluginPackage,
  inspectPluginPackage, PACKAGE_SIGNATURE_FILE, packPluginDirectory, signPluginPackage,
} from "../apps/server/src/plugin-package.js";
import { PLUGIN_SIGNING_KEYS } from "../apps/server/src/plugin-signing-keys.js";
import type { PluginManifest } from "@tantalar/contracts";

const tar = createRequire(new URL("../apps/server/package.json", import.meta.url))("tar-stream");
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const temps: string[] = [];
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-package-test-"));
  temps.push(dir);
  return dir;
}
afterEach(async () => { await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const manifest: PluginManifest = {
  id: "org.example.plugin.demo", version: "1.0.0", protocolVersion: 1,
  provides: ["org.example.capability.demo"], requires: ["dev.tantalar.capability.log"],
  subscriptions: [], entry: { command: "node dist/plugin.js" },
};
type Entry = { name: string; data?: Buffer | string; type?: string; mode?: number; mtime?: Date; linkname?: string };
const entriesFor = (m: unknown = manifest): Entry[] => [
  { name: "manifest.json", data: JSON.stringify(m) }, { name: "dist/plugin.js", data: "console.log('a');\n" },
];
async function archive(entries: Entry[]): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  const collected = (async () => { for await (const chunk of pack) chunks.push(chunk); })();
  for (const entry of entries) {
    const { data, ...header } = entry;
    const bytes = Buffer.from(data ?? "");
    await new Promise<void>((done, reject) => pack.entry({ ...header, type: entry.type ?? "file", size: bytes.length }, bytes,
      (error: Error | null) => error ? reject(error) : done()));
  }
  pack.finalize();
  await collected;
  return gzipSync(Buffer.concat(chunks));
}
function expectedDigest(entries: Entry[]): string {
  const pairs = entries.filter(entry => (entry.type ?? "file") === "file" && entry.name !== PACKAGE_SIGNATURE_FILE)
    .map(entry => [entry.name, createHash("sha256").update(entry.data ?? "").digest("hex")])
    .sort((a, b) => Buffer.compare(Buffer.from(a[0]!), Buffer.from(b[0]!)));
  return createHash("sha256").update(JSON.stringify(pairs)).digest("hex");
}
const official = generateKeyPairSync("ed25519");
const community = generateKeyPairSync("ed25519");
const publicPem = (key: typeof official) => key.publicKey.export({ type: "spki", format: "pem" }).toString();
const trustedKeys = {
  official: { tier: "official" as const, publicKeyPem: publicPem(official) },
  community: { tier: "community" as const, publicKeyPem: publicPem(community) },
};
const options = { trustedKeys };
function signatureEntry(entries: Entry[], overrides: Record<string, unknown> = {}, key = community): Entry {
  const m = JSON.parse(String(entries.find(entry => entry.name === "manifest.json")!.data));
  const statement = { formatVersion: 1, pluginId: m.id, pluginVersion: m.version, tier: "community",
    digest: expectedDigest(entries), keyId: "community", ...overrides };
  const signature = sign(null, Buffer.from(JSON.stringify(statement)), key.privateKey).toString("base64");
  return { name: PACKAGE_SIGNATURE_FILE, data: JSON.stringify({ ...statement, signature }) };
}

it("reports the exact digest, capabilities and archive facts", async () => {
  const entries = [...entriesFor(), { name: "native/addon.node", data: "native", mode: 0o755 }];
  const result = await inspectPluginPackage(await archive(entries));
  expect(result).toEqual({ manifest, tier: "unlisted", digest: expectedDigest(entries), fileCount: 3,
    unpackedSize: entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.data ?? ""), 0),
    entryCommand: manifest.entry, provides: manifest.provides, requires: manifest.requires,
    facts: { nativeAddonPaths: ["native/addon.node"], executablePaths: ["native/addon.node"] } });
});
it("keeps the digest stable across order, directory records and tar metadata", async () => {
  const entries = entriesFor();
  const first = await inspectPluginPackage(await archive(entries));
  const changed = entries.slice().reverse().map(entry => ({ ...entry, mode: 0o777, mtime: new Date(12_000) }));
  const second = await inspectPluginPackage(await archive([{ name: "dist/", type: "directory" }, ...changed]));
  expect(first.digest).toBe(second.digest);
});

describe("archive safety", () => {
  it.each([
    ["../escape", /traversal/], ["dir/../escape", /traversal/],
    ["/tmp/escape", /absolute/], ["C:/escape", /absolute/],
    ["dir\\escape", /non-canonical/], ["./alias", /non-canonical/],
    ["dir//alias", /non-canonical/], ["CON.txt", /non-canonical/],
    ["alias.", /non-canonical/], ["alias ", /non-canonical/],
  ])("rejects unsafe path %s", async (name, error) => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name: String(name), data: "x" }]))).rejects.toThrow(error);
  });
  it.each(["symlink", "link", "character-device", "block-device", "fifo", "contiguous-file"])("rejects %s entries", async type => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name: "bad", type, linkname: "manifest.json" }]))).rejects.toThrow(/forbidden entry type/);
  });
  it.each(["manifest.json", "MANIFEST.JSON"])("rejects duplicate %s", async name => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name, data: "x" }]))).rejects.toThrow(/duplicate path/);
  });
  it.each([
    [{ name: "Dir/a", data: "a" }, { name: "dir/b", data: "b" }],
    [{ name: "parent", data: "a" }, { name: "parent/b", data: "b" }],
    [{ name: "parent/b", data: "b" }, { name: "parent", data: "a" }],
  ])("rejects conflicting parent paths", async (a, b) => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), a, b]))).rejects.toThrow(/conflicting path/);
  });
  it("rejects duplicate normalized directory names", async () => {
    await expect(inspectPluginPackage(await archive([...entriesFor(),
      { name: "dir/", type: "directory" }, { name: "DIR", type: "directory" }]))).rejects.toThrow(/duplicate path/);
  });
  it.each([
    ["maxCompressedBytes", 1, /compressed size/], ["maxUnpackedBytes", 1, /unpacked size/],
    ["maxFileBytes", 1, /file size/], ["maxEntries", 1, /entry count/],
    ["maxPathBytes", 5, /path length/], ["maxTarBytes", 1, /tar size/],
  ])("enforces %s", async (name, value, error) => {
    await expect(inspectPluginPackage(await archive(entriesFor()), { limits: { [name]: value } })).rejects.toThrow(error);
  });
  it("counts explicit directories toward the entry limit", async () => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name: "empty", type: "directory" }]),
      { limits: { maxEntries: 2 } })).rejects.toThrow(/entry count/);
  });
  it("rejects invalid limits", async () => {
    await expect(inspectPluginPackage(await archive(entriesFor()), { limits: { maxEntries: NaN } })).rejects.toThrow(/invalid limit/);
  });
  it("bounds decompression even when the archive contains only padding", async () => {
    await expect(inspectPluginPackage(gzipSync(Buffer.alloc(8192)), { limits: { maxTarBytes: 1024 } })).rejects.toThrow(/tar size/);
  });
  it("rejects malformed and truncated gzip input", async () => {
    await expect(inspectPluginPackage(Buffer.from("not gzip"))).rejects.toThrow(/archive rejected/);
    const good = await archive(entriesFor());
    await expect(inspectPluginPackage(good.subarray(0, good.length - 1))).rejects.toThrow(/archive rejected/);
  });
  it("propagates an input stream error", async () => {
    const stream = new Readable({ read() { this.destroy(new Error("upload failed")); } });
    await expect(inspectPluginPackage(stream)).rejects.toThrow(/upload failed/);
  });
  it("checks PAX-resolved paths and metadata byte limits", async () => {
    const long = "a/".repeat(140) + "file";
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name: long, data: "x" }]))).rejects.toThrow(/path length/);
  });
});

describe("manifest and entry validation", () => {
  it("requires the root manifest", async () => {
    await expect(inspectPluginPackage(await archive([{ name: "nested/manifest.json", data: JSON.stringify(manifest) }]))).rejects.toThrow(/root manifest.json missing/);
  });
  it.each(["{", "null", "[]", JSON.stringify({ ...manifest, version: "invalid" }),
    JSON.stringify({ ...manifest, protocolVersion: 2 })])("rejects invalid manifest %s", async data => {
    await expect(inspectPluginPackage(await archive([{ name: "manifest.json", data }]))).rejects.toThrow(/invalid manifest/);
  });
  it.each([
    { command: "node ../outside.js" }, { command: "node /tmp/outside.js" },
    { command: "/tmp/outside" }, { command: "node", args: ["/tmp/outside.js"] },
    { command: "node", args: ["../outside.js"] }, { command: "node C:/outside.js" },
  ])("rejects an entry outside the package: %j", async entry => {
    await expect(inspectPluginPackage(await archive(entriesFor({ ...manifest, entry })))).rejects.toThrow(/traversal|escapes/);
  });
  it("requires the entry script", async () => {
    await expect(inspectPluginPackage(await archive(entriesFor().slice(0, 1)))).rejects.toThrow(/entry script missing/);
  });
  it("accepts a local script supplied in args", async () => {
    const result = await inspectPluginPackage(await archive(entriesFor({ ...manifest, entry: { command: "node", args: ["dist/plugin.js"] } })));
    expect(result.tier).toBe("unlisted");
  });
});

describe("signatures and author tiers", () => {
  it("accepts a valid Community signature and keeps the content digest", async () => {
    const unsigned = await archive(entriesFor());
    const signed = await signPluginPackage(unsigned, community.privateKey, "community", "community");
    const result = await inspectPluginPackage(signed, options);
    expect(result.tier).toBe("community");
    expect(result.digest).toBe((await inspectPluginPackage(unsigned)).digest);
    expect(result.fileCount).toBe(3);
  });
  it("accepts an Official signature for a reserved id", async () => {
    const m = { ...manifest, id: "dev.tantalar.plugin.demo" };
    const signed = await signPluginPackage(await archive(entriesFor(m)), official.privateKey, "official", "official");
    expect((await inspectPluginPackage(signed, options)).tier).toBe("official");
  });
  it.each(["dev.tantalar.plugin.demo", "dev.tantalar.core.demo", "dev.tantalar.demo"])("requires an Official signature for unsigned reserved id %s", async id => {
    await expect(inspectPluginPackage(await archive(entriesFor({ ...manifest, id })))).rejects.toThrow(/reserved/);
  });
  it.each(["dev.tantalar.plugin.demo", "dev.tantalar.core.demo", "dev.tantalar.demo"])("rejects a Community signature for reserved id %s", async id => {
    const entries = entriesFor({ ...manifest, id });
    await expect(inspectPluginPackage(await archive([...entries, signatureEntry(entries)]), options)).rejects.toThrow(/reserved/);
  });
  it.each([
    [{ pluginId: "org.other.plugin.demo" }, /plugin id mismatch/],
    [{ pluginVersion: "2.0.0" }, /plugin version mismatch/],
    [{ digest: "0".repeat(64) }, /digest mismatch/],
    [{ keyId: "missing" }, /unknown.*signing key/],
    [{ keyId: "toString" }, /unknown.*signing key/],
    [{ tier: "unlisted" }, /signature format/],
    [{ formatVersion: 2 }, /signature format/],
  ])("rejects a mismatched signature statement %j", async (override, error) => {
    const entries = entriesFor();
    await expect(inspectPluginPackage(await archive([...entries, signatureEntry(entries, override)]), options)).rejects.toThrow(error);
  });
  it.each([
    [official, "community", "official"], [community, "official", "community"],
  ] as const)("restricts each key to its own tier", async (key, tier, keyId) => {
    const entries = entriesFor();
    await expect(inspectPluginPackage(await archive([...entries, signatureEntry(entries, { tier, keyId }, key)]), options)).rejects.toThrow(/may not sign this tier/);
  });
  it("rejects a signature created with the wrong private key", async () => {
    const entries = entriesFor();
    await expect(inspectPluginPackage(await archive([...entries, signatureEntry(entries, {}, official)]), options)).rejects.toThrow(/invalid Ed25519 signature/);
  });
  it("rejects one changed content byte after signing", async () => {
    const entries = entriesFor();
    const signature = signatureEntry(entries);
    entries[1] = { ...entries[1]!, data: "console.log('b');\n" };
    await expect(inspectPluginPackage(await archive([...entries, signature]), options)).rejects.toThrow(/digest mismatch/);
  });
  it.each(["{", "null", "[]", "{}"])("never downgrades malformed signature JSON %s", async data => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), { name: PACKAGE_SIGNATURE_FILE, data }]), options)).rejects.toThrow(/signature/);
  });
  it("rejects a corrupt signature value and unexpected fields", async () => {
    const entries = entriesFor();
    const data = JSON.parse(String(signatureEntry(entries).data));
    for (const changed of [{ ...data, signature: "bad" }, { ...data, extra: true }]) {
      await expect(inspectPluginPackage(await archive([...entries, { name: PACKAGE_SIGNATURE_FILE, data: JSON.stringify(changed) }]), options)).rejects.toThrow(/signature format/);
    }
  });
  it.each([
    { name: "TANTALAR-SIGNATURE.JSON", data: "{}" },
    { name: PACKAGE_SIGNATURE_FILE, type: "directory" },
  ])("rejects signature path aliases and signature directories", async entry => {
    await expect(inspectPluginPackage(await archive([...entriesFor(), entry]), options)).rejects.toThrow(/signature must be/);
  });
  it("ships one distinct Ed25519 public key for each production tier", async () => {
    const official = PLUGIN_SIGNING_KEYS["tantalar-official-v1"];
    const community = PLUGIN_SIGNING_KEYS["tantalar-community-v1"];
    expect([official?.tier, community?.tier]).toEqual(["official", "community"]);
    for (const key of [official, community]) {
      const parsed = createPublicKey(key!.publicKeyPem!);
      expect([parsed.type, parsed.asymmetricKeyType]).toEqual(["public", "ed25519"]);
    }
    expect(official!.publicKeyPem).not.toBe(community!.publicKeyPem);
    // A test key cannot pass as a production key.
    const entries = entriesFor();
    const signature = signatureEntry(entries, { keyId: "tantalar-community-v1" });
    await expect(inspectPluginPackage(await archive([...entries, signature]))).rejects.toThrow(/invalid Ed25519 signature/);
  });
  it("uses the documented canonical statement", () => {
    const statement = { formatVersion: 1 as const, pluginId: manifest.id, pluginVersion: manifest.version,
      tier: "community" as const, digest: "a".repeat(64), keyId: "community" };
    expect(canonicalSignatureStatement(statement).toString()).toBe(JSON.stringify(statement));
  });
  it("counts the added signature against limits", async () => {
    await expect(signPluginPackage(await archive(entriesFor()), community.privateKey, "community", "community",
      { limits: { maxEntries: 2 } })).rejects.toThrow(/entry count/);
  });
});

describe("safe staging and directory packing", () => {
  it("extracts into a new private directory and removes archive permissions", async () => {
    const parent = await temp();
    const result = await extractPluginPackage(await archive(entriesFor().map(entry => ({ ...entry, mode: 0o6777 }))), parent);
    expect(dirname(result.stagingDirectory)).toBe(parent);
    expect((await lstat(result.stagingDirectory)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(result.stagingDirectory, "dist/plugin.js"))).mode & 0o7777).toBe(0o600);
    expect(await readFile(join(result.stagingDirectory, "dist/plugin.js"), "utf8")).toBe(entriesFor()[1]!.data);
  });
  it("writes nothing for an invalid package or invalid signature", async () => {
    const parent = await temp();
    for (const entries of [[...entriesFor(), { name: "../escape", data: "x" }],
      [...entriesFor(), { name: PACKAGE_SIGNATURE_FILE, data: "{}" }]]) {
      await expect(extractPluginPackage(await archive(entries), parent)).rejects.toThrow();
      expect(await readdir(parent)).toEqual([]);
    }
  });
  it("uses a fresh directory even when a staging root contains a hostile symlink", async () => {
    const parent = await temp();
    const outside = await temp();
    await symlink(outside, join(parent, "dist"));
    const result = await extractPluginPackage(await archive(entriesFor()), parent);
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(result.stagingDirectory, "dist/plugin.js"), "utf8")).toBe(entriesFor()[1]!.data);
  });
  it("packs a complete directory and rejects symlinks", async () => {
    const parent = await temp();
    await mkdir(join(parent, "dist"));
    for (const entry of entriesFor()) await writeFile(join(parent, entry.name), entry.data!);
    await chmod(join(parent, "dist/plugin.js"), 0o755);
    const result = await inspectPluginPackage(await packPluginDirectory(parent));
    expect(result.facts.executablePaths).toEqual(["dist/plugin.js"]);
    await symlink("manifest.json", join(parent, "bad"));
    await expect(packPluginDirectory(parent)).rejects.toThrow(/links and special files/);
  });
  it("stops packing when compressed output exceeds the limit", async () => {
    const parent = await temp();
    await mkdir(join(parent, "dist"));
    for (const entry of entriesFor()) await writeFile(join(parent, entry.name), entry.data!);
    await writeFile(join(parent, "large.bin"), randomBytes(128 * 1024));
    await expect(packPluginDirectory(parent, { limits: { maxCompressedBytes: 1024 } })).rejects.toThrow(/compressed size/);
  });
});

it("completes CLI keygen → pack → sign → inspect with temporary test keys", async () => {
  const parent = await temp();
  const directory = join(parent, "plugin");
  await mkdir(join(directory, "dist"), { recursive: true });
  for (const entry of entriesFor()) await writeFile(join(directory, entry.name), entry.data!);
  const privatePath = join(parent, "private.pem");
  const publicPath = join(parent, "public.pem");
  const unsigned = join(parent, "unsigned.tpk");
  const signed = join(parent, "signed.tpk");
  const cli = (...args: string[]) => exec(process.execPath, ["scripts/plugin-package.mjs", ...args], { cwd: repo });
  await cli("keygen", "--private", privatePath, "--public", publicPath);
  expect((await lstat(privatePath)).mode & 0o777).toBe(0o600);
  await cli("pack", "--dir", directory, "--out", unsigned);
  await cli("sign", "--archive", unsigned, "--key", privatePath, "--tier", "community", "--key-id", "test", "--out", signed);
  const { stdout } = await cli("inspect", "--archive", signed, "--trust-public-key", publicPath,
    "--trust-key-id", "test", "--trust-tier", "community");
  const result = JSON.parse(stdout);
  expect(result.tier).toBe("community");
  expect(result.manifest).toEqual(manifest);
  expect(result.digest).toBe(expectedDigest(entriesFor()));
  await expect(cli("inspect", "--archive", signed)).rejects.toThrow(/unknown or unconfigured/);
  await expect(cli("keygen", "--private", privatePath, "--public", publicPath)).rejects.toThrow(/EEXIST/);
  const checkout = join(parent, "checkout");
  await mkdir(join(checkout, ".git"), { recursive: true });
  await expect(cli("keygen", "--private", join(checkout, "private.pem"), "--public", publicPath)).rejects.toThrow(/outside Git checkouts/);
  expect(DEFAULT_PLUGIN_PACKAGE_LIMITS.maxEntries).toBe(4096);
});
