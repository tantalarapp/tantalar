#!/usr/bin/env node
// Make test packages that can update to each other. Only test-install.sh,
// test-install.ps1 and packages.yml use this file. It is never in a package.
//
//   node packaging/test-release.mjs patch <server folder> <key file> [version]
//   node packaging/test-release.mjs sign <release folder> <key file> <version>
//
// The app has no setting that adds a trusted key. So "patch" changes the finished
// copy of the program: it trusts the test key, and it answers on port 8798:
//   GET   {version, blocked, progress, lastResult}
//   POST  starts an update to the newest release
// The key file is made at the first use. Delete it after the test.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [command, folder, keyFile, version] = process.argv.slice(2);
if (!keyFile || !["patch", "sign"].includes(command)) {
  console.error("usage: node packaging/test-release.mjs <patch|sign> <folder> <key file> [version]");
  process.exit(2);
}
if (!existsSync(keyFile)) writeFileSync(keyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
const key = createPrivateKey(readFileSync(keyFile));

if (command === "patch") {
  const feed = join(folder, "apps/server/dist/update-feed.js");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  replace(feed, "RELEASE_KEYS = Object.freeze({", `RELEASE_KEYS = Object.freeze({ "test-only": "${publicKey}",`);
  const main = join(folder, "apps/server/dist/main.js");
  writeFileSync(main, `${readFileSync(main, "utf8")}
// TEST ONLY, see packaging/test-release.mjs
const { createServer } = await import("node:http");
const { fetchRelease } = await import("./update-feed.js");
const { TANTALAR_RELEASE } = await import("./version.js");
createServer(async (request, response) => {
  const { installer } = kernel.updates.options;
  try {
    // The same call as the button on the page.
    if (request.method === "POST") await kernel.updates.install((await fetchRelease()).version);
    response.end(JSON.stringify({ version: TANTALAR_RELEASE.version, blocked: await installer.blocked(), progress: installer.progress(), lastResult: installer.lastResult() }));
  } catch (error) { response.writeHead(409).end(error.message); }
}).listen(8798, "127.0.0.1");
`);
  if (version) replace(join(folder, "package.json"), /"version": "[^"]+"/, `"version": "${version}"`);
} else {
  const files = Object.fromEntries(readdirSync(folder).filter((name) => /^(tantalar-linux-|Tantalar-)/.test(name)).map((name) => {
    const bytes = readFileSync(join(folder, name));
    return [name, { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }];
  }));
  const release = JSON.stringify({ format: 1, version, label: version, publishedAt: new Date().toISOString(),
    notes: [{ version, label: version, changes: ["Test"] }], files });
  writeFileSync(join(folder, "update.json"), JSON.stringify({ keyId: "test-only", signature: sign(null, Buffer.from(release), key).toString("base64"), release }));
}

function replace(path, from, to) {
  const text = readFileSync(path, "utf8");
  const changed = text.replace(from, to);
  if (changed === text) throw new Error(`${path} does not contain ${from}`);
  writeFileSync(path, changed);
}
