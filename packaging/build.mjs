#!/usr/bin/env node
// Build Tantalar packages that need no Docker, Node.js or other programs.
//
//   pnpm run build && pnpm --filter @tantalar/web run build
//   node packaging/build.mjs <target> [output directory]
//
// Targets:
//   linux-x64, linux-arm64   <output>/tantalar-<target>.tar.gz, for install.sh
//   darwin-universal         <output>/server-darwin-universal/, for the Mac app
//   win32-x64                <output>/server-win32-x64/, for the Windows app
//   image                    <output>/server-image/, for the Dockerfile, on the system of the image
//
// Any computer can build any target: the app is plain JavaScript, and the few
// native files are official prebuilt downloads. FFmpeg, 7-Zip and PAR2 are not
// included (ADR-0016). packaging/tools.mjs fetches them on the user's machine.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { parse, stringify } = createRequire(join(root, "packages/config/package.json"))("yaml");

const NODE_VERSION = "22.24.0";
const NODE_SHA256 = {
  "linux-x64": "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
  "linux-arm64": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
  "darwin-x64": "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741",
  "darwin-arm64": "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b",
  "win32-x64": "f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825",
};
// The official better-sqlite3 files for this Node.js version. Update them together with the package.
const SQLITE_SHA256 = {
  "linux-x64": "df9fbd0d061f360d81fb51e265c53c9605020bd68219e34f33c07c85de15719a",
  "linux-arm64": "c3352cb3b127d28c8163e827dbb8575bef3b5cdff4b2206d562197b5c448f3ea",
  "darwin-x64": "af38de1a26e51a3bee7ec05ec9810e9a39c5da41c31b3766ba5ca37f94bd8966",
  "darwin-arm64": "1946ab352978b5b3493f99080dc04ed6d0a4157c511c7139cbf50b3d44d8d560",
  "win32-x64": "c4b95a94a963258a9ef41b12fd3bb86f0b08a2ac5c5b499fe94de57a5443682d",
};
const TARGETS = {
  "linux-x64": ["linux-x64"],
  "linux-arm64": ["linux-arm64"],
  "darwin-universal": ["darwin-arm64", "darwin-x64"],
  "win32-x64": ["win32-x64"],
  image: [`linux-${process.arch}`],
};
const WORKSPACE_PACKAGES = ["config", "contracts", "db", "plugin-sdk"];

const target = process.argv[2];
const output = resolve(process.argv[3] ?? join(root, "artifacts/packages"));
if (!TARGETS[target]) {
  console.error(`usage: node packaging/build.mjs <${Object.keys(TARGETS).join("|")}> [output directory]`);
  process.exit(2);
}
for (const file of ["apps/server/dist/main.js", "apps/web/dist/index.html"]) {
  if (!existsSync(join(root, file))) throw new Error(`${file} is missing. Build the app first (see the top of this file).`);
}

const linux = TARGETS[target][0].startsWith("linux-");
const stage = join(output, `server-${target}`);
const cache = join(output, ".cache");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
mkdirSync(cache, { recursive: true });

copyApp();
installDependencies();
await addNode();
await addNativeModules();
prune(stage);
// The build arguments of an image name its commit and date.
if (target !== "image") {
  const commit = process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  writeFileSync(join(stage, "build.json"), JSON.stringify({ commit, date: new Date().toISOString().replace(/\.\d+Z$/, "Z") }));
  if (linux) packLinux();
}
console.log(`Built ${relative(process.cwd(), stage) || stage}`);

function copyApp() {
  const copy = (path) => cpSync(join(root, path), join(stage, path), { recursive: true, dereference: true });
  for (const path of ["LICENSE", "pnpm-lock.yaml", "pnpm-workspace.yaml", "packaging/launch.mjs", "packaging/tools.mjs"]) copy(path);
  // "Update now" on Linux: the installed helper starts install.sh of the new package.
  if (target.startsWith("linux-")) for (const path of ["packaging/update.mjs", "packaging/install.sh"]) copy(path);
  // docker/entrypoint.sh starts the script. The guide tells users to read it in the container.
  if (target === "image") for (const path of ["scripts/container-storage.mjs", "docs/deploy.md"]) copy(path);
  for (const path of ["apps/server/dist", "apps/server/package.json", "apps/web/dist"]) copy(path);
  for (const name of WORKSPACE_PACKAGES) for (const part of ["dist", "package.json"]) copy(`packages/${name}/${part}`);
  for (const name of readdirSync(join(root, "plugins"))) {
    if (!existsSync(join(root, "plugins", name, "manifest.json"))) continue;
    for (const part of ["dist", "manifest.json", "package.json", "THIRD_PARTY.md"]) {
      if (existsSync(join(root, "plugins", name, part))) copy(`plugins/${name}/${part}`);
    }
  }
}

