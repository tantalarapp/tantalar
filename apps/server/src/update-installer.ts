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
import type { InstallKind, UpdateProgress, UpdateResult, UpdateStage } from "@tantalar/contracts";
import { INSTALL_KINDS, UPDATE_STAGES } from "@tantalar/contracts";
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

function isUnraidContainer(env: NodeJS.ProcessEnv): boolean {
  if (env["HOST_OS"]?.trim().toLowerCase() === "unraid") return true;
  if (env["UNRAID_VERSION"]?.trim()) return true;
  if (env["TANTALAR_CONTAINER_MANAGER"]?.trim().toLowerCase() === "unraid") return true;
  return false;
}

export function installKind(env: NodeJS.ProcessEnv = process.env): InstallKind {
  const raw = env["TANTALAR_INSTALL"]?.trim().toLowerCase();
  if (raw === "docker") {
    if (!env["TANTALAR_DOCKER_UPDATE"]?.trim()) {
      if (env["KUBERNETES_SERVICE_HOST"]?.trim()) return "kubernetes";
      if (isUnraidContainer(env)) return "unraid";
    }
    return "docker";
  }
  return raw && (INSTALL_KINDS as readonly string[]).includes(raw) ? raw as InstallKind : "source";
}

export function isContainerInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  const kind = installKind(env);
  return kind === "docker" || kind === "unraid" || kind === "kubernetes";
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
    const folder = env["TANTALAR_DOCKER_UPDATE"]?.trim();
    return folder ? new DockerInstaller(folder, options.sqlitePath) : null;
  }
  if (!env["TANTALAR_HOME"] || kind === "source" || kind === "unraid" || kind === "kubernetes") return null;
  return kind === "linux" ? new LinuxInstaller(options, env) : new AppInstaller(options, env, kind);
}

const UNFINISHED = "The update did not finish. Try again.";
const readText = (path: string): string | null => { try { return readFileSync(path, "utf8"); } catch { return null; } };
function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** `seen` is the time of the Linux status file from before this update. */
interface Started { readonly from: string; readonly to: string; readonly at: string; readonly seen: number }
type Step =
  | { readonly state: "downloading"; readonly percent: number; readonly stage?: UpdateStage; readonly detail?: string; readonly log?: readonly string[] }
  | { readonly state: "installing"; readonly stage?: UpdateStage; readonly percent?: number; readonly detail?: string; readonly log?: readonly string[] };

const MAX_LOG_LINES = 40;
const MAX_LOG_LINE_LENGTH = 160;
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/g;

const parseStage = (value: unknown): UpdateStage | undefined =>
  typeof value === "string" && (UPDATE_STAGES as readonly string[]).includes(value) ? value as UpdateStage : undefined;
