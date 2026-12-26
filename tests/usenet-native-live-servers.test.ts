/**
 * Usenet servers saved while the engine works.
 *
 * Adding a server must not stop or restart a long PAR2 repair or a running
 * download. The new server serves later article batches and new downloads,
 * and it stays after a restart. Edits and removals stay blocked while jobs
 * run. A server test and a failed save never change the passwords that the
 * configured servers use.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";

const fixture = vi.hoisted(() => ({
  /** Articles for each server name. A server that is not here has no articles. */
  byServer: new Map<string, Map<string, string>>(),
  /** Every request, as "<server name> <message-id>". */
  requested: [] as string[],
  /** The password that the last transport of each server got, by server name. */
  passwords: new Map<string, string | undefined>(),
  gates: new Map<string, Promise<void>>(),
  repairs: 0,
  repairGate: null as Promise<void> | null,
  openers: [] as Array<() => void>,
}));

vi.mock("../plugins/usenet-native/src/nntp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/nntp.js")>();
  const { MemoryNntpTransport } = await import("../plugins/usenet-native/src/engine.js");
  class FixtureTransport extends MemoryNntpTransport {
    readonly #name: string;
    constructor(server: ConstructorParameters<typeof MemoryNntpTransport>[0]) {
      let articles = fixture.byServer.get(server.name);
      if (!articles) fixture.byServer.set(server.name, articles = new Map());
      super(server, articles);
      this.#name = server.name;
      fixture.passwords.set(server.name, server.password);
    }
    override async article(messageId: string) {
      fixture.requested.push(`${this.#name} ${messageId}`);
      await fixture.gates.get(`${this.#name} ${messageId}`);
      return super.article(messageId);
    }
  }
  return { ...actual, TlsNntpTransport: FixtureTransport };
});

vi.mock("../plugins/usenet-native/src/postprocess.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usenet-native/src/postprocess.js")>();
  class SlowRepairer {
    async repair(_dir: string, targetFiles: readonly string[], signal?: AbortSignal, report?: import("../plugins/usenet-native/src/engine.js").ProgressReport) {
      report?.({ step: "rebuilding", percent: 42.7 });
      fixture.repairs += 1;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("repair aborted")), { once: true });
        if (fixture.repairGate) void fixture.repairGate.then(resolve);
        else resolve();
      });
      return { repaired: true, missingBlocks: 0, recoveredFiles: [...targetFiles], detail: "repaired" };
    }
  }
  return { ...actual, postprocessTools: { par2: "/fixture/par2", archive: null }, Par2FileRepairer: SlowRepairer };
});

import plugin from "../plugins/usenet-native/src/plugin.js";
import { encodeYenc, makeSyntheticNzb, yencBodyFor } from "../plugins/usenet-native/src/fixtures.js";

const CLIENT = "dev.tantalar.capability.download-client";
const ENGINE = "dev.tantalar.capability.usenet.engine";
const SECRET = "dev.tantalar.capability.secret.resolve";
const PRIMARY = {
  id: "primary",
  name: "Primary",
  host: "127.0.0.1",
  port: 563,
  tls: "implicit",
  username: "fixture",
  passwordRef: "usenet:primary",
  priority: 0,
  connections: 2,
};
const BACKUP = { ...PRIMARY, id: "backup", name: "Backup", passwordRef: "usenet:backup", priority: 1 };

interface Status { downloadId: string; state: string; activity?: unknown }
interface Config { ready: boolean; servers: Array<{ id: string; hasPassword: boolean; connections: number }> }

let root: string;
let downloads: string;
let nzbs: string;
let docs: Map<string, unknown>;
let secrets: Map<string, string>;
let logs: string[];
let ctx: Parameters<NonNullable<typeof plugin.mount>>[0];
let mounted = false;

const client = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[CLIENT]!(operation, payload);
const engineCap = (operation: string, payload: Record<string, unknown> = {}) => plugin.handlers[ENGINE]!(operation, payload);
const status = async (downloadId: string) => (await client("status", { downloadId })) as Status;
const config = async () => (await engineCap("configuration-status")) as Config;
const tick = () => new Promise(done => setTimeout(done, 20));

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>(done => { open = done; });
  fixture.openers.push(open);
  return { wait, open };
}