/** Install the locked production packages as plain folders. Windows installers cannot carry links. */
function installDependencies() {
  const { version, tantalarRelease, packageManager } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const { yaml } = JSON.parse(readFileSync(join(root, "packages/config/package.json"), "utf8")).dependencies;
  writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "tantalar", private: true, type: "module", version, tantalarRelease, packageManager, dependencies: { yaml } }, null, 2));
  const lock = parse(readFileSync(join(stage, "pnpm-lock.yaml"), "utf8"));
  // A project that copyApp left out is bundled into apps/web/dist, or used only for development.
  for (const project of Object.keys(lock.importers)) if (!existsSync(join(stage, project, "package.json"))) delete lock.importers[project];
  lock.importers["."] = { dependencies: { yaml: lock.importers["packages/config"].dependencies.yaml } };
  writeFileSync(join(stage, "pnpm-lock.yaml"), stringify(lock));
  execFileSync("pnpm", ["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted"],
    { cwd: stage, stdio: ["ignore", "ignore", "inherit"], shell: process.platform === "win32" });

  const modules = join(stage, "node_modules");
  for (const parent of ["apps", "packages", "plugins"]) {
    for (const name of readdirSync(join(stage, parent))) {
      const own = join(stage, parent, name, "node_modules");
      // The hoisted layout leaves only workspace links here, unless a version conflicts.
      const real = existsSync(own) ? readdirSync(own).filter((entry) => ![".bin", "@tantalar"].includes(entry) && !entry.startsWith("dev.tantalar.")) : [];
      if (real.length > 0) throw new Error(`${parent}/${name} has its own copy of ${real.join(", ")}. Align the versions.`);
      rmSync(own, { recursive: true, force: true });
    }
  }
  for (const name of WORKSPACE_PACKAGES) cpSync(join(stage, "packages", name), join(modules, "@tantalar", name), { recursive: true });
  for (const name of Object.keys(JSON.parse(readFileSync(join(stage, "apps/server/package.json"), "utf8")).dependencies)) {
    if (!name.startsWith("dev.tantalar.plugin.")) continue;
    const plugin = name.split(".").pop();
    if (linux) symlinkSync(join("../plugins", plugin), join(modules, name));
    else cpSync(join(stage, "plugins", plugin), join(modules, name), { recursive: true });
  }
  for (const path of ["packages", "pnpm-lock.yaml", "pnpm-workspace.yaml", "node_modules/.bin", "node_modules/.pnpm-workspace-state-v1.json", "node_modules/.modules.yaml", "node_modules/.pnpm"]) {
    rmSync(join(stage, path), { recursive: true, force: true });
  }
  // The scripts in an image find the packages where a source folder has them.
  if (target === "image") symlinkSync("node_modules/@tantalar", join(stage, "packages"));
}

async function addNode() {
  const runtime = join(stage, "runtime");
  mkdirSync(runtime);
  if (target === "image") {
    // The Node.js of the base image, which gets its security updates.
    writeFileSync(join(runtime, "node"), withoutSymbols(readFileSync(process.execPath)), { mode: 0o755 });
    cpSync(join(dirname(process.execPath), "../LICENSE"), join(runtime, "LICENSE"));
    return;
  }
  const slices = [];
  for (const slice of TARGETS[target]) {
    const windows = slice === "win32-x64";
    const folder = `node-v${NODE_VERSION}-${slice}`;
    const file = join(cache, windows ? `node-v${NODE_VERSION}.exe` : `${folder}.tar.gz`);
    if (!existsSync(file)) {
      const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${windows ? "win-x64/node.exe" : `${folder}.tar.gz`}`);
      if (!response.ok) throw new Error(`Node.js download failed: HTTP ${response.status}`);
      writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    }
    const bytes = readFileSync(file);
    try {
      verify(bytes, NODE_SHA256[slice], `Node.js ${slice}`);
    } catch (error) {
      rmSync(file);
      throw error;
    }
    if (windows) {
      slices.push(bytes);
      const license = await fetch(`https://raw.githubusercontent.com/nodejs/node/v${NODE_VERSION}/LICENSE`);
      if (!license.ok) throw new Error(`Node.js license download failed: HTTP ${license.status}`);
      writeFileSync(join(runtime, "LICENSE"), await license.text());
    } else {
      execFileSync("tar", ["-xzf", file, "-C", cache, `${folder}/bin/node`, `${folder}/LICENSE`]);
      slices.push(readFileSync(join(cache, folder, "bin/node")));
      cpSync(join(cache, folder, "LICENSE"), join(runtime, "LICENSE"));
      rmSync(join(cache, folder), { recursive: true });
    }
  }
  const node = join(runtime, target === "win32-x64" ? "node.exe" : "node");
  writeFileSync(node, slices.length > 1 ? universalBinary(slices) : linux ? withoutSymbols(slices[0]) : slices[0]);
  chmodSync(node, 0o755);
}

