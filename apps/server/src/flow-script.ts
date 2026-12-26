/**
 * Opt-in sandboxed executor for `action.script`.
 *
 * - Fails closed unless `flows.scripts.enabled` is true and `flows.scripts.dir`
 *   is a real directory.
 * - The script must be a regular file (never a symlink, FIFO, socket,
 *   directory or device) directly inside the real scripts directory.
 * - No shell: `spawn(file, argv, { shell: false })`. Rendered arguments stay
 *   literal `argv` strings.
 * - The environment is built from an explicit allowlist; `process.env` is
 *   never inherited.
 * - The child runs in its own process group. On timeout or abort the group
 *   gets SIGTERM, then SIGKILL after a grace period. When the script exits,
 *   any process left in its group is killed, so nothing is orphaned.
 * - stdout and stderr are capped; output is redacted before it is stored.
 */
import { spawn } from "node:child_process";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeScriptName } from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import type { FlowActionContext, FlowScriptRequest, ScriptActionExecutor } from "./flow-engine.js";
import { redactFlowSecrets } from "./flow-http.js";

export const FLOW_SCRIPT_LIMITS = {
  maxOutputBytes: 8 * 1024,
  killGraceMs: 2000,
  maxListedScripts: 200,
} as const;

/** Fixed search path; an inherited PATH could name writable directories. */
export const FLOW_SCRIPT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Host environment names whose values are always redacted from script output. */
const SECRET_ENV_RE = /^(TANTALAR_SECRET_|TANTALAR_FLOW_SECRET_)|^DATABASE_URL$/;
/** Other names that suggest a credential; their values are redacted only when they look like one. */
const SENSITIVE_ENV_RE = /SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE|CREDENTIAL|_DSN$/i;
/** Values that are not credentials: booleans, numbers and paths (`FEATURE_TOKEN_CHECK=true`, `PRIVATE_KEY_PATH=/config/key.pem`). */
const BENIGN_VALUE_RE = /^(?:true|false|yes|no|on|off|enabled|disabled|\d+(?:\.\d+)?|[.~]?\/\S*)$/i;

export interface ScriptExecutorOptions {
  policy: FlowsPolicy;
  env?: NodeJS.ProcessEnv;
  limits?: Partial<{ maxOutputBytes: number; killGraceMs: number }>;
}

class FlowScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowScriptError";
  }
}

const fail = (message: string): never => {
  throw new FlowScriptError(message);
};

