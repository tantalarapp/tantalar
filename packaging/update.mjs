// "Update now" on Linux. The systemd unit tantalar-update.service starts this
// file each time that the server writes its request file (see install.sh).
//
// For an install as root this runs as root, and the server is only the user
// "tantalar". So this file does not trust the server or anything in its folder:
//   - the request has no content that counts; only the time of it is read
//   - all code and all work folders belong to root, next to /opt/tantalar
//   - the release file is read again here, and its signature is checked here
//   - only a version newer than the one in /opt/tantalar can install
//   - it writes nothing in a folder of the user "tantalar"; the server reads the
//     status from the RuntimeDirectory of this unit
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compareVersions, downloadReleaseFile, fetchRelease, requireFreeSpace, UNPACKED, UpdateError } from "../apps/server/dist/update-feed.js";

const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = process.env.RUNTIME_DIRECTORY;
if (!runtime) {
  console.error("Start this with: systemctl start tantalar-update");
  process.exit(2);
}
// systemd also starts this for a new owner or new permissions of the request,
// for example after "chown -R". That is not a click, so nothing happens.
const asked = lstatSync(process.argv[2], { throwIfNoEntry: false })?.mtimeMs ?? 0;
if (Math.abs(Date.now() - asked) > 300_000) {
  console.log("Nobody asked for an update in the last 5 minutes.");
  process.exit(0);
}
const versionOf = (folder) => JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).version;

const logLines = [];
function log(line) {
  logLines.push(`[${new Date().toISOString().slice(11, 19)}] ${line}`);
  if (logLines.length > 40) logLines.shift();
}

function status(value) {
  const target = join(runtime, "status.json");
  writeFileSync(`${target}.new`, JSON.stringify({ ...value, ...(logLines.length ? { log: logLines } : {}), pid: process.pid }), { mode: 0o644 });
  renameSync(`${target}.new`, target);
}

// On the same disk as the app, so that the exchange is one rename. The name is
// fixed: a new update also removes what a stopped one left.
const work = join(dirname(app), ".tantalar-update");
try {
  log("Verifying signed release");
  status({ state: "downloading", stage: "verifying", percent: 0, detail: "Verifying signed release" });
  const release = await fetchRelease();
  const installed = versionOf(app);
  if (compareVersions(release.version, installed) <= 0) throw new UpdateError(`Tantalar ${installed} is the newest version.`);
  const name = `tantalar-linux-${process.arch}.tar.gz`;
  log(`Downloading ${name} for ${release.version}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { mode: 0o700 });
  if (release.files[name]) await requireFreeSpace(work, release.files[name].size * (1 + UNPACKED));
  const archive = join(work, name);
  let lastQuarter = 0;
  await downloadReleaseFile(release, name, archive, (percent) => {
    const quarter = Math.floor(percent / 25);
    if (quarter > lastQuarter && quarter < 4) {
      lastQuarter = quarter;
      log(`Downloaded ${percent}%`);
    }
    status({ state: "downloading", stage: "downloading", percent });
  });

  log("Download verified (100%)");
  log("Unpacking release, backing up database and installing");
  status({ state: "installing", stage: "installing", detail: "Backing up database and installing" });
  console.log(`Updating Tantalar ${installed} to ${release.version}`);
  mkdirSync(join(work, "app"));
  await promisify(execFile)("tar", ["-xzof", archive, "-C", join(work, "app")]).catch((error) => {
    throw String(error.stderr).includes("No space left") ? Object.assign(error, { code: "ENOSPC" }) : error;
  });
  rmSync(archive);
  if (versionOf(join(work, "app")) !== release.version) throw new UpdateError("The download has another version than the release says. Nothing was changed.");
  await install();
  log(`Tantalar ${release.version} is installed`);
  console.log(`Tantalar ${release.version} is installed`);
} catch (error) {
  console.error(error);
  const message = error instanceof UpdateError ? error.message
    : error?.code === "ENOSPC" ? "The disk is full. Nothing was changed." : `The update stopped: ${String(error?.message ?? error).split("\n")[0]}`;
  log(`Update failed: ${message}`);
  status({ state: "failed", error: message });
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}

/** The install script of the new package does the same as for an update by hand. */
async function install() {
  const child = spawn("/bin/sh", [join(work, "app", "packaging", "install.sh"), "--from", work], { stdio: ["ignore", "inherit", "pipe"] });
  let last = "";
  child.stderr.setEncoding("utf8").on("data", (text) => {
    process.stderr.write(text);
    last = (last + text).slice(-4_000);
  });
  const closed = once(child.stderr, "close");
  const [code] = await once(child, "exit");
  // A program of the user "tantalar" could keep this pipe open. Do not wait for it.
  await Promise.race([closed, delay(1_000, undefined, { ref: false })]);
  child.stderr.destroy();
  if (code === 0) return;
  const [, reason] = /^Tantalar: (.+)$/m.exec(last) ?? [];
  throw new UpdateError(reason ? reason[0].toUpperCase() + reason.slice(1) : "The install script stopped with an error. The log has the details.");
}