function articlesOf(server: string): Map<string, string> {
  let articles = fixture.byServer.get(server);
  if (!articles) fixture.byServer.set(server, articles = new Map());
  return articles;
}

/** A three-file release whose articles only the named server has. */
function release(name: string, server = "Primary"): void {
  const made = makeSyntheticNzb(nzbs, name, { fileCount: 3, fileBytes: 4 * 1024 });
  for (const [index, fileName] of made.fileNames.entries()) {
    articlesOf(server).set(`<synthetic-${name}-${index + 1}@fixture.invalid>`, yencBodyFor(made.payloads, fileName));
  }
}

/** A video with one missing article and a PAR2 volume: it downloads, then needs a repair. */
function damagedRelease(name: string): void {
  const id = (n: number) => `${name}-${n}@fixture.invalid`;
  articlesOf("Primary").set(`<${id(1)}>`, encodeYenc(randomBytes(1024), `${name}.mkv`, 1, 2));
  articlesOf("Primary").set(`<${id(3)}>`, encodeYenc(randomBytes(512), `${name}.par2`, 1, 1));
  writeFileSync(join(nzbs, `${name}.nzb`), "<nzb>"
    + `<file subject="${name}.mkv (1/2)"><segments>`
    + `<segment bytes="1024" number="1">&lt;${id(1)}&gt;</segment>`
    + `<segment bytes="1024" number="2">&lt;${id(2)}&gt;</segment></segments></file>`
    + `<file subject="${name}.par2 (1/1)"><segments><segment bytes="512" number="1">&lt;${id(3)}&gt;</segment></segments></file>`
    + "</nzb>");
}

async function add(name: string): Promise<Status> {
  return (await client("add", { kind: "nzb", itemKey: `movie:${name}`, title: name, sourceUrl: join(nzbs, `${name}.nzb`) })) as Status;
}

function kick(): void {
  client("advance").catch(() => undefined);
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    kick();
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function mount(): Promise<void> {
  await plugin.mount!(ctx);
  mounted = true;
}
async function unmount(): Promise<void> {
  if (mounted) await plugin.unmount!(ctx);
  mounted = false;
}

function deploy(servers: unknown[]): void {
  process.env.TANTALAR_PLUGIN_CONFIG = JSON.stringify({ downloadRoots: [downloads], servers, maxConcurrent: 2 });
}

function failServerSaves(): () => void {
  const put = ctx.storage.put;
  ctx.storage.put = async (key: string, doc: unknown) => {
    if (key === "server-configuration") throw new Error("storage write failed");
    return put(key, doc);
  };
  return () => { ctx.storage.put = put; };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = mkdtempSync(join(tmpdir(), "tantalar-usenet-live-"));
  downloads = join(root, "downloads");
  nzbs = join(root, "nzb");
  mkdirSync(downloads);
  mkdirSync(nzbs);
  fixture.byServer.clear();
  fixture.requested.length = 0;
  fixture.passwords.clear();
  fixture.gates.clear();
  fixture.repairs = 0;
  fixture.repairGate = null;
  deploy([PRIMARY]);
  docs = new Map();
  secrets = new Map([["usenet:primary", "primary-password"], ["usenet:backup", "backup-password"]]);
  logs = [];
  ctx = {
    pluginId: "dev.tantalar.plugin.usenet-native",
    config: {},
    emit: async () => undefined,
    log: (_level: string, message: string) => void logs.push(message),
    invoke: async (capability: string, _operation: string, payload: Record<string, unknown>) => {
      if (capability === SECRET) {
        const ref = String(payload.ref);
        if (!secrets.has(ref)) throw new Error("secret not found");
        return { value: secrets.get(ref) };
      }
      return { allowDispatch: true, health: "healthy" };
    },
    storage: {
      get: async (key: string) => (docs.has(key) ? { doc: structuredClone(docs.get(key)), updatedAt: new Date().toISOString() } : null),
      put: async (key: string, doc: unknown) => void docs.set(key, structuredClone(doc)),
      delete: async (key: string) => docs.delete(key),
    },
  } as unknown as typeof ctx;
});

afterEach(async () => {
  for (const open of fixture.openers.splice(0)) open();
  fixture.gates.clear();
  await unmount();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  cleanupTempDirectories();
});