/** Real path of the scripts directory, or null when scripts are off or the directory is missing. */
async function scriptsDir(policy: FlowsPolicy): Promise<string | null> {
  if (policy.scripts.enabled !== true || !policy.scripts.dir) return null;
  try {
    const real = await realpath(policy.scripts.dir);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Safe script names in the scripts directory for the catalog picker. Only
 * regular files (no symlinks). Never touches the filesystem when scripts
 * are disabled.
 */
export async function listFlowScripts(policy: FlowsPolicy): Promise<string[]> {
  if (policy.scripts.enabled !== true) return [];
  const dir = await scriptsDir(policy);
  if (!dir) return [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(entry => entry.isFile() && isSafeScriptName(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, FLOW_SCRIPT_LIMITS.maxListedScripts);
  } catch {
    return [];
  }
}

/** Resolve a script name to a confined regular file, or throw a clear error. */
export async function resolveFlowScript(policy: FlowsPolicy, scriptName: string): Promise<{ dir: string; file: string }> {
  if (policy.scripts.enabled !== true) fail("policy_denied: custom scripts are disabled: set flows.scripts.enabled on the server");
  if (!isSafeScriptName(scriptName)) fail("invalid_script: the script name must be a plain file name");
  const dir = await scriptsDir(policy);
  if (!dir) return fail("policy_denied: flows.scripts.dir does not exist or is not a directory");
  const candidate = join(dir, scriptName);
  let info;
  try {
    info = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") fail(`script_not_found: '${scriptName}' is not in the scripts directory`);
    throw error;
  }
  if (info.isSymbolicLink()) fail(`invalid_script: '${scriptName}' is a symbolic link; symbolic links are refused`);
  if (!info.isFile()) fail(`invalid_script: '${scriptName}' is not a regular file`);
  const real = await realpath(candidate);
  if (dirname(real) !== dir) fail(`invalid_script: '${scriptName}' is not directly inside the scripts directory`);
  return { dir, file: real };
}

interface Capture {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function capture(limit: number): { state: Capture; push(chunk: Buffer): void } {
  const state: Capture = { chunks: [], bytes: 0, truncated: false };
  return {
    state,
    push(chunk: Buffer) {
      const room = limit - state.bytes;
      if (room <= 0) {
        state.truncated = true;
        return;
      }
      // Keep only what fits; the rest is read and discarded so the pipe never blocks.
      if (chunk.length > room) state.truncated = true;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      state.chunks.push(kept);
      state.bytes += kept.length;
    },
  };
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

export class SandboxedScriptExecutor implements ScriptActionExecutor {
  readonly #policy: FlowsPolicy;
  readonly #env: NodeJS.ProcessEnv;
  readonly #limits: { maxOutputBytes: number; killGraceMs: number };

  constructor(options: ScriptExecutorOptions) {
    this.#policy = options.policy;
    this.#env = options.env ?? process.env;
    this.#limits = { maxOutputBytes: FLOW_SCRIPT_LIMITS.maxOutputBytes, killGraceMs: FLOW_SCRIPT_LIMITS.killGraceMs, ...options.limits };
  }

  /** Least-privilege environment: an explicit allowlist, never `process.env`. */
  environment(ctx: Pick<FlowActionContext, "flowId" | "runId" | "correlationId">): Record<string, string> {
    const env: Record<string, string> = { PATH: FLOW_SCRIPT_PATH };
    for (const name of ["LANG", "LC_ALL"]) {
      const value = this.#env[name];
      if (value !== undefined && /^[A-Za-z0-9_.@-]{1,64}$/.test(value)) env[name] = value;
    }
    env["TANTALAR_FLOW_ID"] = ctx.flowId;
    env["TANTALAR_RUN_ID"] = ctx.runId;
    env["TANTALAR_CORRELATION_ID"] = ctx.correlationId;
    return env;
  }

  /** Host secret values that must never appear in stored output. */
  #sensitiveValues(): string[] {
    const values: string[] = [];
    for (const [name, value] of Object.entries(this.#env)) {
      if (typeof value !== "string") continue;
      if (SECRET_ENV_RE.test(name) ? value.length >= 4 : SENSITIVE_ENV_RE.test(name) && value.length >= 8 && !BENIGN_VALUE_RE.test(value)) values.push(value);
    }
    return values;
  }

  #clean(text: string): string {
    return safeJobErrorText(redactFlowSecrets(text, this.#sensitiveValues()));
  }

  async execute(request: FlowScriptRequest, ctx: FlowActionContext): Promise<Record<string, unknown>> {
    if (ctx.signal.aborted) fail("aborted: the flow run was cancelled");
    const { dir, file } = await resolveFlowScript(this.#policy, request.scriptName);
    // The run can be cancelled while the file checks wait.
    if (ctx.signal.aborted) fail("aborted: the flow run was cancelled");
    if (!Array.isArray(request.args) || request.args.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
      fail("invalid_script: arguments must be strings without NUL");
    }
    const started = Date.now();
    const out = capture(this.#limits.maxOutputBytes);
    const err = capture(this.#limits.maxOutputBytes);
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stopped: "timeout" | "aborted" | null; spawnError?: NodeJS.ErrnoException }>(resolve => {
      let stopped: "timeout" | "aborted" | null = null;
      let killTimer: NodeJS.Timeout | undefined;
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const child = spawn(file, request.args, {
        cwd: dir,
        env: this.environment(ctx),
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let finished = false;
      // Stop waiting for output; a process outside the group (setsid) can hold the pipes open.
      const release = () => {
        child.stdout!.destroy();
        child.stderr!.destroy();
        done(exit!);
      };
      const stop = (reason: "timeout" | "aborted") => {
        if (stopped || finished) return;
        stopped = reason;
        // After exit, the group was already killed; send no signal to a reusable id.
        if (exit) return release();
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), this.#limits.killGraceMs);
      };
      const timer = setTimeout(() => stop("timeout"), request.timeoutMs);
      const onAbort = () => stop("aborted");
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
      const done = (value: { code: number | null; signal: NodeJS.Signals | null; spawnError?: NodeJS.ErrnoException }) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve({ ...value, stopped });
      };
      child.once("error", error => {
        // Spawn failed (for example EACCES); no process exists.
        if (!exit) done({ code: null, signal: null, spawnError: error as NodeJS.ErrnoException });
      });
      child.once("exit", (code, signal) => {
        exit = { code, signal };
        if (killTimer) clearTimeout(killTimer);
        // Leave nothing behind: background children of the script share its group.
        killGroup(child.pid, "SIGKILL");
        // A stopped script that left its pipes open must not hold the step past the timeout.
        if (stopped) release();
      });
      child.once("close", () => done(exit ?? { code: null, signal: null }));
    });
    const durationMs = Date.now() - started;
    if (result.spawnError) {
      const code = result.spawnError.code ?? "error";
      if (code === "EACCES") fail(`script_not_executable: '${request.scriptName}' cannot be run (EACCES); make it executable`);
      fail(`script_failed: '${request.scriptName}' could not start (${code})`);
    }
    const stdout = this.#clean(Buffer.concat(out.state.chunks).toString("utf8"));
    const stderr = this.#clean(Buffer.concat(err.state.chunks).toString("utf8"));
    if (result.stopped === "aborted") fail("aborted: the flow run was cancelled; the script was stopped");
    if (result.stopped === "timeout") fail(`timeout: the script ran longer than ${request.timeoutMs} ms and was stopped`);
    if (result.code !== 0) {
      const summary = stderr.trim().slice(-300);
      fail(result.code === null
        ? `script_failed: the script was killed by ${result.signal ?? "a signal"}${summary ? `; stderr: ${summary}` : ""}`
        : `script_failed: exit code ${result.code}${summary ? `; stderr: ${summary}` : ""}`);
    }
    return {
      exitCode: 0,
      durationMs,
      stdout,
      stderr,
      stdoutTruncated: out.state.truncated,
      stderrTruncated: err.state.truncated,
    };
  }
}

/** The `safeJobError` redaction rules (URLs and `key=value` credentials), without its 500-character cut. */
function safeJobErrorText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s]+/gi, "[provider URL]")
    .replace(/((?:password|token|secret|api[-_]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi, "$1[redacted]");
}
