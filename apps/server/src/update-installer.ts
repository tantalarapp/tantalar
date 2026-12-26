/**
 * "Update now": hand a checked release to the program that can replace this copy of Tantalar.
 *
 * Mac and Windows: this process downloads and checks the file. Then the app in the
 * menu bar (packaging/desktop) stops this server and replaces everything.
 * Linux: this process only writes a request file. A systemd unit then starts
 * packaging/update.mjs, which does not trust this process and does all the work.
 *
 * Files in <TANTALAR_HOME>/updates/:
 *   started.json   the update that runs: {from, to, at, seen}
 *   result.json    how the last one ended
 *   error.txt      written by the app: why it did not replace itself
 *   request        Linux: each write to it asks for an update
 */
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { access, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallKind, UpdateProgress, UpdateResult } from "@tantalar/contracts";
import { INSTALL_KINDS } from "@tantalar/contracts";
import { compareVersions, downloadReleaseFile, isVersion, requireFreeSpace, UNPACKED, UpdateError, type Release } from "./update-feed.js";
import { TANTALAR_RELEASE } from "./version.js";

export interface UpdateInstaller {
  /** Null when `start` can work here. Otherwise the reason, as a sentence for the person. */
  blocked(release?: Release): Promise<string | null>;
  /**
   * Start the update and return. `progress` and `lastResult` tell the rest. It
   * throws an UpdateError when an update already runs, or when `blocked` has a reason.
   */
  start(release: Release): Promise<void>;
  progress(): UpdateProgress | null;
  lastResult(): UpdateResult | null;
}

export function installKind(env: NodeJS.ProcessEnv = process.env): InstallKind {
  const kind = env["TANTALAR_INSTALL"] as InstallKind;
  return INSTALL_KINDS.includes(kind) ? kind : "source";
}

export interface InstallerOptions {
  /** Undefined with PostgreSQL. The launcher copies only an SQLite database before an update. */
  readonly sqlitePath: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly version?: string;
  /** The folder with apps/, packaging/ and runtime/. */
  readonly root?: string;
}

/** Docker needs a separate helper on the host. */
export function createUpdateInstaller(options: InstallerOptions): UpdateInstaller | null {
  const env = options.env ?? process.env;
  const kind = installKind(env);
  if (kind === "docker") {
    const folder = env["TANTALAR_DOCKER_UPDATE"];
    return folder ? new DockerInstaller(folder, options.sqlitePath) : null;
  }
  if (!env["TANTALAR_HOME"] || kind === "source") return null;
  return kind === "linux" ? new LinuxInstaller(options, env) : new AppInstaller(options, env, kind);
}

const UNFINISHED = "The update did not finish. Try again.";
const readText = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };
function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** `seen` is the time of the Linux status file from before this update. */
interface Started { readonly from: string; readonly to: string; readonly at: string; readonly seen: number }
type Step = { readonly state: "downloading"; readonly percent: number } | { readonly state: "installing" };

abstract class Installer implements UpdateInstaller {
  protected readonly folder: string;
  protected started: Started | null;
  #result: UpdateResult | null;
  #starting = false;
  #cleaned: Promise<void> = Promise.resolve();
  readonly #version: string;

