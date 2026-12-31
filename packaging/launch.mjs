// Start Tantalar without Docker. The packaged builds run this file with the
// Node.js runtime that they contain (see packaging/build.mjs).
//
//   tantalar            start the server and keep running
//   tantalar prepare    create the folders and download the media tools, then stop
//   tantalar address    print the addresses that open Tantalar, then stop
//
// Everything that belongs to the user is in one folder, TANTALAR_HOME:
//   config/tantalar.yaml   settings; written once, then never changed here
//   data/                  database, downloads, artwork and backups
//   tools/                 FFmpeg, 7-Zip and PAR2
//   before-update/         copy of the database from before the last update
//   updates/               "Update now" (see apps/server/src/update-installer.ts)
//
// The desktop app sets TANTALAR_APP=1. It then gets one "@tantalar {json}" line
// for each step, and closing standard input stops the server. The server sends
// {"status":"update"} when the app must replace itself.
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installTools } from "./tools.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8"));
const forApp = process.env.TANTALAR_APP === "1";
const SIDECARS = ["", "-wal", "-shm", "-journal"];
const GO_BACK = "https://docs.tantalar.app/install/update/#if-the-new-version-does-not-work";

function status(event, text) {
  if (forApp) process.stdout.write(`@tantalar ${JSON.stringify(event)}\n`);
  else if (text) process.stdout.write(`${text}\n`);
}

const homeFolder = () => resolve(process.env.TANTALAR_HOME || defaultHome());

function defaultHome() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Tantalar");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Tantalar Server");
  if (process.getuid() === 0) return "/var/lib/tantalar";
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "tantalar");
}

/** True for an IPv4 address that the whole internet can reach. */
export function isPublicAddress(address) {
  const [a, b] = address.split(".").map(Number);
  const local = a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  return !local;
}

/** Addresses of this computer, without the internal networks of Docker and virtual machines. */
const ipv4Addresses = () => Object.entries(networkInterfaces())
  .filter(([name]) => !/^(docker|br-|veth|virbr|vmnet|bridge|vEthernet)/.test(name)).flatMap(([, entries]) => entries)
  .filter((entry) => entry.family === "IPv4" && !entry.internal).map((entry) => entry.address);

/**
 * The first settings. A home computer accepts devices on its own network, such
 * as a TV. A server with a public address accepts only itself: until the first
 * account exists, anyone who can open Tantalar can create it.
 */
export function starterConfig(database, addresses = ipv4Addresses()) {
  const disabled = Object.fromEntries(["fixture-indexer", "fixture-tracker", "fixture-download-client"]
    .map((name) => [`dev.tantalar.plugin.${name}`, { enabled: false }]));
  return {
    server: { host: addresses.some(isPublicAddress) ? "127.0.0.1" : "0.0.0.0", port: 8790 },
    database: { dialect: "sqlite", sqlite: { path: database } },
    plugins: {
      set: disabled,
      requiredCapabilities: ["dev.tantalar.capability.importer", "dev.tantalar.capability.metadata-provider"],
    },
  };
}

