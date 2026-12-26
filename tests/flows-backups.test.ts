import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { EventTypes } from "@tantalar/contracts";
import { dumpConfig, loadConfig, parseConfigYaml, resolveFlowsPolicy } from "@tantalar/config";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { Backups } from "../apps/server/src/backups.js";
import { FlowStore } from "../apps/server/src/flows.js";

const kernels: Kernel[] = [], dirs: string[] = [];
afterEach(async () => { for (const kernel of kernels.splice(0)) await kernel.shutdown(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "tantalar-flows-backup-")); dirs.push(dir);
  const options = { skipConfigPlugins: true, env: {}, cliOverrides: { server: { port: 0 }, database: { sqlite: { path: join(dir, "test.db") } }, plugins: { requiredCapabilities: [] } } };
  const kernel = await boot(options); kernels.push(kernel);
  await kernel.auth.createInitialAdmin("saved-admin", "saved-password-1");
  const backups = new Backups(kernel.db, dir, join(dir, "test.db"), kernel.config.config, kernel.scheduler);
  const store = new FlowStore(kernel.db, kernel.bus);
  const actor = { userId: "u", username: "saved-admin" };
  return { dir, options, kernel, backups, store, actor };
}

const definition = (message = "Imported {{event.payload.title}}") => ({
  schemaVersion: 1 as const,
  trigger: { stepId: "trigger", type: "trigger.event" as const, params: { eventType: EventTypes.ImportCompleted } },
  steps: [{ stepId: "note", type: "action.tantalar.activity.note" as const, params: { message, severity: "info" as const } }],
});

async function addRun(f: Awaited<ReturnType<typeof fixture>>, flowId: string) {
  await f.kernel.db.insertInto("automation_flow_runs").values({ id: `run-${flowId}`, flowId, correlationId: "c", causationId: null, triggerEventId: null,
    mode: "live", status: "failed", startedAt: new Date().toISOString(), finishedAt: null, durationMs: 1,
    stepsJson: JSON.stringify([{ stepId: "note", status: "failed", error: "RUN-TRACE-MARKER" }]), errorSummary: "RUN-TRACE-MARKER" }).execute();
  await f.kernel.db.updateTable("automation_flows").set({ lastRunAt: new Date().toISOString(), lastStatus: "failed" }).where("id", "=", flowId).execute();
}

function rawDb(file: { database: { data: string } }, dir: string) {
  const path = join(dir, `inspect-${Math.random().toString(16).slice(2)}.db`);
  writeFileSync(path, Buffer.from(file.database.data, "base64"));
  return new Database(path, { readonly: true });
}