/** Add the SQLite and Argon2 files for the target. Neither package is built here. */
async function addNativeModules() {
  const sqlite = join(stage, "node_modules/better-sqlite3");
  const built = join(sqlite, "build/Release/better_sqlite3.node");
  const slices = TARGETS[target].map((slice) => {
    const [platform, arch] = slice.split("-");
    execFileSync(process.execPath, [createRequire(join(sqlite, "package.json")).resolve("prebuild-install/bin.js"),
      "--runtime", "node", "--target", NODE_VERSION, "--platform", platform, "--arch", arch, ...(platform === "linux" ? ["--libc", "glibc"] : [])], { cwd: sqlite, stdio: "inherit" });
    const bytes = readFileSync(built);
    verify(bytes, SQLITE_SHA256[slice], `better-sqlite3 ${slice}`);
    return bytes;
  });
  if (slices.length > 1) writeFileSync(built, universalBinary(slices));
}

function verify(bytes, expected, name) {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`${name} does not match its SHA-256 value (got ${actual})`);
}

/**
 * Leave out what follows the loaded parts of a 64-bit Linux program, as `strip` does: the symbols for a
 * debugger and the list of sections. This works on any computer, for each processor.
 */
function withoutSymbols(program) {
  if (program.readUInt32BE(0) !== 0x7f454c46 || program[4] !== 2) throw new Error("not a 64-bit Linux program");
  const HEADER = 64, ENTRY = 56; // the size of the file header, and of one entry in its list of loaded parts
  let end = HEADER;
  for (let at = Number(program.readBigUInt64LE(32)), left = program.readUInt16LE(56); left > 0; at += ENTRY, left--) {
    end = Math.max(end, at + ENTRY, Number(program.readBigUInt64LE(at + 8) + program.readBigUInt64LE(at + 32)));
  }
  const small = Buffer.from(program.subarray(0, end));
  small.fill(0, 40, 48); // where the sections start
  small.fill(0, 58, HEADER); // their size, count and names
  return small;
}

/** Join an Apple silicon and an Intel program in one Mach-O file, as `lipo -create` does. */
function universalBinary(slices) {
  const ALIGN = 14; // 16 KiB pages
  const header = Buffer.alloc(8 + slices.length * 20);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = 1 << ALIGN;
  const parts = [header, Buffer.alloc(offset - header.length)];
  slices.forEach((slice, index) => {
    if (slice.readUInt32LE(0) !== 0xfeedfacf) throw new Error("not a 64-bit Mach-O file");
    const entry = 8 + index * 20;
    header.writeUInt32BE(slice.readUInt32LE(4), entry); // CPU type
    header.writeUInt32BE(slice.readUInt32LE(8), entry + 4); // CPU subtype
    header.writeUInt32BE(offset, entry + 8);
    header.writeUInt32BE(slice.length, entry + 12);
    header.writeUInt32BE(ALIGN, entry + 16);
    const padding = -slice.length & ((1 << ALIGN) - 1);
    parts.push(slice, Buffer.alloc(padding));
    offset += slice.length + padding;
  });
  return Buffer.concat(parts);
}

/** Remove files that the running app never reads. License files stay, and a README without one next to it. */
function prune(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const licensed = entries.some((entry) => /^licen[cs]e/i.test(entry.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      const inside = relative(join(stage, "node_modules"), path).split(sep).join("/");
      if (["better-sqlite3/deps", "better-sqlite3/src", "@types", "prebuild-install", "undici-types", "node-addon-api"].includes(inside)
        // The tests of a dependency. One has a file name that Windows installer tools cannot read.
        || (/^(?:__)?tests?(?:__)?$/.test(entry.name) && existsSync(join(directory, "package.json")))
        // Native files for other systems.
        || (directory.endsWith(`${sep}prebuilds`) && !TARGETS[target].some((slice) => {
          const [system, processor] = slice.split("-");
          return entry.name.startsWith(`${system}-`) && entry.name.slice(system.length + 1).split("+").includes(processor);
        }))) rmSync(path, { recursive: true });
      else prune(path);
    } else if (/\.(?:map|[cm]?ts|tsbuildinfo|c|cc|cpp|h|gypi?)$/.test(entry.name)
      || (licensed ? /^(?:changelog|changes|history|readme)(?:\.(?:md|markdown|txt))?$/i : /^(?:changelog|changes|history)(?:\.(?:md|markdown|txt))?$/i).test(entry.name)
      // The builds of WebTorrent for browsers.
      || /^webtorrent\.(?:min|chromeapp)\.js$/.test(entry.name)) rmSync(path);
  }
}

function packLinux() {
  mkdirSync(join(stage, "bin"));
  writeFileSync(join(stage, "bin/tantalar"), `#!/bin/sh
# Start Tantalar with the Node.js runtime of this package.
app=$(dirname "$(dirname "$(readlink -f "$0")")")
exec "$app/runtime/node" "$app/packaging/launch.mjs" "$@"
`);
  chmodSync(join(stage, "bin/tantalar"), 0o755);
  const archive = join(output, `tantalar-${target}.tar.gz`);
  execFileSync("tar", ["-czf", archive, "--owner=0", "--group=0", "--numeric-owner", "-C", stage, "."]);
  console.log(`Built ${archive} (${Math.round(statSync(archive).size / 1e6)} MB)`);
}