describe("usenet-native servers saved while jobs run", () => {
  it("keeps the previous configuration across restart after refusing an invalid environment password", async () => {
    await mount();
    await engineCap("configure", { servers: [PRIMARY] });
    const previous = structuredClone(docs.get("server-configuration"));
    const passwordEnv = "TANTALAR_SECRET_USENET_INVALID_FIXTURE";
    vi.stubEnv(passwordEnv, "invalid\r");
    try {
      const backup = { ...BACKUP, passwordRef: undefined, passwordEnv };
      await expect(engineCap("configure", { servers: [PRIMARY, backup] })).rejects.toThrow(/secret environment value is invalid/);
      expect(docs.get("server-configuration")).toEqual(previous);
      expect((await config()).servers).toMatchObject([{ id: "primary", hasPassword: true }]);
      await unmount();
      await mount();
      expect((await config()).servers).toMatchObject([{ id: "primary", hasPassword: true }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("adds a server during a long PAR2 repair without a restart, and uses it for a new download", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    await mount();
    damagedRelease("Slow");
    const slow = await add("Slow");
    await until(() => fixture.repairs > 0, "the repair to start");

    const saved = (await engineCap("configure", { servers: [PRIMARY, BACKUP] })) as Config;
    expect(saved.servers.map(server => [server.id, server.hasPassword])).toEqual([["primary", true], ["backup", true]]);
    expect((docs.get("server-configuration") as { servers: Array<{ id: string }> }).servers.map(server => server.id))
      .toEqual(["primary", "backup"]);

    // The repair continues in the same engine: no abort, no second repair.
    for (let i = 0; i < 3; i++) { kick(); await tick(); }
    expect(fixture.repairs).toBe(1);
    expect(await status(slow.downloadId)).toMatchObject({ state: "downloading", activity: { phase: "repairing" } });

    // A new download whose articles only the new server has completes now.
    release("OnBackup", "Backup");
    const onBackup = await add("OnBackup");
    await until(async () => (await status(onBackup.downloadId)).state === "completed", "the backup-only download");
    expect(fixture.requested.filter(entry => entry.startsWith("Backup "))).toHaveLength(3);
    expect(fixture.passwords.get("Backup")).toBe("backup-password");

    repair.open();
    await until(async () => (await status(slow.downloadId)).state === "completed", "the repair to finish");
    expect(fixture.repairs).toBe(1);
    expect(logs.join("\n")).not.toMatch(/-password/);
  });

  it("adds a server during an article batch, keeps the batch, uses the server for later batches, and keeps it after a restart", async () => {
    // One connection: each batch fetches one article.
    const primary = { ...PRIMARY, connections: 1 };
    deploy([primary]);
    const held = gate();
    fixture.gates.set("Primary <synthetic-Busy-1@fixture.invalid>", held.wait);
    await mount();
    release("Busy");
    // Articles 2 and 3 exist only on the new server.
    for (const n of [2, 3]) {
      const id = `<synthetic-Busy-${n}@fixture.invalid>`;
      articlesOf("Backup").set(id, articlesOf("Primary").get(id)!);
      articlesOf("Primary").delete(id);
    }
    const busy = await add("Busy");
    await until(() => fixture.requested.includes("Primary <synthetic-Busy-1@fixture.invalid>"), "the first batch");

    await engineCap("configure", { servers: [BACKUP, primary] });
    held.open();
    await until(async () => (await status(busy.downloadId)).state === "completed", "the download to complete");
    expect(fixture.requested).toEqual([
      "Primary <synthetic-Busy-1@fixture.invalid>",
      "Primary <synthetic-Busy-2@fixture.invalid>",
      "Backup <synthetic-Busy-2@fixture.invalid>",
      "Primary <synthetic-Busy-3@fixture.invalid>",
      "Backup <synthetic-Busy-3@fixture.invalid>",
    ]);

    await unmount();
    await mount();
    expect((await config()).servers.map(server => [server.id, server.hasPassword])).toEqual([["primary", true], ["backup", true]]);
    release("AfterRestart", "Backup");
    const later = await add("AfterRestart");
    await until(async () => (await status(later.downloadId)).state === "completed", "a backup download after restart");
  });

  it("keeps the configuration and the engine when the save of an added server fails", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    await mount();
    damagedRelease("Slow");
    const slow = await add("Slow");
    await until(() => fixture.repairs > 0, "the repair to start");
    const restore = failServerSaves();
    await expect(engineCap("configure", { servers: [PRIMARY, BACKUP] })).rejects.toThrow(/storage write failed/);
    restore();
    expect((await config()).servers.map(server => server.id)).toEqual(["primary"]);
    expect(docs.has("server-configuration")).toBe(false);

    release("OnBackup", "Backup");
    const onBackup = await add("OnBackup");
    await until(async () => (await status(onBackup.downloadId)).state === "failed", "the backup-only download to fail");
    expect(fixture.requested.some(entry => entry.startsWith("Backup "))).toBe(false);

    repair.open();
    await until(async () => (await status(slow.downloadId)).state === "completed", "the repair to finish");
    expect(fixture.repairs).toBe(1);
  });

  it("blocks an edit or a removal while a job runs, with an actionable error, and changes nothing", async () => {
    const repair = gate();
    fixture.repairGate = repair.wait;
    await mount();
    damagedRelease("Slow");
    const slow = await add("Slow");
    await until(() => fixture.repairs > 0, "the repair to start");

    secrets.set("usenet:primary-new", "rotated-password");
    for (const servers of [
      [{ ...PRIMARY, connections: 4 }],
      [{ ...PRIMARY, passwordRef: "usenet:primary-new" }, BACKUP],
      [BACKUP],
    ]) {
      await expect(engineCap("configure", { servers })).rejects.toThrow(/only add a server.*wait for the active downloads/i);
    }
    // A new password behind the same reference is an edit too.
    secrets.set("usenet:primary", "rotated-password");
    await expect(engineCap("configure", { servers: [PRIMARY] })).rejects.toThrow(/only add a server/i);
    secrets.set("usenet:primary", "primary-password");

    expect((await config()).servers).toMatchObject([{ id: "primary", connections: 2, hasPassword: true }]);
    expect(docs.has("server-configuration")).toBe(false);
    expect(fixture.repairs).toBe(1);
    expect(await status(slow.downloadId)).toMatchObject({ state: "downloading", activity: { phase: "repairing" } });
    repair.open();
    await until(async () => (await status(slow.downloadId)).state === "completed", "the repair to finish");

    // With no job running, the edit is saved.
    await expect(engineCap("configure", { servers: [{ ...PRIMARY, connections: 4 }] }))
      .resolves.toMatchObject({ servers: [{ id: "primary", connections: 4 }] });
  });

  it("tests a server with a temporary reference and never changes the passwords of configured servers", async () => {
    await mount();
    secrets.set("usenet:test-1a2b", "candidate-password");

    // A new server, tested with a temporary reference.
    const tested = await engineCap("test-server", { server: { ...BACKUP, passwordRef: "usenet:test-1a2b" } });
    expect(tested).toMatchObject({ ok: true, server: { id: "backup", hasPassword: true } });
    expect(JSON.stringify(tested)).not.toContain("candidate-password");
    expect(fixture.passwords.get("Backup")).toBe("candidate-password");
    // A configured server, tested with a new password, then with a reference that fails.
    await expect(engineCap("test-server", { server: { ...PRIMARY, passwordRef: "usenet:test-1a2b" } })).resolves.toMatchObject({ ok: true });
    await expect(engineCap("test-server", { server: { ...PRIMARY, passwordRef: "usenet:test-missing" } })).rejects.toThrow(/not available/);

    // The configured server keeps its password and downloads with it.
    expect((await config()).servers).toMatchObject([{ id: "primary", hasPassword: true }]);
    release("AfterTest");
    const job = await add("AfterTest");
    await until(async () => (await status(job.downloadId)).state === "completed", "a download after the tests");

    // A failed save of a new password keeps the active password and engine.
    const restore = failServerSaves();
    await expect(engineCap("configure", { servers: [{ ...PRIMARY, passwordRef: "usenet:test-1a2b" }] })).rejects.toThrow(/storage write failed/);
    restore();
    expect((await config()).servers).toMatchObject([{ id: "primary", hasPassword: true }]);
    release("AfterSave");
    const next = await add("AfterSave");
    await until(async () => (await status(next.downloadId)).state === "completed", "a download after the failed save");

    // A later saved edit builds the engine with the configured password, not a tested one.
    await engineCap("configure", { servers: [{ ...PRIMARY, connections: 3 }] });
    expect(fixture.passwords.get("Primary")).toBe("primary-password");
  });
});
