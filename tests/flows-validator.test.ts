import { describe, expect, it } from "vitest";
import {
  EventTypes,
  FLOW_LIMITS,
  assertFlowDefinition,
  flowBlocks,
  isSafeScriptName,
  isValidFlowSchedule,
  scanFlowTemplate,
  validateFlowDefinition,
  type FlowValidationIssue,
} from "@tantalar/contracts";
import { nextRunAt } from "../apps/server/src/scheduler.js";
import { checkFlowPolicy, hostAllowed } from "../apps/server/src/flows.js";

const trigger = { stepId: "trigger", type: "trigger.event", params: { eventType: EventTypes.ImportCompleted } };
const note = (stepId: string, message = "Imported {{event.payload.title}}") => ({
  stepId, type: "action.tantalar.activity.note", params: { message, severity: "info" },
});
const http = (params: Record<string, unknown> = {}) => ({
  stepId: "call", type: "action.http",
  params: { method: "POST", url: "https://hooks.example.com/tantalar/{{event.payload.id}}", timeoutMs: 5000, ...params },
});
const script = (params: Record<string, unknown> = {}) => ({
  stepId: "run", type: "action.script", params: { scriptName: "notify.sh", args: ["{{event.payload.title}}"], timeoutMs: 15000, ...params },
});
const flow = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, trigger, steps, ...extra });

function issues(input: unknown): FlowValidationIssue[] {
  const result = validateFlowDefinition(input);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.issues;
}
const messages = (input: unknown) => issues(input).map(entry => `${entry.path}: ${entry.message}`).join("\n");