/** Folders that the library folder picker offers. A service account's own home holds no media. */
function mediaRoots(home) {
  const drives = process.platform === "win32"
    ? [..."DEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`)
    : process.platform === "darwin" ? ["/Volumes"] : ["/home", "/media", "/mnt", "/srv"];
  return [...(homedir() === home ? [] : [homedir()]), ...drives].flatMap((path) => {
    try { return [realpathSync(path)]; } catch { return []; }
  }).filter((path) => path !== "/" && path !== "/root");
}

/**
 * Updates change the database and cannot be undone. Keep one copy from before
 * the update. Nothing starts when the copy fails.
 */
export function protectDatabase(home, database, current) {
  const marker = join(home, "installed-version");
  const previous = existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
  // Back to the version that made the copy: the copy is the only database that it can read.
  const copied = join(home, "before-update", "version");
  const isReturn = existsSync(copied) && readFileSync(copied, "utf8").trim() === current;
  if (previous && previous !== current && !isReturn && existsSync(database)) {
    const files = SIDECARS.map((suffix) => database + suffix).filter((path) => existsSync(path));
    const needed = files.reduce((sum, path) => sum + statSync(path).size, 0);
    const volume = statfsSync(home);
    if (volume.bavail * volume.bsize < needed * 1.1) {
      throw new Error(`Tantalar ${current} needs ${Math.ceil(needed / 1e6)} MB of free disk space to keep a copy of your database before the update. Your data is unchanged.`);
    }
    const target = join(home, "before-update");
    const staged = `${target}.new`;
    rmSync(staged, { recursive: true, force: true });
    mkdirSync(staged, { recursive: true, mode: 0o700 });
    for (const path of files) copyFileSync(path, join(staged, `tantalar.db${path.slice(database.length)}`), constants.COPYFILE_FICLONE);
    writeFileSync(join(staged, "version"), `${previous}\n`);
    rmSync(target, { recursive: true, force: true });
    renameSync(staged, target);
  }
  if (previous !== current) writeFileSync(marker, `${current}\n`);
}

/**
 * What to do when the first start after an update fails. There is no page then
 * that could say it. Reads updates/started.json for in-app updates, and falls
 * back to installed-version (or the previous version read before protectDatabase
 * updated it) for install-command and downloaded-app updates.
 */
export function goBackHint(home, current, previousVersion = null) {
  let from = null;
  try {
    const started = JSON.parse(readFileSync(join(home, "updates", "started.json"), "utf8"));
    if (started?.to === current && typeof started?.from === "string" && started.from.trim()) {
      from = started.from.trim();
    }
  } catch {
    // Not started by the in-app updater; check installed-version below.
  }
  if (!from) {
    try {
      const marker = readFileSync(join(home, "installed-version"), "utf8").trim();
      if (marker && marker !== current) from = marker;
    } catch {
      // Fresh installation without an installed-version marker.
    }
  }
  if (!from && typeof previousVersion === "string" && previousVersion.trim() && previousVersion.trim() !== current) {
    from = previousVersion.trim();
  }
  if (!from) return "";
  return `\nThis was the first start after the update from Tantalar ${from}. To go back to ${from}: ${GO_BACK}`;
}

let previousInstalledVersion = null;

const isRunning = (url) => fetch(`${url}/healthz`, { signal: AbortSignal.timeout(3_000) }).then((response) => response.ok, () => false);

async function main(command) {
  if (!["start", "prepare", "address"].includes(command)) {
    process.stderr.write("usage: tantalar [start|prepare|address]\n");
    return 2;
  }
  const { parse, stringify } = await import("yaml");
  const home = homeFolder();
  const config = join(home, "config", "tantalar.yaml");
  const data = join(home, "data");
  const tools = join(home, "tools");
  for (const folder of [dirname(config), data, tools]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!existsSync(config)) {
    writeFileSync(config, `# Tantalar settings. Restart Tantalar after a change.\n${stringify(starterConfig(join(data, "tantalar.db")))}`, { mode: 0o600 });
  }
  const settings = parse(readFileSync(config, "utf8")) ?? {};
  const port = settings.server?.port ?? 8790;
  const url = `http://localhost:${port}`;
  const network = settings.server?.host === "0.0.0.0"
    ? ipv4Addresses().filter((address) => !isPublicAddress(address)).map((address) => `http://${address}:${port}`) : [];
  if (command === "address") {
    process.stdout.write(`${[url, ...network].join("\n")}\n`);
    return 0;
  }
  if (command === "start" && await isRunning(url)) {
    status({ status: "ready", url, external: true }, `Tantalar is already running. Open ${url}`);
    return 0;
  }

  await installTools(tools, undefined, (event) => {
    if (event.type === "warning") status({ status: "warning", message: event.message }, `Warning: ${event.message}`);
    else status({ status: "download", label: event.label, percent: event.percent }, event.percent === 0 ? `Downloading ${event.label}` : "");
  });
  if (command === "prepare") return 0;

  const installedMarker = join(home, "installed-version");
  if (existsSync(installedMarker)) {
    const recorded = readFileSync(installedMarker, "utf8").trim();
    if (recorded && recorded !== version) previousInstalledVersion = recorded;
  }

  if ((settings.database?.dialect ?? "sqlite") === "sqlite") {
    protectDatabase(home, resolve(appRoot, settings.database?.sqlite?.path ?? join(data, "tantalar.db")), version);
  }

  // Plugins start "node", and the server starts the tools by name.
  process.env.PATH = [dirname(process.execPath), tools, process.env.PATH].filter(Boolean).join(delimiter);
  process.env.TANTALAR_CONFIG_FILE = config;
  process.env.TANTALAR_HOME = home;
  process.env.TANTALAR_INSTALL ||= { darwin: "mac", win32: "windows", linux: "linux" }[process.platform];
  process.env.TANTALAR_MEDIA_ROOTS ||= mediaRoots(home).join(delimiter);
  process.env.TANTALAR_BUILD_VERSION ||= version;
  if (existsSync(join(appRoot, "build.json"))) {
    const build = JSON.parse(readFileSync(join(appRoot, "build.json"), "utf8"));
    process.env.TANTALAR_BUILD_COMMIT ||= build.commit;
    process.env.TANTALAR_BUILD_DATE ||= build.date;
  }
  process.chdir(appRoot);
  status({ status: "starting" }, `Starting Tantalar ${version}`);
  await import(pathToFileURL(join(appRoot, "apps", "server", "dist", "main.js")).href);
  if (forApp) {
    // Windows has no SIGTERM. The server also stops when the app is gone.
    process.stdin.once("close", () => process.emit("SIGTERM")).resume();
  }
  status({ status: "ready", url, network }, `Tantalar is ready. Open ${[url, ...network].join(" or ")}`);
  return null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const code = await main(process.argv[2] ?? "start");
    if (code !== null) process.exit(code);
  } catch (error) {
    const message = error?.code === "EADDRINUSE"
      ? `Another program uses port ${error.port}. Close it, or change "port" in the Tantalar settings file.`
      : `${error?.message ?? String(error)}${goBackHint(homeFolder(), version, previousInstalledVersion)}`;
    status({ status: "error", message });
    if (!forApp) process.stderr.write(`Tantalar could not start: ${message}\n`);
    process.exit(1);
  }
}