const parsePercent = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : undefined;
const parseDetail = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, " ").trim().slice(0, 120);
  return text || undefined;
};
const parseIso = (value: unknown): string | undefined =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
const parseLog = (value: unknown): readonly string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const lines: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, " ").trim().slice(0, MAX_LOG_LINE_LENGTH);
    if (clean) lines.push(clean);
  }
  return lines.length > 0 ? lines.slice(-MAX_LOG_LINES) : undefined;
};
const timestampedLine = (message: string): string => `[${new Date().toISOString().slice(11, 19)}] ${message}`;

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
    const resultLog = parseLog(result?.log);
    this.#result = isVersion(result?.version)
      ? { version: result!.version, installed: Boolean(result!.installed), error: result!.error ?? null, at: String(result!.at ?? ""), ...(resultLog ? { log: resultLog } : {}) }
      : null;
    const started = readJson<Started>(join(this.folder, "started.json"));
    this.started = isVersion(started?.to) ? started : null;
    // The version that runs now decides how the update ended.
    if (!this.started) this.#clean();
    else if (compareVersions(this.#version, this.started.to) >= 0) this.finish(null);
  }

  async blocked(release?: Release): Promise<string | null> {
    if (!this.options.sqlitePath) return "Tantalar uses PostgreSQL here and cannot copy that database before an update. Make a backup, then update with the command.";
    const local = await this.blockedHere();
    if (local) return local;
    if (release) {
      const name = this.fileName();
      if (!Object.hasOwn(release.files, name)) {
        return name === "Tantalar-mac.dmg" && Object.keys(release.files).length > 0
          ? "The macOS download for this release is still building. Check again in a few minutes."
          : `Tantalar ${release.version} has no download for this computer.`;
      }
    }
    return null;
  }

  async start(release: Release): Promise<void> {
    if (this.#starting || this.progress()) throw new UpdateError("An update already runs.");
    this.#starting = true;
    try {
      const blocked = await this.blocked(release);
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
    if (!this.started || !step) return null;
    const startedAt = parseIso(this.started.at);
    return { ...step, version: this.started.to, ...(startedAt ? { startedAt } : {}) };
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
  protected finish(error: string | null, log?: readonly string[]): null {
    const cleanLog = parseLog(log);
    this.#result = {
      version: error === null ? this.#version : this.started!.to,
      installed: error === null,
      error,
      at: new Date().toISOString(),
      ...(cleanLog ? { log: cleanLog } : {}),
    };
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
  #log: string[] = [];
  #lastLoggedQuarter = -1;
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
    this.#log = [timestampedLine(`Starting update to ${release.version}`), timestampedLine(`Downloading ${name}`)];
    this.#lastLoggedQuarter = 0;
    this.#step = { state: "downloading", stage: "downloading", percent: 0, log: [...this.#log] };
    downloadReleaseFile(release, name, join(this.folder, name), (percent) => {
      const quarter = Math.floor(percent / 25);
      if (quarter > this.#lastLoggedQuarter && quarter < 4) {
        this.#lastLoggedQuarter = quarter;
        this.#appendLog(`Downloaded ${percent}%`);
      }
      this.#step = { state: "downloading", stage: "downloading", percent, log: [...this.#log] };
    }, this.env).then(() => {
      this.#appendLog("Download verified (100%)");
      this.#appendLog("Handing off to desktop app to back up database and restart");
      this.#step = { state: "installing", stage: "installing", log: [...this.#log] };
      // The app knows the place of the file. It never gets a path from here.
      process.stdout.write('@tantalar {"status":"update"}\n');
    }).catch((error: Error) => {
      this.#appendLog(`Update failed: ${error.message}`);
      this.finish(error.message, this.#log);
    });
  }

  #appendLog(message: string): void {
    this.#log = [...this.#log, timestampedLine(message)].slice(-MAX_LOG_LINES);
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
    const read = () => (this.statusTime() === seen ? null : readJson<{ state?: string; stage?: unknown; percent?: unknown; detail?: unknown; log?: unknown; error?: string; pid?: number }>(this.#status!));
    let status = read();
    if (!status) return Date.now() - Date.parse(at) > 30_000 ? this.finish("The update service did not answer. Run the install command again to update.") : { state: "downloading", stage: "verifying", percent: 0 };
    // The helper always writes a reason before it ends, unless something stopped it.
    if (status.state !== "failed" && !isRunning(Number(status.pid))) {
      status = read();
      if (status?.state !== "failed") return this.finish(UNFINISHED);
    }
    if (status.state === "failed") return this.finish(String(status.error ?? UNFINISHED), parseLog(status.log));
    const stage = parseStage(status.stage);
    const detail = parseDetail(status.detail);
    const log = parseLog(status.log);
    if (status.state === "installing") {
      return { state: "installing", stage: stage ?? "installing", ...(detail ? { detail } : {}), ...(log ? { log } : {}) };
    }
    return {
      state: "downloading",
      stage: stage ?? "downloading",
      percent: parsePercent(status.percent) ?? 0,
      ...(detail ? { detail } : {}),
      ...(log ? { log } : {}),
    };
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
    const status = readJson<{ state: string; version: string; at: string; stage?: unknown; percent?: unknown; detail?: unknown; startedAt?: unknown; log?: unknown }>(path);
    if (!status || !Number.isFinite(Date.parse(status.at))) return null;
    const age = Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    const active = status.state === "installing" || status.state === "downloading";
    return age < (active ? 30 * 60_000 : 30_000) ? status : null;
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
    if ((status?.state === "downloading" || status?.state === "installing") && isVersion(status.version)) {
      this.#pending = null;
      const stage = parseStage(status.stage);
      const percent = parsePercent(status.percent);
      const detail = parseDetail(status.detail);
      const startedAt = parseIso(status.startedAt);
      const log = parseLog(status.log);
      if (status.state === "downloading" || stage === "downloading") {
        return {
          state: "downloading",
          version: status.version,
          percent: percent ?? 0,
          stage: "downloading",
          ...(startedAt ? { startedAt } : {}),
          ...(detail ? { detail } : {}),
          ...(log ? { log } : {}),
        };
      }
      return {
        state: "installing",
        version: status.version,
        ...(stage ? { stage } : {}),
        ...(percent !== undefined ? { percent } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(detail ? { detail } : {}),
        ...(log ? { log } : {}),
      };
    }
    if (this.#pending && Date.now() - this.#pending.at < 10_000 && !(status?.version === this.#pending.version && Date.parse(status.at) >= this.#pending.at)) {
      return {
        state: "installing",
        stage: "verifying",
        version: this.#pending.version,
        startedAt: new Date(this.#pending.at).toISOString(),
        detail: "Starting update service",
        log: [timestampedLine(`Requested update to ${this.#pending.version}`)],
      };
    }
    this.#pending = null;
    return null;
  }

  lastResult(): UpdateResult | null {
    const status = this.#status();
    if (!status || !isVersion(status.version) || this.progress()) return null;
    const installed = status.state === "installed";
    const log = parseLog(status.log);
    return {
      version: status.version,
      installed,
      at: status.at,
      error: installed ? null : "The Docker update failed. Check the update service log.",
      ...(log ? { log } : {}),
    };
  }
}
