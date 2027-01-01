#!/usr/bin/env node
// Makes the signed release file that Control → System → Updates reads.
// apps/server/src/update-feed.ts describes the format and the keys.
//
//   node scripts/update-feed.mjs <folder> --key-env RELEASE_SIGNING_KEY   write <folder>/update.json
//   node scripts/update-feed.mjs <folder> --verify                        check a finished update.json and its files
//   node scripts/update-feed.mjs --check [--key-env RELEASE_SIGNING_KEY]  check the notes and the key before a release
//
// The key comes only from the environment: a private Ed25519 key in PEM form,
// or its PKCS#8 bytes in base64. This script never prints it.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FEED_NAME, readRelease, RELEASE_KEYS } from "../apps/server/src/update-feed.ts";
import { checkSection, readSections } from "./release-notes.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../..");
/** This version and the 20 before it. */
const MAX_VERSIONS = 21;
/** Installed copies refuse a file above 512 KB, and an open page reads the notes often. */
const MAX_BYTES = 256 * 1024;

const plain = (text) => text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");

/** The sections of docs/release-notes.md, without "Unreleased". Each point becomes one line of plain text. */
export function parseNotes(markdown) {
  return readSections(markdown).map(({ changes, details, ...section }) => ({
    ...section,
    changes: changes.map(plain),
    ...(details.length ? { details: details.map(({ group, changes: points }) => ({ group, changes: points.map(plain) })) } : {}),
  }));
}

/** The notes of `version` first, then the older ones as the file has them. */
export function notesFor(markdown, version) {
  const sections = parseNotes(markdown);
  const start = sections.findIndex(section => section.version === version);
  if (start < 0) throw new Error(`docs/release-notes.md has no section for ${version}.`);
  if (!sections[start].changes.length) throw new Error(`docs/release-notes.md has no "Changes" for ${version}.`);
  return sections.slice(start, start + MAX_VERSIONS);
}

/** The private key, and the name of the trusted key that it belongs to. */
export function signingKey(text, keys = RELEASE_KEYS) {
  let key;
  try {
    key = createPrivateKey(text.includes("-----BEGIN") ? text : { key: Buffer.from(text, "base64"), format: "der", type: "pkcs8" });
  } catch { throw new Error("The signing key is missing or not readable."); } // The cause can contain a part of the key.
  const half = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
  const keyId = Object.keys(keys).find(id => keys[id] === half);
  if (!keyId) throw new Error("The signing key does not belong to a key in RELEASE_KEYS. No installed copy would accept this release.");
  return { key, keyId };
}

/**
 * The text of update.json. It is read back as an installed copy reads it, so a wrong key or a bad value stops here.
 * When it gets too large, the oldest versions lose their full changelog. Their short notes and the release page stay.
 */
export function makeFeed({ release, key, keyId, keys = RELEASE_KEYS }) {
  const envelope = (value) => {
    const text = JSON.stringify(value);
    return `${JSON.stringify({ keyId, signature: sign(null, Buffer.from(text), key).toString("base64"), release: text })}\n`;
  };
  let feed = envelope(release);
  for (let last = (release.notes?.length ?? 0) - 1; last > 0 && Buffer.byteLength(feed) > MAX_BYTES; last--) {
    feed = envelope({ ...release, notes: release.notes.map(({ details, ...notes }, index) => details && index < last ? { ...notes, details } : notes) });
  }
  if (Buffer.byteLength(feed) > MAX_BYTES) throw new Error(`${FEED_NAME} is larger than ${MAX_BYTES} bytes. Shorten the notes.`);
  readRelease(feed, keys);
  return feed;
}

/** The size and the SHA-256 of each download in the folder. */
export async function describeFiles(folder) {
  const files = {};
  for (const name of readdirSync(folder).filter(name => name !== FEED_NAME).sort()) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(join(folder, name))) hash.update(chunk);
    files[name] = { size: statSync(join(folder, name)).size, sha256: hash.digest("hex") };
  }
  return files;
}

/** Check a finished update.json: the signature, the version, and each file beside it. */
export async function verifyFeed(folder, version, keys = RELEASE_KEYS) {
  const release = readRelease(readFileSync(join(folder, FEED_NAME), "utf8"), keys);
  if (release.version !== version) throw new Error(`${FEED_NAME} is for ${release.version}, not ${version}.`);
  const files = await describeFiles(folder);
  for (const name of new Set([...Object.keys(files), ...Object.keys(release.files)])) {
    if (files[name]?.sha256 !== release.files[name]?.sha256) throw new Error(`${name} is not the file that ${FEED_NAME} names.`);
  }
  return release;
}

async function main(args) {
  const keyEnv = args.includes("--key-env") ? args[args.indexOf("--key-env") + 1] : undefined;
  const folder = args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--key-env");
  const { version, tantalarRelease: { label } } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (args.includes("--verify") && folder) {
    const release = await verifyFeed(folder, version);
    console.log(`${FEED_NAME} is correct: ${release.version}, ${Object.keys(release.files).length} files, ${release.notes.length} versions of notes`);
    return;
  }
  const check = args.includes("--check") && !folder;
  if (!check && !(folder && keyEnv)) throw new Error("Usage: update-feed.mjs <folder> --key-env <NAME> | <folder> --verify | --check [--key-env <NAME>]");
  const markdown = readFileSync(join(root, "docs/release-notes.md"), "utf8");
  const notes = notesFor(markdown, version);
  if (check) checkSection(readSections(markdown).find(section => section.version === version));
  if (keyEnv) {
    const release = { format: 1, version, label, publishedAt: new Date().toISOString(), notes, files: check ? {} : await describeFiles(folder) };
    if (!check && !Object.keys(release.files).length) throw new Error(`${folder} has no downloads.`);
    if (process.env.TANTALAR_IMAGE_DIGEST !== undefined) release.imageDigest = process.env.TANTALAR_IMAGE_DIGEST;
    const feed = makeFeed({ release, ...signingKey(process.env[keyEnv] ?? "") });
    if (!check) writeFileSync(join(folder, FEED_NAME), feed);
  }
  console.log(check ? `Ready to release ${version}: the notes${keyEnv ? " and the signing key" : ""} are correct` : `Wrote ${join(folder, FEED_NAME)} for ${version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`update-feed: ${error.message}`);
    process.exitCode = 1;
  });
}