describe("Flow DSL validator: accepted definitions", () => {
  it("accepts every block type with a single-level If and returns a clean copy", () => {
    const input = flow([
      { stepId: "check", type: "logic.if", params: { left: "{{event.payload.quality}}", operator: "eq", right: "2160p" },
        thenSteps: [
          { stepId: "rescan", type: "action.tantalar.library.rescan", params: { libraryId: "{{event.payload.libraryId}}" } },
          { stepId: "refresh", type: "action.tantalar.metadata.refresh", params: { itemKey: "{{event.subject}}" } },
          { ...note("thenNote", "after {{step.rescan.status}}") },
        ],
        otherwiseSteps: [{ stepId: "wait", type: "logic.delay", params: { seconds: 300 } }] },
      { stepId: "pause", type: "action.tantalar.downloads.pause", params: { clients: "torrent-native" } },
      { stepId: "resume", type: "action.tantalar.downloads.resume", params: { clients: "all" }, muted: true },
      { stepId: "hook", type: "action.tantalar.webhook.send", params: { targetId: "wh-1", note: "{{step.check.branch}}" } },
      http({ headers: { "Content-Type": "application/json" }, secretHeaderRefs: { Authorization: "store:hooks-token", "X-Extra": "env:TANTALAR_FLOW_SECRET_EXTRA" },
        bodyTemplate: '{"title": {{event.payload.title}}, "prev": {{step.pause.ok}}}' }),
      script(),
    ]);
    const result = validateFlowDefinition(JSON.parse(JSON.stringify(input)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.definition).toEqual(input);
    expect(flowBlocks(result.definition)).toHaveLength(11);
    expect(result.definition).not.toBe(input);
  });

  it("accepts schedule triggers on the same grammar as the scheduler", () => {
    for (const schedule of ["every 1s", "every 15m", "every 8760h", "daily 00:00", "daily 23:59"]) {
      expect(isValidFlowSchedule(schedule)).toBe(true);
      expect(nextRunAt(schedule)).not.toBeNull();
      expect(validateFlowDefinition({ schemaVersion: 1, trigger: { stepId: "t", type: "trigger.schedule", params: { schedule } }, steps: [] }).ok).toBe(true);
    }
    for (const schedule of ["every 0m", "every 8761h", "daily 24:00", "daily 7:00", "hourly", "every 5 m", "cron * * * * *", ""]) {
      expect(isValidFlowSchedule(schedule)).toBe(false);
      expect(nextRunAt(schedule)).toBeNull();
    }
  });

  it("accepts exactly 20 blocks, counting the trigger and nested steps", () => {
    const steps = [{ stepId: "branch", type: "logic.if", params: { left: "{{event.x}}", operator: "exists" },
      thenSteps: Array.from({ length: 9 }, (_, i) => note(`t${i}`)), otherwiseSteps: Array.from({ length: 9 }, (_, i) => note(`o${i}`)) }];
    expect(validateFlowDefinition(flow(steps)).ok).toBe(true); // 1 + 1 + 9 + 9 = 20
  });
});

describe("Flow DSL validator: rejected definitions", () => {
  it("rejects a wrong schemaVersion, unknown top-level keys and non-objects", () => {
    expect(messages(flow([], { schemaVersion: 2 }))).toContain("schemaVersion: must be 1");
    expect(messages(flow([], { extra: true }))).toContain("extra: unknown field");
    expect(messages(null)).toContain("definition must be an object");
    expect(messages([])).toContain("definition must be an object");
    expect(messages({ schemaVersion: 1, steps: [] })).toContain("trigger: is required");
  });

  it("rejects more than 20 blocks, including blocks hidden in branches", () => {
    expect(messages(flow(Array.from({ length: 20 }, (_, i) => note(`n${i}`))))).toContain("at most 20 blocks");
    const nested = [{ stepId: "branch", type: "logic.if", params: { left: "{{event.x}}", operator: "exists" },
      thenSteps: Array.from({ length: 10 }, (_, i) => note(`t${i}`)), otherwiseSteps: Array.from({ length: 9 }, (_, i) => note(`o${i}`)) }];
    expect(messages(flow(nested))).toContain("found 21");
    expect(FLOW_LIMITS.maxBlocks).toBe(20);
  });

  it("rejects an If nested inside an If branch", () => {
    const inner = { stepId: "inner", type: "logic.if", params: { left: "{{event.a}}", operator: "exists" }, thenSteps: [], otherwiseSteps: [] };
    for (const key of ["thenSteps", "otherwiseSteps"]) {
      const outer = { stepId: "outer", type: "logic.if", params: { left: "{{event.a}}", operator: "exists" }, thenSteps: [], otherwiseSteps: [], [key]: [inner] };
      expect(messages(flow([outer]))).toContain(`steps[0].${key}[0]: If blocks may be nested at most 1 level deep`);
    }
  });

  it("rejects unknown, misplaced and malformed blocks", () => {
    expect(messages(flow([{ stepId: "x", type: "action.shell", params: {} }]))).toContain("unknown or misplaced block type");
    expect(messages(flow([{ ...trigger, stepId: "again" }]))).toContain("unknown or misplaced block type 'trigger.event'");
    expect(messages({ schemaVersion: 1, trigger: note("t"), steps: [] })).toContain("trigger.type: must be a trigger block type");
    expect(messages(flow([{ ...note("n"), extra: 1 }]))).toContain("steps[0].extra: unknown field");
    expect(messages(flow([{ stepId: "n", type: "action.tantalar.activity.note", params: { message: "m", severity: "info", eval: "x" } }]))).toContain("params.eval: unknown field");
    expect(messages(flow([{ stepId: "n", type: "action.tantalar.activity.note", params: { message: "m", severity: "error" } }]))).toContain("severity: must be one of info, warning");
    expect(messages(flow([{ stepId: "p", type: "action.tantalar.downloads.pause", params: { clients: "qbittorrent" } }]))).toContain("clients: must be one of");
    expect(messages(flow([{ ...note("n"), muted: "yes" }]))).toContain("muted: must be a boolean");
  });

  it("rejects unknown event types and invalid schedules", () => {
    expect(messages({ ...flow([]), trigger: { stepId: "t", type: "trigger.event", params: { eventType: "dev.tantalar.event.nope" } } })).toContain("trigger.params.eventType: must be a known event type");
    expect(messages({ ...flow([]), trigger: { stepId: "t", type: "trigger.schedule", params: { schedule: "every 0s" } } })).toContain("trigger.params.schedule");
    expect(messages({ ...flow([]), trigger: { stepId: "t", type: "trigger.schedule", params: { schedule: "daily 25:00" } } })).toContain("trigger.params.schedule");
  });

  it("rejects delays outside 1..300 seconds and non-integers", () => {
    for (const seconds of [0, 301, 1.5, "10", -1]) {
      expect(messages(flow([{ stepId: "d", type: "logic.delay", params: { seconds } }]))).toContain("steps[0].params.seconds");
    }
  });

  it("rejects duplicate and empty stepIds", () => {
    expect(messages(flow([note("same"), note("same")]))).toContain("duplicate stepId 'same'");
    expect(messages(flow([note("trigger")]))).toContain("duplicate stepId 'trigger'");
    expect(messages(flow([note("")]))).toContain("steps[0].stepId: must be a non-empty identifier");
    expect(messages(flow([note("1abc")]))).toContain("steps[0].stepId");
    expect(messages(flow([{ ...note("x"), stepId: undefined }]))).toContain("steps[0].stepId");
  });

  it("rejects prototype pollution in template tokens and keys", () => {
    for (const token of ["{{event.__proto__.x}}", "{{event.payload.constructor}}", "{{event.prototype}}", "{{step.trigger.__proto__}}"]) {
      expect(messages(flow([note("n", token)]))).toContain("invalid template token");
    }
    expect(messages(JSON.parse('{"schemaVersion":1,"trigger":{"stepId":"t","type":"trigger.event","params":{"eventType":"dev.tantalar.event.import.completed"}},"steps":[],"__proto__":{"polluted":true}}')))
      .toContain("__proto__: unknown field");
    expect(messages(flow([JSON.parse('{"stepId":"n","type":"action.tantalar.activity.note","params":{"message":"m","severity":"info","__proto__":{"x":1}}}')])))
      .toContain("params.__proto__: unknown field");
    expect(messages(flow([JSON.parse('{"stepId":"call","type":"action.http","params":{"method":"GET","url":"https://a.example","timeoutMs":5000,"headers":{"__proto__":"x"}}}')])))
      .toContain("headers.__proto__: invalid header name");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("rejects malformed tokens and unknown or downstream step references", () => {
    expect(messages(flow([note("n", "{{event}}")]))).toContain("invalid template token");
    expect(messages(flow([note("n", "{{ process.env.X }}")]))).toContain("invalid template token");
    expect(messages(flow([note("n", "{{event.a")]))).toContain("unterminated");
    expect(validateFlowDefinition(flow([note("n", "x }} y")])).ok).toBe(true); // a literal "}}" is plain text
    expect(messages(flow([note("n", "{{{{event.a}}}}")]))).toContain("nested");
    expect(messages(flow([note("n", "{{event.a b}}")]))).toContain("invalid template token");
    expect(messages(flow([note("n", "{{step.ghost.out}}")]))).toContain("unknown or downstream step reference 'ghost'");
    expect(messages(flow([note("a", "{{step.b.out}}"), note("b")]))).toContain("unknown or downstream step reference 'b'");
    expect(messages(flow([note("a", "{{step.a.out}}")]))).toContain("unknown or downstream step reference 'a'");
    // A step inside a branch may not have run, so later steps cannot read it.
    const branch = { stepId: "if1", type: "logic.if", params: { left: "{{event.x}}", operator: "exists" }, thenSteps: [note("inner")], otherwiseSteps: [] };
    expect(messages(flow([branch, note("after", "{{step.inner.out}}")]))).toContain("unknown or downstream step reference 'inner'");
    // Trigger filters run before any step.
    expect(messages({ ...flow([]), trigger: { ...trigger, params: { ...trigger.params, filters: [{ left: "{{step.trigger.x}}", operator: "exists" }] } } }))
      .toContain("unknown or downstream step reference 'trigger'");
    // Tokens are refused in fields that are not templates.
    expect(messages(flow([{ stepId: "h", type: "action.tantalar.webhook.send", params: { targetId: "{{event.id}}" } }]))).toContain("template tokens are not allowed here");
    expect(scanFlowTemplate("a {{event.b.c}} {{step.s.d}}")).toEqual({ tokens: [{ source: "event", path: ["b", "c"] }, { source: "step", stepId: "s", path: ["d"] }] });
  });

  it("rejects bad conditions", () => {
    const cond = (params: unknown) => flow([{ stepId: "c", type: "logic.if", params, thenSteps: [], otherwiseSteps: [] }]);
    expect(messages(cond({ left: "literal", operator: "eq", right: "x" }))).toContain("left: must be exactly one template token");
    expect(messages(cond({ left: "{{event.a}} and {{event.b}}", operator: "eq", right: "x" }))).toContain("left: must be exactly one template token");
    expect(messages(cond({ left: "{{event.a}}", operator: "matches", right: "x" }))).toContain("operator: must be one of");
    expect(messages(cond({ left: "{{event.a}}", operator: "eq" }))).toContain("right: must be a string");
    expect(messages(cond({ left: "{{event.a}}", operator: "exists", right: "x" }))).toContain("must be omitted");
    expect(messages(flow([{ stepId: "c", type: "logic.if", params: { left: "{{event.a}}", operator: "exists" } }]))).toContain("thenSteps: must be an array");
  });

  it("rejects unsafe HTTP methods, timeouts, URLs, headers and inline secrets", () => {
    expect(messages(flow([http({ method: "DELETE" })]))).toContain("method: must be one of GET, POST, PUT");
    expect(messages(flow([http({ method: "get" })]))).toContain("method: must be one of");
    expect(messages(flow([http({ timeoutMs: 999 })]))).toContain("timeoutMs: must be between 1000 and 15000");
    expect(messages(flow([http({ timeoutMs: 15001 })]))).toContain("timeoutMs: must be between 1000 and 15000");
    for (const url of ["ftp://a.example/x", "file:///etc/passwd", "javascript:alert(1)", "//a.example/x", "https://", "https://user:pw@a.example/", "https://a.example/ x"]) {
      expect(messages(flow([http({ url })]))).toContain("params.url");
    }
    expect(messages(flow([http({ url: "https://{{event.host}}/x" })]))).toContain("host must not contain template tokens");
    expect(messages(flow([http({ headers: { "Bad Header": "x" } })]))).toContain("invalid header name");
    expect(messages(flow([http({ headers: { "X-Test": "a\r\nInjected: 1" } })]))).toContain("must not contain line breaks");
    expect(messages(flow([http({ headers: { Authorization: "Bearer abc" } })]))).toContain("credential headers must use secretHeaderRefs");
    expect(messages(flow([http({ headers: { cookie: "s=1" } })]))).toContain("credential headers must use secretHeaderRefs");
    for (const ref of ["Bearer abcdef0123456789", "sk_live_123", "env:PATH", "env:TANTALAR_SECRET_DATABASE_POSTGRES_URL", "store:../x", "store:", "Store:token"]) {
      expect(messages(flow([http({ secretHeaderRefs: { Authorization: ref } })]))).toContain("must be a secret reference");
    }
    expect(messages(flow([http({ headers: { "X-Trace": "a" }, secretHeaderRefs: { "x-trace": "store:k" } })]))).toContain("header is also set inline");
    expect(messages(flow([http({ method: "GET", bodyTemplate: "{}" })]))).toContain("GET requests cannot have a body");
    expect(messages(flow([http({ bodyTemplate: "x".repeat(64 * 1024 + 1) })]))).toContain("bodyTemplate");
  });

  it("rejects URLs whose host the parser would rebuild from template text", () => {
    for (const url of [
      "http:///e{{event.payload.a}}ample.com/hook",
      "http:///0{{event.payload.a}}a.0.0.1/",
      "https:////0{{event.payload.a}}7f.0.0.1/",
      "https:///hooks.example.com/",
      "https:\\\\hooks.example.com/",
      "https://hooks.example.com\\@evil.test/",
      "https://hooks{{event.a}}.example.com/",
      "https://hooks.example.com:{{event.port}}/",
      "https://ho}}oks.example.com/",
      "http://2130706433/",
      "http://0x7f.0.0.1/",
      "http://127.1/",
      "https://bücher.example/",
      "https://evil.test@hooks.example.com/",
    ]) {
      expect(messages(flow([http({ url })])), url).toContain("params.url");
    }
    for (const url of ["https://Hooks.Example.com/x/{{event.payload.id}}?q={{event.a}}", "http://10.20.3.4:8080/hook", "https://[fd00::5]/x", "https://hooks.example.com"]) {
      expect(validateFlowDefinition(flow([http({ url })])).ok, url).toBe(true);
    }
  });

  it("returns issues, not a stack overflow, for deeply nested If payloads", () => {
    let nested: Record<string, unknown> = note("leaf");
    for (let i = 0; i < 5000; i += 1) {
      nested = { stepId: `if${i}`, type: "logic.if", params: { left: "{{event.a}}", operator: "exists" }, thenSteps: [nested], otherwiseSteps: [] };
    }
    const found = issues(flow([nested]));
    expect(found.map(entry => entry.message)).toContain("If blocks may be nested at most 1 level deep");
  });

  it("allows literal braces in body templates but rejects open or invalid tokens", () => {
    for (const bodyTemplate of ['{"a":{"b":1}}', '{"a":{"b":{{event.payload.id}}}}', '[{"x":{}}]', "}}"]) {
      expect(validateFlowDefinition(flow([http({ bodyTemplate })])).ok, bodyTemplate).toBe(true);
    }
    expect(messages(flow([http({ bodyTemplate: '{"a":{{event.payload.id}' })]))).toContain("unterminated");
    expect(messages(flow([http({ bodyTemplate: '{"a":{{event.__proto__}}}' })]))).toContain("invalid template token");
  });

  it("rejects script names with path traversal and bad args or timeouts", () => {
    for (const scriptName of ["../evil.sh", "a/b.sh", "a\\b.sh", "..", ".hidden", "-rf", "evil\0.sh", "", "a b.sh", "x".repeat(129), "/bin/sh"]) {
      expect(isSafeScriptName(scriptName)).toBe(false);
      expect(messages(flow([script({ scriptName })]))).toContain("params.scriptName");
    }
    expect(isSafeScriptName("notify-4k_v2.sh")).toBe(true);
    expect(messages(flow([script({ args: "a b" })]))).toContain("args: must be an array of strings");
    expect(messages(flow([script({ args: [1] })]))).toContain("args[0]: must be a string");
    expect(messages(flow([script({ timeoutMs: 30001 })]))).toContain("timeoutMs: must be between 1000 and 30000");
    expect(messages(flow([script({ timeoutMs: 500 })]))).toContain("timeoutMs: must be between 1000 and 30000");
  });

  it("throws a 400 FlowValidationError from assertFlowDefinition", () => {
    expect(() => assertFlowDefinition({})).toThrowError(expect.objectContaining({ statusCode: 400, name: "FlowValidationError" }));
  });
});

describe("Flow host policy", () => {
  const definition = assertFlowDefinition(flow([http(), script()]));
  it("denies custom HTTP and scripts by default", () => {
    const found = checkFlowPolicy(definition, { http: { allowHosts: [] }, scripts: { enabled: false, dir: "/config/scripts" } });
    expect(found.map(entry => entry.message)).toEqual([
      expect.stringContaining("custom HTTP is disabled"),
      expect.stringContaining("custom scripts are disabled"),
    ]);
  });
  it("allows listed hosts and opted-in scripts only", () => {
    expect(checkFlowPolicy(definition, { http: { allowHosts: ["hooks.example.com"] }, scripts: { enabled: true, dir: "/config/scripts" } })).toEqual([]);
    expect(checkFlowPolicy(definition, { http: { allowHosts: ["other.example.com"] }, scripts: { enabled: true, dir: "/config/scripts" } })[0]?.message)
      .toContain("'hooks.example.com' is not in flows.http.allowHosts");
  });
  it("matches exact names, IP literals and CIDR blocks", () => {
    expect(hostAllowed("hooks.example.com", ["hooks.example.com"])).toBe(true);
    expect(hostAllowed("evil.hooks.example.com", ["hooks.example.com"])).toBe(false);
    expect(hostAllowed("hooks.example.com.evil.test", ["hooks.example.com"])).toBe(false);
    expect(hostAllowed("10.0.0.7", ["10.0.0.0/24"])).toBe(true);
    expect(hostAllowed("10.0.1.7", ["10.0.0.0/24"])).toBe(false);
    expect(hostAllowed("[fd00::5]", ["fd00::/64"])).toBe(true);
    expect(hostAllowed("169.254.169.254", ["10.0.0.0/8"])).toBe(false);
    expect(hostAllowed("10.0.0.7", ["10.0.0.0/99"])).toBe(false);
  });
});
