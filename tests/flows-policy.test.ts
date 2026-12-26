/**
 * Flows policy checks: credential headers and query parameters, allowHosts
 * validation with warnings, and catalog script discovery.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { EventTypes, isCredentialHeaderName, isCredentialQueryParam, validateFlowDefinition } from "@tantalar/contracts";
import { loadConfig, parseFlowsAllowHost, resolveFlowsPolicy } from "@tantalar/config";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { EventBus } from "../apps/server/src/events.js";
import { FlowStore } from "../apps/server/src/flows.js";

const trigger = { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } };
const http = (params: Record<string, unknown>) => ({
  schemaVersion: 1, trigger,
  steps: [{ stepId: "call", type: "action.http", params: { method: "GET", url: "https://hooks.example.com/x", timeoutMs: 5000, ...params } }],
});
const messages = (input: unknown) => {
  const result = validateFlowDefinition(input);
  return result.ok ? "" : result.issues.map(entry => `${entry.path}: ${entry.message}`).join("\n");
};

describe("credential headers", () => {
  it.each([
    "X-Plex-Token", "Private-Token", "X-Emby-Token", "X-Amz-Security-Token", "Token", "X-Access-Token", "X-Goog-Api-Key",
    "X-Api-Key", "Api-Key", "X-Auth-Key", "X-Client-Secret", "X-Password", "Authorization", "Cookie", "X-Emby-Authorization",
    "X-MediaBrowser-Token", "X-Session-Id",
  ])("refuses inline %s", name => {
    expect(isCredentialHeaderName(name)).toBe(true);
    expect(messages(http({ headers: { [name]: "abc" } }))).toContain("credential headers must use secretHeaderRefs");
  });

  it.each(["Content-Type", "Accept", "User-Agent", "X-Request-Id", "X-Trace"])("allows inline %s", name => {
    expect(isCredentialHeaderName(name)).toBe(false);
    expect(messages(http({ headers: { [name]: "abc" } }))).toBe("");
  });

  it("refuses connection and framing headers inline and as secret references", () => {
    expect(messages(http({ headers: { Host: "internal" } }))).toContain("connection and framing headers cannot be set");
    expect(messages(http({ headers: { "Transfer-Encoding": "chunked" } }))).toContain("connection and framing headers cannot be set");
    expect(messages(http({ secretHeaderRefs: { "Content-Length": "store:x" } }))).toContain("connection and framing headers cannot be set");
  });

  it("refuses prototype names in store: references", () => {
    for (const name of ["constructor", "prototype"]) {
      expect(messages(http({ secretHeaderRefs: { Authorization: `store:${name}` } }))).toContain("must be a secret reference");
    }
  });

  it("still accepts credential headers through secretHeaderRefs", () => {
    expect(messages(http({ secretHeaderRefs: { "X-Plex-Token": "store:plex", Authorization: "env:TANTALAR_FLOW_SECRET_HOOK" } }))).toBe("");
  });
});

describe("credential query parameters", () => {
  it.each(["api_key", "apikey", "API_KEY", "token", "access_token", "secret", "password", "key", "auth", "sig", "X-Plex-Token", "client_secret", "api%5Fkey"])(
    "refuses ?%s=", name => {
      expect(messages(http({ url: `https://hooks.example.com/x?a=1&${name}=abc` }))).toMatch(/must not carry the credential query parameter/);
    });

  it("allows ordinary parameters and templated values", () => {
    expect(messages(http({ url: "https://hooks.example.com/x?title={{event.payload.title}}&page=2&monkey=1&author=me" }))).toBe("");
    expect(isCredentialQueryParam("keyword")).toBe(false);
  });

  it("refuses template tokens in a parameter name", () => {
    expect(messages(http({ url: "https://hooks.example.com/x?{{event.payload.name}}=1" }))).toContain("query parameter names must not contain template tokens");
  });
});

describe("allowHosts validation", () => {
  it.each([
    ["*.example.com", /wildcards/],
    ["http://example.com", /not a URL|no scheme/],
    ["example.com/path", /no scheme, path/],
    ["10.0.0.0/33", /prefix must be 0 to 32/],
    ["fd00::/129", /prefix must be 0 to 128/],
    ["[fd00::]/8", /brackets/],
    ["example.com:8080", /port/],
    ["exa_mple.com", /not a valid host name/],
    ["999.1.1.1", /not a valid IPv4/],
    ["", /empty/],
    ["fe80::1%eth0", /scoped IPv6/],
    ["fe80::%25eth0/64", /scoped IPv6/],
  ])("rejects %s", (entry, reason) => {
    const parsed = parseFlowsAllowHost(entry);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toMatch(reason);
  });

  it.each([
    ["Hooks.Example.com", "hooks.example.com"], ["hooks.example.com.", "hooks.example.com"], ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"], ["10.20.0.0/16", "10.20.0.0/16"], ["[::1]", "::1"], ["fd00::/8", "fd00::/8"], ["0.0.0.0/0", "0.0.0.0/0"],
  ])("accepts %s as %s", (entry, normalized) => {
    expect(parseFlowsAllowHost(entry)).toEqual({ ok: true, entry: normalized });
  });

  it("drops invalid entries with one warning each, at config load", () => {
    const loaded = loadConfig({ env: { TANTALAR_FLOWS_HTTP_ALLOW_HOSTS: "hooks.example.com,*.example.com,http://example.com,10.0.0.0/33,[fd00::]/8,10.20.0.0/16" } });
    const flowWarnings = loaded.warnings.filter(warning => warning.message.startsWith("flows.http.allowHosts"));
    expect(flowWarnings.map(warning => warning.message)).toEqual([
      expect.stringContaining('"*.example.com"'), expect.stringContaining('"http://example.com"'),
      expect.stringContaining('"10.0.0.0/33"'), expect.stringContaining('"[fd00::]/8"'),
    ]);
    expect(resolveFlowsPolicy(loaded.config).http.allowHosts).toEqual(["hooks.example.com", "10.20.0.0/16"]);
  });

  it("warns when scripts are enabled with a bad directory", () => {
    const warnings: { layer: string; message: string }[] = [];
    const policy = resolveFlowsPolicy({ flows: { scripts: { enabled: true, dir: "relative/scripts" } } }, warnings);
    expect(policy.scripts.enabled).toBe(false);
    expect(warnings[0]!.message).toContain("custom scripts are disabled");
  });
});

describe("catalog: effective allowHosts and script discovery", () => {
  let root: string;
  let db: Kysely<Db>;
  let bus: EventBus;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "tantalar-flow-catalog-"));
    db = await openDatabase({ dialect: "sqlite", sqlitePath: join(root, "test.db") });
    await migrate(db);
    bus = new EventBus(db);
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, "scripts", "notify.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "scripts", "backup.py"), "#!/usr/bin/env python3\n", { mode: 0o755 });
    await writeFile(join(root, "scripts", ".hidden.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(root, "outside.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await symlink(join(root, "outside.sh"), join(root, "scripts", "link.sh"));
    await mkdir(join(root, "scripts", "subdir"));
  });
  afterAll(async () => {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  });

  it("shows only valid allowHosts entries", async () => {
    const policy = resolveFlowsPolicy({ flows: { http: { allowHosts: ["hooks.example.com", "*.bad.com", "10.0.0.0/33", "10.20.0.0/16"] } } });
    const catalog = await new FlowStore(db, bus, policy).catalog();
    expect(catalog.policy.http).toEqual({ enabled: true, allowHosts: ["hooks.example.com", "10.20.0.0/16"] });
  });

  it("lists safe regular files when scripts are enabled, and nothing when disabled", async () => {
    const dir = join(root, "scripts");
    const on = await new FlowStore(db, bus, { http: { allowHosts: [] }, scripts: { enabled: true, dir } }).catalog();
    expect(on.policy.scripts).toEqual({ enabled: true, availableScripts: ["backup.py", "notify.sh"] });
    const off = await new FlowStore(db, bus, { http: { allowHosts: [] }, scripts: { enabled: false, dir } }).catalog();
    expect(off.policy.scripts).toEqual({ enabled: false, availableScripts: [] });
    expect(JSON.stringify(on)).not.toContain(root);
  });
});
