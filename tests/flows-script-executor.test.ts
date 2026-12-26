/**
 * Negative security suite for the opt-in `action.script` executor:
 * fail-closed policy, directory confinement, no shell, least-privilege env,
 * SIGTERM -> SIGKILL cleanup, output caps and redaction.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes } from "@tantalar/contracts";
import type { FlowsPolicy } from "@tantalar/config";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { FlowStore, parseFlowInput } from "../apps/server/src/flows.js";
import { FlowEngine, type FlowActionContext, type FlowScriptRequest } from "../apps/server/src/flow-engine.js";
import { FLOW_SCRIPT_PATH, listFlowScripts, SandboxedScriptExecutor } from "../apps/server/src/flow-script.js";

let root: string;
let dir: string;
let outside: string;

const HOST_ENV = {
  PATH: "/home/attacker/bin:/usr/bin",
  LANG: "C.UTF-8",
  TANTALAR_SECRET_TMDB_API_KEY: "tmdb-secret-abcdef",
  DATABASE_URL: "postgres://user:dbpass@db/tantalar",
  NODE_OPTIONS: "--require /tmp/evil.js",
  NODE_PATH: "/tmp/evil",
  HOME: "/root",
} satisfies NodeJS.ProcessEnv;

const enabled = (): FlowsPolicy => ({ http: { allowHosts: [] }, scripts: { enabled: true, dir } });

async function script(name: string, body: string, mode = 0o755) {
  const file = join(dir, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, mode);
  return file;
}

function context(signal: AbortSignal = new AbortController().signal): FlowActionContext {
  return {
    flowId: "flow-9", runId: "run-9", stepId: "run", correlationId: "corr-9", causationId: null, flowChain: [], signal,
    emit: async () => { throw new Error("not used"); },
    eventContext: { correlationId: "corr-9", metadata: {} },
  };
}

const req = (scriptName: string, args: string[] = [], timeoutMs = 5000): FlowScriptRequest => ({ scriptName, args, timeoutMs });
const executor = (policy: FlowsPolicy = enabled()) => new SandboxedScriptExecutor({ policy, env: HOST_ENV });

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-flow-scripts-"));
  dir = join(root, "scripts");
  outside = join(root, "outside");
  await mkdir(dir);
  await mkdir(outside);
  await script("echo-args.sh", 'for a in "$@"; do printf "%s\\n" "$a"; done');
  await script("env.sh", "exec /usr/bin/env");
  await script("fail.sh", 'echo "boom with password=hunter2" >&2\nexit 3');
  await script("noisy.sh", "head -c 1048576 /dev/zero | tr '\\0' 'a'\necho tmdb-secret-abcdef >&2\nhead -c 1048576 /dev/zero >&2");
  await script("leak.sh", "echo tmdb-secret-abcdef; echo dbpass-free; echo 'postgres://user:dbpass@db/tantalar'");
  await script("hang.sh", 'trap "" TERM\nsleep 30 &\necho $! > "$1"\nwhile :; do sleep 1; done');
  await script("plain.sh", "echo plain", 0o644);
  await script("setsid.sh", 'setsid sleep 30 &\necho $! > "$1"\nsleep 0.3\necho started');
  await script("touch.sh", 'touch "$1"');
  await script("benign.sh", 'echo "true 3600 /config/key.pem 12345678"');
  await writeFile(join(outside, "evil.sh"), "#!/bin/sh\necho EVIL\n", { mode: 0o755 });
  await symlink(join(outside, "evil.sh"), join(dir, "link-out.sh"));
  await symlink(join(dir, "echo-args.sh"), join(dir, "link-in.sh"));
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "sub", "inner.sh"), "#!/bin/sh\necho inner\n", { mode: 0o755 });
  execFileSync("mkfifo", [join(dir, "pipe.sh")]);
});

afterAll(async () => { await rm(root, { recursive: true, force: true }); });

describe("fail closed and confinement", () => {
  it("fails closed when scripts are disabled, and the catalog lists nothing", async () => {
    const off: FlowsPolicy = { http: { allowHosts: [] }, scripts: { enabled: false, dir } };
    await expect(executor(off).execute(req("echo-args.sh"), context())).rejects.toThrow(/^policy_denied: custom scripts are disabled/);
    expect(await listFlowScripts(off)).toEqual([]);
  });

  it("fails closed when the scripts directory does not exist", async () => {
    const missing: FlowsPolicy = { http: { allowHosts: [] }, scripts: { enabled: true, dir: join(root, "nope") } };
    await expect(executor(missing).execute(req("echo-args.sh"), context())).rejects.toThrow(/^policy_denied: flows\.scripts\.dir/);
    expect(await listFlowScripts(missing)).toEqual([]);
  });

  it.each([
    ["link-out.sh", /symbolic link/],
    ["link-in.sh", /symbolic link/],
    ["sub", /not a regular file/],
    ["pipe.sh", /not a regular file/],
    ["../outside/evil.sh", /plain file name/],
    ["..", /plain file name/],
    ["sub/inner.sh", /plain file name/],
    ["sub\\inner.sh", /plain file name/],
    ["-rf", /plain file name/],
    ["missing.sh", /^script_not_found/],
  ])("refuses %s", async (name, pattern) => {
    await expect(executor().execute(req(name), context())).rejects.toThrow(pattern);
  });

  it("reports a non-executable regular file clearly without changing it", async () => {
    await expect(executor().execute(req("plain.sh"), context())).rejects.toThrow(/^script_not_executable: .*EACCES/);
  });

  it("lists only safe regular files for the catalog picker", async () => {
    expect(await listFlowScripts(enabled())).toEqual(["benign.sh", "echo-args.sh", "env.sh", "fail.sh", "hang.sh", "leak.sh", "noisy.sh", "plain.sh", "setsid.sh", "touch.sh"]);
  });
});

describe("no shell", () => {
  it("passes shell metacharacters as literal argv entries", async () => {
    const marker = join(root, "PWNED");
    const args = [`; touch ${marker}`, "$(id)", "`whoami`", "a | cat /etc/passwd", "$HOME", "x && echo PWNED", "'quoted'"];
    const output = await executor().execute(req("echo-args.sh", args), context());
    expect(String(output["stdout"]).split("\n").slice(0, -1)).toEqual(args);
    expect(existsSync(marker)).toBe(false);
    expect(output).toMatchObject({ exitCode: 0, stdoutTruncated: false });
  });
});

describe("least-privilege environment", () => {
  it("passes only allowlisted variables", async () => {
    const output = await executor().execute(req("env.sh"), context());
    const env = Object.fromEntries(String(output["stdout"]).trim().split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    // /bin/sh itself adds PWD (and some shells OLDPWD/SHLVL); nothing else may appear.
    const shellAdded = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
    expect(Object.keys(env).filter(name => !shellAdded.has(name)).sort()).toEqual(["LANG", "PATH", "TANTALAR_CORRELATION_ID", "TANTALAR_FLOW_ID", "TANTALAR_RUN_ID"]);
    expect(env).toMatchObject({ PATH: FLOW_SCRIPT_PATH, LANG: "C.UTF-8", TANTALAR_FLOW_ID: "flow-9", TANTALAR_RUN_ID: "run-9", TANTALAR_CORRELATION_ID: "corr-9" });
    for (const name of ["TANTALAR_SECRET_TMDB_API_KEY", "DATABASE_URL", "NODE_OPTIONS", "NODE_PATH", "HOME"]) expect(env).not.toHaveProperty(name);
  });
});

describe("exit codes, caps and redaction", () => {
  it("fails a non-zero exit with the exit code and redacted stderr", async () => {
    const error = await executor().execute(req("fail.sh"), context()).catch(e => e as Error);
    expect(error.message).toMatch(/^script_failed: exit code 3; stderr: boom with password=\[redacted\]/);
    expect(error.message).not.toContain("hunter2");
  });

  it("caps 1 MB of stdout and stderr at 8 KB each and redacts host secrets", async () => {
    const started = Date.now();
    const output = await executor().execute(req("noisy.sh"), context());
    expect(Date.now() - started).toBeLessThan(5000);
    expect(String(output["stdout"])).toBe("a".repeat(8192));
    expect(output).toMatchObject({ stdoutTruncated: true, stderrTruncated: true });
    expect(String(output["stderr"]).startsWith("[REDACTED]")).toBe(true);
    expect(JSON.stringify(output)).not.toContain("tmdb-secret-abcdef");
  });

  it("does not redact benign values of credential-like env names", async () => {
    const env = { ...HOST_ENV, FEATURE_TOKEN_CHECK: "true", TOKEN_TTL: "3600", PRIVATE_KEY_PATH: "/config/key.pem", SESSION_TIMEOUT: "12345678" };
    const output = await new SandboxedScriptExecutor({ policy: enabled(), env }).execute(req("benign.sh"), context());
    expect(output["stdout"]).toBe("true 3600 /config/key.pem 12345678\n");
  });

  it("redacts host secret values and credential URLs from stdout", async () => {
    const output = await executor().execute(req("leak.sh"), context());
    const text = JSON.stringify(output);
    expect(text).not.toContain("tmdb-secret-abcdef");
    expect(text).not.toContain("user:dbpass");
    expect(String(output["stdout"])).toContain("dbpass-free");
  });
});

describe("timeouts and process cleanup", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it("kills a script that ignores SIGTERM with SIGKILL within timeout + 2 s, and leaves no orphan", async () => {
    const pidFile = join(root, "hang.pid");
    const started = Date.now();
    await expect(executor().execute(req("hang.sh", [pidFile], 1000), context())).rejects.toThrow(/^timeout: the script ran longer than 1000 ms/);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1000);
    expect(elapsed).toBeLessThan(1000 + 2000 + 1000);
    const child = Number((await readFile(pidFile, "utf8")).trim());
    expect(child).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(alive(child)).toBe(false);
  }, 10_000);

  it("still times out when a setsid child holds the output pipes after the script exits", async () => {
    const pidFile = join(root, "setsid.pid");
    const started = Date.now();
    try {
      await expect(executor().execute(req("setsid.sh", [pidFile], 1000), context())).rejects.toThrow(/^timeout: /);
      expect(Date.now() - started).toBeLessThan(2500);
    } finally {
      const pid = Number((await readFile(pidFile, "utf8").catch(() => "0")).trim());
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    }
  }, 10_000);

  it("does not start the script when the run is cancelled during the file checks", async () => {
    const marker = join(root, "TOUCHED");
    const controller = new AbortController();
    const pending = executor().execute(req("touch.sh", [marker]), context(controller.signal));
    controller.abort(new Error("shutdown"));
    await expect(pending).rejects.toThrow(/^aborted: /);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(existsSync(marker)).toBe(false);
  });

  it("stops the script when the flow run is cancelled", async () => {
    const pidFile = join(root, "hang2.pid");
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("shutdown")), 300);
    await expect(executor().execute(req("hang.sh", [pidFile], 30000), context(controller.signal))).rejects.toThrow(/^aborted: /);
    const child = Number((await readFile(pidFile, "utf8")).trim());
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(alive(child)).toBe(false);
  }, 10_000);
});

describe("end to end through FlowEngine", () => {
  let db: Kysely<Db> | undefined;
  let engine: FlowEngine | undefined;

  afterAll(async () => {
    await engine?.stop().catch(() => undefined);
    await db?.destroy();
  });

  it("renders event values into argv without a shell", async () => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(root, "test.db") });
    await migrate(db);
    const bus = new EventBus(db);
    const policy = enabled();
    engine = new FlowEngine({ db, bus, policy, actions: {} as never, script: executor(policy), log: { warn: () => undefined } });
    await engine.start();
    const store = new FlowStore(db, bus, policy);
    const flow = await store.create(parseFlowInput({
      name: "Script", enabled: true,
      definition: {
        schemaVersion: 1,
        trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
        steps: [{ stepId: "run", type: "action.script", params: { scriptName: "echo-args.sh", args: ["{{event.payload.title}}", "fixed"], timeoutMs: 5000 } }],
      },
    }), { userId: "u", username: "admin" });
    await engine.idle();
    await bus.publish({ type: EventTypes.ImportCompleted, producer: "test", payload: { title: "$(touch PWNED); `id`" } });
    await engine.idle();
    const [run] = (await store.runs(flow.id)).runs;
    expect(run).toMatchObject({ status: "succeeded" });
    expect(run!.steps[1]!.output).toMatchObject({ exitCode: 0, stdout: "$(touch PWNED); `id`\nfixed\n" });
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
  });
});