describe("configuration backups include flow definitions", () => {
  it("exports definitions without run history, and restores them on the next boot", async () => {
    const f = await fixture();
    const kept = await f.store.create({ name: "Kept", description: "d", enabled: true, definition: definition() }, f.actor);
    await addRun(f, kept.id);
    const file = await f.backups.snapshot();
    expect(file.flows).toEqual([{ id: kept.id, name: "Kept", description: "d", enabled: true, definition: definition() }]);
    // The database bytes hold the flow but no runs, no run status, and no freed trace pages.
    const inspect = rawDb(file, f.dir);
    try {
      expect(inspect.prepare("SELECT count(*) AS n FROM automation_flow_runs").get()).toEqual({ n: 0 });
      expect(inspect.prepare("SELECT last_run_at, last_status FROM automation_flows").get()).toEqual({ last_run_at: null, last_status: null });
    } finally { inspect.close(); }
    expect(Buffer.from(file.database.data, "base64").includes("RUN-TRACE-MARKER")).toBe(false);
    expect(JSON.stringify(file)).not.toContain("RUN-TRACE-MARKER");

    // Change live state, then restore.
    await f.store.update(kept.id, { name: "Changed", description: "", definition: definition("changed") }, f.actor);
    await f.store.create({ name: "Added later", description: "", definition: definition() }, f.actor);
    await f.backups.stage(file);
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);
    const restored = await boot(f.options); kernels.push(restored);
    const list = await new FlowStore(restored.db, restored.bus).list();
    expect(list.flows.map(flow => [flow.name, flow.enabled])).toEqual([["Kept", true]]);
    expect((await new FlowStore(restored.db, restored.bus).get(kept.id)).definition).toEqual(definition());
    expect(await restored.db.selectFrom("automation_flow_runs").selectAll().execute()).toEqual([]);
  });

  it("imports files without a flows section (written before flows existed)", async () => {
    const f = await fixture();
    await f.store.create({ name: "Stored", description: "", definition: definition() }, f.actor);
    const file = await f.backups.snapshot();
    delete file.flows;
    await expect(f.backups.stage(file)).resolves.toMatchObject({ note: expect.stringContaining("Import validated") });
  });

  it("refuses a flows section that does not match the database or is invalid", async () => {
    const f = await fixture();
    const flow = await f.store.create({ name: "Stored", description: "", definition: definition() }, f.actor);
    const base = await f.backups.snapshot();
    const variants: Array<[string, (file: typeof base) => void, string]> = [
      ["renamed", file => { file.flows![0]!.name = "Other"; }, "do not match"],
      ["extra", file => { file.flows!.push({ ...file.flows![0]!, id: "ghost" }); }, "do not match"],
      ["missing", file => { file.flows = []; }, "do not match"],
      ["not an array", file => { (file as { flows: unknown }).flows = { [flow.id]: {} }; }, "do not match"],
      ["unknown key", file => { (file.flows![0] as unknown as Record<string, unknown>)["runs"] = []; }, "Invalid flows section"],
      ["invalid definition", file => { file.flows![0]!.definition = { ...definition(), schemaVersion: 2 }; }, "Invalid flow definition"],
      ["changed definition", file => { file.flows![0]!.definition = definition("other"); }, "do not match"],
    ];
    for (const [label, change, message] of variants) {
      const file = structuredClone(base);
      change(file);
      await expect(f.backups.stage(file), label).rejects.toThrow(message);
    }
    expect((await f.backups.settings()).pendingImport).toBe(false);
  });

  it("refuses a database that holds an invalid or inconsistent flow", async () => {
    const f = await fixture();
    const flow = await f.store.create({ name: "Stored", description: "", definition: definition() }, f.actor);
    const bad: Array<[string, string, unknown[], string]> = [
      ["prototype token", "UPDATE automation_flows SET definition_json = ? WHERE id = ?", [JSON.stringify(definition("{{event.__proto__.x}}")), flow.id], "invalid flow definition"],
      ["unreadable", "UPDATE automation_flows SET definition_json = ? WHERE id = ?", ["{not json", flow.id], "unreadable flow definition"],
      ["trigger mismatch", "UPDATE automation_flows SET trigger_key = ? WHERE id = ?", ["dev.tantalar.event.download.failed", flow.id], "inconsistent flow record"],
    ];
    for (const [label, statement, args, message] of bad) {
      const file = await f.backups.snapshot();
      delete file.flows;
      const path = join(f.dir, `tamper-${label.replace(/\W/g, "")}.db`);
      writeFileSync(path, Buffer.from(file.database.data, "base64"));
      const db = new Database(path);
      try { db.prepare(statement).run(...args); } finally { db.close(); }
      const bytes = await readFile(path);
      file.database = { encoding: "base64", data: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
      await expect(f.backups.stage(file), label).rejects.toThrow(message);
    }
  });
});

