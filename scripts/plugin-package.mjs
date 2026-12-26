#!/usr/bin/env node
// Run `pnpm typecheck` once to build the server module and workspace contracts.
import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, open, realpath, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { inspectPluginPackage, packPluginDirectory, signPluginPackage } from "../apps/server/dist/plugin-package.js";

const usage = `Usage:
  node scripts/plugin-package.mjs keygen --private /outside/repo/private.pem --public /outside/repo/public.pem
  node scripts/plugin-package.mjs pack --dir DIRECTORY --out PACKAGE.tpk
  node scripts/plugin-package.mjs sign --archive PACKAGE.tpk --key PRIVATE.pem --tier official|community --key-id ID --out SIGNED.tpk
  node scripts/plugin-package.mjs inspect --archive SIGNED.tpk
Offline trust override (inspect only): --trust-public-key PUBLIC.pem --trust-key-id ID --trust-tier official|community
Output files must not exist. Key files must be outside all Git checkouts.`;

function parse(args) {
  const [command, ...rest] = args;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (!flag.startsWith("--") || !value || value.startsWith("--") || Object.hasOwn(flags, flag.slice(2))) throw new Error(usage);
    flags[flag.slice(2)] = value;
  }
  const allowed = {
    keygen: ["private", "public"], pack: ["dir", "out"],
    sign: ["archive", "key", "tier", "key-id", "out"],
    inspect: ["archive", "trust-public-key", "trust-key-id", "trust-tier"],
  }[command];
  if (!allowed || Object.keys(flags).some(flag => !allowed.includes(flag))) throw new Error(usage);
  const required = command === "inspect" ? ["archive"] : allowed;
  if (required.some(flag => !flags[flag])) throw new Error(usage);
  return { command, flags };
}
function signedTier(value) {
  if (value !== "official" && value !== "community") throw new Error("tier must be official or community");
  return value;
}
async function outsideCheckout(path) {
  let dir = await realpath(dirname(resolve(path)));
  const target = join(dir, basename(resolve(path)));
  while (true) {
    try { await access(join(dir, ".git")); throw new Error("keygen: key files must be outside Git checkouts"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    const parent = dirname(dir);
    if (dir === parent) return target;
    dir = parent;
  }
}
async function writeNew(path, data, mode = 0o600) {
  const handle = await open(path, "wx", mode);
  try { await handle.writeFile(data); } finally { await handle.close(); }
}

try {
  const { command, flags } = parse(process.argv.slice(2));
  if (command === "keygen") {
    const privatePath = await outsideCheckout(flags.private);
    const publicPath = await outsideCheckout(flags.public);
    if (privatePath === publicPath) throw new Error("keygen: key paths must differ");
    // Reserve both names before generating any key. Existing files are never replaced.
    const privateFile = await open(privatePath, "wx", 0o600);
    let publicFile;
    let complete = false;
    try {
      publicFile = await open(publicPath, "wx", 0o644);
      const keys = generateKeyPairSync("ed25519", {
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      await privateFile.writeFile(keys.privateKey);
      await publicFile.writeFile(keys.publicKey);
      complete = true;
    } finally {
      await privateFile.close();
      await publicFile?.close();
      if (!complete) {
        await rm(privatePath, { force: true });
        if (publicFile) await rm(publicPath, { force: true });
      }
    }
    console.log(JSON.stringify({ privatePath, publicPath }));
  } else if (command === "pack") {
    await writeNew(flags.out, await packPluginDirectory(flags.dir));
    console.log(JSON.stringify({ archive: resolve(flags.out) }));
  } else if (command === "sign") {
    const key = createPrivateKey(await readFile(flags.key));
    await writeNew(flags.out, await signPluginPackage(createReadStream(flags.archive), key, signedTier(flags.tier), flags["key-id"]));
    console.log(JSON.stringify({ archive: resolve(flags.out) }));
  } else {
    const trustFlags = ["trust-public-key", "trust-key-id", "trust-tier"];
    const options = {};
    if (trustFlags.some(flag => flags[flag])) {
      if (!trustFlags.every(flag => flags[flag])) throw new Error("inspect: all three trust override flags are required");
      options.trustedKeys = { [flags["trust-key-id"]]: {
        publicKeyPem: await readFile(flags["trust-public-key"], "utf8"), tier: signedTier(flags["trust-tier"]),
      } };
    }
    console.log(JSON.stringify(await inspectPluginPackage(createReadStream(flags.archive), options), null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