  constructor(private readonly options: InstallerOptions, protected readonly env: NodeJS.ProcessEnv) {
    this.folder = join(env["TANTALAR_HOME"]!, "updates");
    this.#version = options.version ?? TANTALAR_RELEASE.version;
    // A damaged file must not stop the server.
    const result = readJson<UpdateResult>(join(this.folder, "result.json"));
    this.#result = isVersion(result?.version) ? result : null;
    const started = readJson<Started>(join(this.folder, "started.json"));
    this.started = isVersion(started?.to) ? started : null;
    // The version that runs now decides how the update ended.
    if (!this.started) this.#clean();
    else if (compareVersions(this.#version, this.started.to) >= 0) this.finish(null);
  }

  async blocked(): Promise<string | null> {
    if (!this.options.sqlitePath) return "Tantalar uses PostgreSQL here and cannot copy that database before an update. Make a backup, then update with the command.";
    return this.blockedHere();
  }

  async start(release: Release): Promise<void> {
    if (this.#starting || this.progress()) throw new UpdateError("An update already runs.");
    this.#starting = true;
    try {
      const blocked = await this.blocked();
      if (blocked) throw new UpdateError(blocked);
      if (compareVersions(release.version, this.#version) <= 0) throw new UpdateError(`Tantalar ${release.version} is not newer than the installed version.`);
      const name = this.fileName();
      const file = Object.hasOwn(release.files, name) ? release.files[name] : undefined;
      if (!file) throw new UpdateError(`Tantalar ${release.version} has no download for this computer.`);
      await this.#cleaned;
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      // Without space for the copy of the database, the new version would not start.
      const database = ["", "-wal", "-shm", "-journal"].reduce((sum, suffix) => sum + (statSync(this.options.sqlitePath + suffix, { throwIfNoEntry: false })?.size ?? 0), 0);
      await requireFreeSpace(this.folder, file.size * (1 + UNPACKED) + database * 1.1);
      this.#result = null;
      rmSync(join(this.folder, "result.json"), { force: true });
      this.started = { from: this.#version, to: release.version, at: new Date().toISOString(), seen: this.statusTime() };
      this.#save("started.json", this.started);
      this.begin(release, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new UpdateError("The disk is full. Nothing was changed.");
      throw error;
    } finally {
      this.#starting = false;
    }
  }

  progress(): UpdateProgress | null {
    const step = this.started && this.step();
    return this.started && step ? { ...step, version: this.started.to } : null;
  }

  lastResult(): UpdateResult | null {
    this.progress();
    return this.started ? null : this.#result;
  }

  protected statusTime(): number { return 0; }
  protected abstract fileName(): string;
  protected abstract blockedHere(): Promise<string | null>;
  protected abstract begin(release: Release, name: string): void;
  /** What the running update does now. It calls `finish` and returns null when the update has ended. */
  protected abstract step(): Step | null;

  /** `error` is null when the new version is installed. */
  protected finish(error: string | null): null {
    this.#result = { version: error === null ? this.#version : this.started!.to, installed: error === null, error, at: new Date().toISOString() };
    this.started = null;
    try { this.#save("result.json", this.#result); } catch { /* A full disk must not stop the server. */ }
    this.#clean();
    return null;
  }

  #save(name: string, value: unknown): void {
    const target = join(this.folder, name);
    writeFileSync(`${target}.new`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${target}.new`, target);
  }

  /** Delete the downloads. `request` stays: systemd sees a deletion as one more request. */
  #clean(): void {
    this.#cleaned = readdir(this.folder).then(async (names) => {
      for (const name of names) {
        // Windows keeps the installer open until the program that it started runs.
        if (name !== "request" && name !== "result.json") await rm(join(this.folder, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      }
    }).catch(() => undefined);
  }
}

class AppInstaller extends Installer {
  #step: Step = { state: "installing" };
  readonly #app: string;

  constructor(options: InstallerOptions, env: NodeJS.ProcessEnv, private readonly kind: "mac" | "windows") {
    super(options, env);
    const root = options.root ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    // Tantalar.app/Contents/Resources/server, or Tantalar\server
    this.#app = kind === "mac" ? resolve(root, "../../..") : dirname(root);
    if (this.started) this.finish(this.#error() ?? UNFINISHED);
  }

  protected fileName(): string { return this.kind === "mac" ? "Tantalar-mac.dmg" : "Tantalar-windows.exe"; }

  protected async blockedHere(): Promise<string | null> {
    if (this.env["TANTALAR_APP"] !== "1") return "Tantalar runs without its app here, so it cannot update itself.";
    if (this.#app.includes("/AppTranslocation/") || this.#app.startsWith("/Volumes/Tantalar")) {
      return "Tantalar does not run from the Applications folder. Quit Tantalar, move it to Applications, and open it there.";
    }
    try {
      await access(this.#app, constants.W_OK);
      await access(dirname(this.#app), constants.W_OK);
      return null;
    } catch {
      return `This user cannot change the folder ${dirname(this.#app)}. Install the update by hand.`;
    }
  }

  protected begin(release: Release, name: string): void {
    this.#step = { state: "downloading", percent: 0 };
    downloadReleaseFile(release, name, join(this.folder, name), (percent) => { this.#step = { state: "downloading", percent }; }, this.env).then(() => {
      this.#step = { state: "installing" };
      // The app knows the place of the file. It never gets a path from here.
      process.stdout.write('@tantalar {"status":"update"}\n');
    }).catch((error: Error) => this.finish(error.message));
  }

  protected step(): Step | null {
    const error = this.#error();
    return error ? this.finish(error) : this.#step;
  }

  #error(): string | null { return readText(join(this.folder, "error.txt"))?.trim() || null; }
}

class LinuxInstaller extends Installer {
  protected fileName(): string { return `tantalar-linux-${process.arch}.tar.gz`; }

  /** The helper writes its status here. The service unit gives the place. */
  get #status(): string | undefined { return this.env["TANTALAR_UPDATE_STATUS"]; }

  protected async blockedHere(): Promise<string | null> {
    if (!this.#status) return "This install has no update service. Run the install command again to update.";
    const user = this.#status.startsWith("/run/tantalar-update/") ? [] : ["--user"];
    const state = await new Promise<string>((done) => {
      execFile("systemctl", [...user, "is-active", "tantalar-update.path"], { timeout: 5_000 }, (_error, output) => done(String(output).trim()));
    });
    // No answer: this system does not let a service ask. Then `step` finds a missing service.
    return state === "" || state === "active" ? null : "The update service is turned off on this computer. Run the install command again to update.";
  }

  protected override statusTime(): number { return statSync(this.#status ?? "", { throwIfNoEntry: false })?.mtimeMs ?? 0; }

  protected begin(): void {
    // The helper reads only the time of this file.
    writeFileSync(join(this.folder, "request"), new Date().toISOString(), { mode: 0o600 });
  }

  protected step(): Step | null {
    const { at, seen } = this.started!;
    const read = () => (this.statusTime() === seen ? null : readJson<{ state?: string; percent?: number; error?: string; pid?: number }>(this.#status!));
    let status = read();
    if (!status) return Date.now() - Date.parse(at) > 30_000 ? this.finish("The update service did not answer. Run the install command again to update.") : { state: "downloading", percent: 0 };
    // The helper always writes a reason before it ends, unless something stopped it.
    if (status.state !== "failed" && !isRunning(Number(status.pid))) {
      status = read();
      if (status?.state !== "failed") return this.finish(UNFINISHED);
    }
    if (status.state === "failed") return this.finish(String(status.error ?? UNFINISHED));
    return status.state === "installing" ? { state: "installing" } : { state: "downloading", percent: Number(status.percent) || 0 };
  }
}

function isRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // EPERM: it runs as another user.
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// The host owns the status file. The only writable endpoint is a named pipe.
class DockerInstaller implements UpdateInstaller {
  #pending: { version: string; at: number } | null = null;
  constructor(private readonly folder: string, private readonly database: string | undefined) {}

  #status() {
    const path = join(this.folder, "status.json");
    const status = readJson<{ state: string; version: string; at: string }>(path);
    if (!status || !Number.isFinite(Date.parse(status.at))) return null;
    const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    return age < (status.state === "installing" ? 30 * 60_000 : 30_000) ? status : null;
  }

  async blocked(release?: Release) {
    if (release && !release.imageDigest) return "This release has no signed Docker image.";
    if (this.database !== "/sqlite/tantalar.db") return "The Docker update service needs a separate SQLite folder at /sqlite.";
    const status = this.#status();
    if (!status) return "The Docker update service is offline.";
    if (status.state === "recovery") return "The update service could not stop Tantalar. Check the service log before recovery.";
    return null;
  }

  async start(release: Release) {
    const reason = await this.blocked(release);
    if (reason) throw new UpdateError(reason);
    if (this.progress()) throw new UpdateError("An update already runs.");
    try {
      const fd = openSync(join(this.folder, "request"), constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (!fstatSync(fd).isFIFO()) throw new UpdateError("Expected the update service pipe.");
        writeSync(fd, release.version + "\n");
      } finally { closeSync(fd); }
      this.#pending = { version: release.version, at: Date.now() };
    } catch { throw new UpdateError("The Docker update service did not accept the request."); }
  }

  progress(): UpdateProgress | null {
    const status = this.#status();
    if (status?.state === "installing" && isVersion(status.version)) {
      this.#pending = null;
      return { state: "installing", version: status.version };
    }
    if (this.#pending && Date.now() - this.#pending.at < 10_000 && !(status?.version === this.#pending.version && Date.parse(status.at) >= this.#pending.at)) {
      return { state: "installing", version: this.#pending.version };
    }
    this.#pending = null;
    return null;
  }

  lastResult(): UpdateResult | null {
    const status = this.#status();
    if (!status || !isVersion(status.version) || this.progress()) return null;
    const installed = status.state === "installed";
    return { version: status.version, installed, at: status.at, error: installed ? null : "The Docker update failed. Check the update service log." };
  }
}