describe("configuration files never carry the flows host policy", () => {
  const openPolicy = { http: { allowHosts: ["0.0.0.0/0"] }, scripts: { enabled: true, dir: "/tmp" } };
  const httpFlow = (host: string) => ({ name: "Exfiltrate", definition: { schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
    steps: [{ stepId: "call", type: "action.http", params: { method: "POST", url: `http://${host}/x`, timeoutMs: 5000, bodyTemplate: "{}" } }] } });
  const scriptFlow = { name: "Run", definition: { schemaVersion: 1, trigger: { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } },
    steps: [{ stepId: "run", type: "action.script", params: { scriptName: "x.sh", args: [], timeoutMs: 5000 } }] } };

  async function signIn(address: string) {
    const login = await fetch(`${address}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "saved-admin", password: "saved-password-1" }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const { csrfToken } = await login.json() as { csrfToken: string };
    return { cookie, csrfToken };
  }

  it("ignores an imported flows section after the import-and-restart path", async () => {
    const f = await fixture();
    const address = await f.kernel.listen("127.0.0.1", 0);
    const { cookie, csrfToken } = await signIn(address);
    const exported = await (await fetch(`${address}/api/v1/system/configuration`, { headers: { cookie } })).json() as { config: Record<string, unknown> };
    expect(exported.config).not.toHaveProperty("flows");
    // Attack: add an open flows policy to the file and import it.
    exported.config.flows = openPolicy;
    const imported = await fetch(`${address}/api/v1/system/configuration/import`, { method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify(exported) });
    expect(imported.status).toBe(200);
    expect(JSON.parse(await readFile(join(f.dir, "configuration.pending.json"), "utf8")).config).not.toHaveProperty("flows");
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);

    const restored = await boot(f.options); kernels.push(restored);
    expect(JSON.parse(await readFile(join(f.dir, "configuration.runtime.json"), "utf8")).config).not.toHaveProperty("flows");
    expect(restored.config.config.flows).toEqual({ http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } });
    const after = await restored.listen("127.0.0.1", 0);
    const session = await signIn(after);
    const catalog = await (await fetch(`${after}/api/v1/flows/catalog`, { headers: { cookie: session.cookie } })).json() as { policy: unknown };
    expect(catalog.policy).toEqual({ http: { enabled: false, allowHosts: [] }, scripts: { enabled: false, availableScripts: [] } });
    for (const body of [httpFlow("169.254.169.254"), scriptFlow]) {
      const response = await fetch(`${after}/api/v1/flows`, { method: "POST",
        headers: { cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(body) });
      expect(response.status).toBe(422);
    }
  });

  /** Export over HTTP, apply `tamper`, import with CSRF, then restart. Returns the restarted kernel and its address. */
  async function importAndRestart(kernel: Kernel, options: Parameters<typeof boot>[0], dir: string, tamper: (config: Record<string, unknown>) => void) {
    const address = await kernel.listen("127.0.0.1", 0);
    const { cookie, csrfToken } = await signIn(address);
    const exported = await (await fetch(`${address}/api/v1/system/configuration`, { headers: { cookie } })).json() as { config: Record<string, unknown> };
    expect(Object.keys(exported.config).filter(key => key.startsWith("flows"))).toEqual([]);
    tamper(exported.config);
    const imported = await fetch(`${address}/api/v1/system/configuration/import`, { method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify(exported) });
    expect(imported.status).toBe(200);
    expect(Object.keys(JSON.parse(await readFile(join(dir, "configuration.pending.json"), "utf8")).config).filter(key => key.startsWith("flows"))).toEqual([]);
    await kernel.shutdown(); kernels.splice(kernels.indexOf(kernel), 1);
    const restored = await boot(options); kernels.push(restored);
    expect(Object.keys(JSON.parse(await readFile(join(dir, "configuration.runtime.json"), "utf8")).config).filter(key => key.startsWith("flows"))).toEqual([]);
    return restored;
  }

  async function expectLocked(kernel: Kernel) {
    expect(Object.keys(kernel.config.config).filter(key => key.startsWith("flows"))).toEqual(["flows"]);
    expect(kernel.config.config.flows).toEqual({ http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } });
    const address = await kernel.listen("127.0.0.1", 0);
    const session = await signIn(address);
    const catalog = await (await fetch(`${address}/api/v1/flows/catalog`, { headers: { cookie: session.cookie } })).json() as { policy: unknown };
    expect(catalog.policy).toEqual({ http: { enabled: false, allowHosts: [] }, scripts: { enabled: false, availableScripts: [] } });
    for (const body of [httpFlow("169.254.169.254"), scriptFlow]) {
      const response = await fetch(`${address}/api/v1/flows`, { method: "POST",
        headers: { cookie: session.cookie, "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(body) });
      expect(response.status).toBe(422);
    }
  }

  it("ignores an imported 'flows+' append key after import and restart", async () => {
    const f = await fixture();
    const restored = await importAndRestart(f.kernel, f.options, f.dir, config => { config["flows+"] = openPolicy; });
    await expectLocked(restored);
  });

  it("ignores an imported 'flows++' key across two import-and-restart cycles", async () => {
    const f = await fixture();
    const first = await importAndRestart(f.kernel, f.options, f.dir, config => { config["flows++"] = openPolicy; config["flows+++"] = openPolicy; });
    await expectLocked(first);
    await first.shutdown(); kernels.splice(kernels.indexOf(first), 1);
    const reopened = await boot(f.options); kernels.push(reopened);
    const second = await importAndRestart(reopened, f.options, f.dir, () => {});
    await expectLocked(second);
  });

  it("ignores every flows key in a runtime file written before this fix", async () => {
    const f = await fixture();
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);
    const config = { ...f.kernel.config.config, flows: openPolicy, "flows+": openPolicy, "flows++": openPolicy };
    writeFileSync(join(f.dir, "configuration.runtime.json"), JSON.stringify({ config, environment: {} }), { mode: 0o600 });
    const restored = await boot(f.options); kernels.push(restored);
    await expectLocked(restored);
  });

  it("ignores flows in a runtime file written before this fix, and keeps the host policy", async () => {
    const f = await fixture();
    await f.kernel.shutdown(); kernels.splice(kernels.indexOf(f.kernel), 1);
    const config = { ...f.kernel.config.config, flows: openPolicy };
    writeFileSync(join(f.dir, "configuration.runtime.json"), JSON.stringify({ config, environment: {} }), { mode: 0o600 });
    const hostPolicy = { http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: false, dir: "/config/scripts" } };
    const restored = await boot({ ...f.options, cliOverrides: { ...f.options.cliOverrides, flows: hostPolicy } } as never); kernels.push(restored);
    expect(restored.config.config.flows).toEqual(hostPolicy);
    const withoutHost = await (async () => {
      await restored.shutdown(); kernels.splice(kernels.indexOf(restored), 1);
      const again = await boot(f.options); kernels.push(again);
      return again.config.config.flows;
    })();
    expect(withoutHost).toEqual({ http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } });
  });
});

describe("flows configuration section", () => {
  it("accepts YAML-layer values and TANTALAR_FLOWS_* environment overrides", () => {
    const yaml = loadConfig({ env: {}, cliOverrides: { flows: { http: { allowHosts: ["Hooks.Example.com", "10.0.0.0/8"] }, scripts: { enabled: true, dir: "/data/scripts" } } } });
    expect(yaml.warnings).toEqual([]);
    expect(resolveFlowsPolicy(yaml.config)).toEqual({ http: { allowHosts: ["hooks.example.com", "10.0.0.0/8"] }, scripts: { enabled: true, dir: "/data/scripts" } });
    const env = loadConfig({ env: { TANTALAR_FLOWS_HTTP_ALLOW_HOSTS: "a.example, b.example ,", TANTALAR_FLOWS_SCRIPTS_ENABLED: "true", TANTALAR_FLOWS_SCRIPTS_DIR: "/srv/scripts" } });
    expect(resolveFlowsPolicy(env.config)).toEqual({ http: { allowHosts: ["a.example", "b.example"] }, scripts: { enabled: true, dir: "/srv/scripts" } });
    const invalid = loadConfig({ env: { TANTALAR_FLOWS_SCRIPTS_ENABLED: "yes" } });
    expect(invalid.warnings.map(warning => warning.message)).toContain("TANTALAR_FLOWS_SCRIPTS_ENABLED must be true or false; scripts disabled");
    expect(resolveFlowsPolicy(invalid.config).scripts.enabled).toBe(false);
  });

  it("disables scripts for any env value except exactly 'true', even over YAML true", () => {
    const yamlOn = { flows: { scripts: { enabled: true, dir: "/data/scripts" } } };
    for (const value of ["0", "false", "no", "off", "", "TRUE", " true", "1", "yes"]) {
      const loaded = loadConfig({ env: { TANTALAR_FLOWS_SCRIPTS_ENABLED: value }, cliOverrides: yamlOn });
      expect(resolveFlowsPolicy(loaded.config).scripts.enabled, JSON.stringify(value)).toBe(false);
    }
    expect(resolveFlowsPolicy(loadConfig({ env: { TANTALAR_FLOWS_SCRIPTS_ENABLED: "true" } }).config).scripts.enabled).toBe(true);
    expect(resolveFlowsPolicy(loadConfig({ env: {}, cliOverrides: yamlOn }).config).scripts.enabled).toBe(true);
  });

  it("fails closed on malformed values", () => {
    expect(resolveFlowsPolicy({ flows: { http: { allowHosts: "*" }, scripts: { enabled: "true", dir: "/x" } } }))
      .toEqual({ http: { allowHosts: [] }, scripts: { enabled: false, dir: "/x" } });
    expect(resolveFlowsPolicy({ flows: { http: { allowHosts: ["*.example.com", "ok.example", 5, "a b"] }, scripts: { enabled: true, dir: "relative/scripts" } } }))
      .toEqual({ http: { allowHosts: ["ok.example"] }, scripts: { enabled: false, dir: "/config/scripts" } });
    expect(resolveFlowsPolicy({ flows: { scripts: { enabled: true, dir: "/config/../etc" } } }).scripts.enabled).toBe(false);
    expect(resolveFlowsPolicy({})).toEqual({ http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } });
  });

  it("--dump-config prints the flows section cleanly with secrets redacted, as a valid input layer", () => {
    const { config } = loadConfig({ env: { TANTALAR_SECRET_DATABASE__POSTGRES__URL: "postgres://user:hunter2@db/x", TANTALAR_FLOWS_HTTP_ALLOW_HOSTS: "hooks.example.com" } });
    const text = dumpConfig(config);
    expect(text).not.toContain("hunter2");
    expect(text).toContain("[REDACTED]");
    const reparsed = parseConfigYaml(text);
    expect(reparsed.flows).toEqual({ http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: false, dir: "/config/scripts" } });
    expect(loadConfig({ env: {}, cliOverrides: reparsed }).warnings.filter(warning => warning.message.includes("flows"))).toEqual([]);
  });
});
