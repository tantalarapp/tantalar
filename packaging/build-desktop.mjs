#!/usr/bin/env node
// Build the Tantalar app around a server package from build.mjs. Needs Rust.
//
//   node packaging/build-desktop.mjs [--compile-only] [--bundle-only] [--uncompressed] [output directory]
//
//   --compile-only  Compile only the Rust binary (for warming the CI cache on main).
//   --bundle-only   Repackage the already-compiled binary around a new server folder.
//   --uncompressed  Skip slow installer/DMG compression for throwaway test installers.
//
// On macOS:   <output>/Tantalar-mac.dmg, for Apple and Intel processors
// On Windows: <output>/Tantalar-windows.exe
//
// macOS signing uses the variables of Tauri: APPLE_SIGNING_IDENTITY, and for
// notarization APPLE_API_ISSUER, APPLE_API_KEY and APPLE_API_KEY_PATH. Without
// them the app gets a local signature: it runs, but macOS warns about a copy
// that a browser downloaded.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TAURI_CLI = "@tauri-apps/cli@2.13.1";
const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "desktop");
const args = process.argv.slice(2);
const compileOnly = args.includes("--compile-only");
const bundleOnly = args.includes("--bundle-only");
const uncompressed = args.includes("--uncompressed");
if (compileOnly && bundleOnly) throw new Error("Cannot combine --compile-only and --bundle-only.");
const positional = args.filter((arg) => !arg.startsWith("--"));
const output = resolve(positional[0] ?? join(here, "..", "artifacts", "packages"));
const mac = process.platform === "darwin";
if (!mac && process.platform !== "win32") throw new Error("Build the app on macOS or Windows.");
const target = mac ? "universal-apple-darwin" : "x86_64-pc-windows-msvc";
const run = (command, commandArgs, options) => execFileSync(command, commandArgs, { stdio: "inherit", ...options });

const server = join(desktop, "server");
rmSync(server, { recursive: true, force: true });
if (compileOnly) {
  // tauri-build requires the configured resource folder to exist; keep it empty so target/ stays small.
  mkdirSync(server, { recursive: true });
  try {
    run("npx", ["--yes", TAURI_CLI, "build", "--ci", "--no-bundle", "--target", target, "--", "--locked"], { cwd: desktop, shell: !mac });
  } finally {
    rmSync(server, { recursive: true, force: true });
  }
  console.log(`Compiled desktop binary for ${target}`);
  process.exit(0);
}
cpSync(join(output, mac ? "server-darwin-universal" : "server-win32-x64"), server, { recursive: true });

writeFileSync(join(server, "APP-LICENSES.txt"), rustLicenses());

// Tauri signs the app itself. Apple also wants a signature on each native module inside.
// Node.js keeps the signature of its own developers.
const identity = process.env.APPLE_SIGNING_IDENTITY;
if (mac && identity) {
  const modules = readdirSync(server, { recursive: true }).filter((path) => path.endsWith(".node")).map((path) => join(server, path));
  run("codesign", ["--force", "--options", "runtime", "--timestamp", "--sign", identity, ...modules]);
}

let extraConfigPath = null;
const tauriArgs = bundleOnly
  ? ["--yes", TAURI_CLI, "bundle", "--ci", "--no-binary-patching", "--bundles", mac ? "app" : "nsis", "--target", target]
  : ["--yes", TAURI_CLI, "build", "--ci", "--target", target];
if (uncompressed && !mac) {
  extraConfigPath = join(tmpdir(), `tantalar-nsis-fast-${process.pid}.json`);
  writeFileSync(extraConfigPath, JSON.stringify({ bundle: { windows: { nsis: { compression: "none" } } } }));
  tauriArgs.push("--config", extraConfigPath);
}
if (!bundleOnly) tauriArgs.push("--", "--locked");
const bundle = join(desktop, "target", target, "release", "bundle");
try {
  run("npx", tauriArgs, { cwd: desktop, shell: !mac });
} finally {
  rmSync(server, { recursive: true, force: true });
  if (extraConfigPath) rmSync(extraConfigPath, { force: true });
}

try {
  if (mac) {
    run("codesign", ["--verify", "--deep", "--strict", join(bundle, "macos", "Tantalar.app")]);
    const disk = join(bundle, "disk");
    rmSync(disk, { recursive: true, force: true });
    mkdirSync(disk);
    renameSync(join(bundle, "macos", "Tantalar.app"), join(disk, "Tantalar.app"));
    symlinkSync("/Applications", join(disk, "Applications"));
    // The size of the window and the places of the two icons.
    cpSync(join(desktop, "disk.DS_Store"), join(disk, ".DS_Store"));
    run("hdiutil", ["create", "-quiet", "-ov", "-volname", "Tantalar", "-srcfolder", disk, "-fs", "HFS+", "-format", uncompressed ? "UDRO" : "ULMO", join(output, "Tantalar-mac.dmg")]);
  } else {
    const [installer] = readdirSync(join(bundle, "nsis")).filter((name) => name.endsWith("-setup.exe"));
    cpSync(join(bundle, "nsis", installer), join(output, "Tantalar-windows.exe"));
  }
} finally {
  // Remove packaged outputs so a repeat --bundle-only call starts clean.
  try {
    rmSync(bundle, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Ignore transient file locks during cleanup after the installer is already copied.
  }
}
console.log(`Built ${join(output, mac ? "Tantalar-mac.dmg" : "Tantalar-windows.exe")}`);

/** The license texts of the Rust packages in the app. GPL packages are not allowed (ADR-0016). */
function rustLicenses() {
  const platform = mac ? "aarch64-apple-darwin" : target;
  const { packages } = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", platform],
    { cwd: desktop, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  const byText = new Map();
  for (const { name, version, license, source, manifest_path: manifest } of packages) {
    if (!source) continue; // Tantalar itself
    if (!license || (/GPL/.test(license) && !/ OR |\//.test(license))) throw new Error(`${name} ${version} has the license ${license}`);
    const folder = dirname(manifest);
    const texts = readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice|unlicense)/i.test(file)).sort()
      .flatMap((file) => { try { return [readFileSync(join(folder, file), "utf8").trim()]; } catch { return []; } });
    const text = texts.join("\n\n") || `License: ${license}`;
    byText.set(text, [...(byText.get(text) ?? []), `${name} ${version} (${license})`]);
  }
  return [...byText].map(([text, names]) => `${names.join("\n")}\n\n${text}\n`).join(`\n${"=".repeat(72)}\n\n`);
}
