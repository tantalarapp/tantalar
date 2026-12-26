import { describe, expect, it } from "vitest";
import type { FlowCondition } from "@tantalar/contracts";
import {
  evaluateFlowCondition,
  evaluateFlowFilters,
  renderFlowJsonTemplate,
  renderFlowTemplate,
  resolveFlowPath,
  type FlowTemplateScope,
} from "../apps/server/src/flow-template.js";

const scope = (): FlowTemplateScope => ({
  event: {
    type: "dev.tantalar.event.import.completed",
    payload: {
      title: "He said \"hi\"\nthen left \\ ok",
      quality: "2160p",
      size: 42,
      ratio: "1.5",
      tags: ["hdr", "atmos"],
      nested: { deep: { value: "x" } },
      nothing: null,
      flag: false,
    },
  },
  step: { lookup: { count: 3, name: "Movies" } },
});

describe("strict dot-path resolver", () => {
  it("resolves valid event and step paths and array indexes", () => {
    const s = scope();
    expect(renderFlowTemplate("{{event.payload.quality}} in {{step.lookup.name}} ({{step.lookup.count}})", s).text).toBe("2160p in Movies (3)");
    expect(renderFlowTemplate("{{event.payload.tags.1}}", s).text).toBe("atmos");
    expect(renderFlowTemplate("{{event.payload.nested.deep.value}}", s).text).toBe("x");
    expect(renderFlowTemplate("{{event.payload.flag}}", s).text).toBe("false");
    expect(renderFlowTemplate("{{event.payload.tags}}", s).text).toBe('["hdr","atmos"]');
  });

  it("renders missing paths as empty text and reports them", () => {
    const result = renderFlowTemplate("a{{event.payload.absent}}b{{step.unknown.x}}c{{event.payload.nothing}}", scope());
    expect(result.text).toBe("abc");
    expect(result.missing).toEqual(["event.payload.absent", "step.unknown.x", "event.payload.nothing"]);
  });

  it("blocks prototype keys and non-plain-object traversal", () => {
    const s = scope();
    for (const path of [["__proto__"], ["payload", "constructor"], ["payload", "title", "length"], ["payload", "tags", "length"], ["payload", "prototype"]]) {
      expect(resolveFlowPath(s.event, path)).toBeUndefined();
    }
    // Template syntax cannot reach them either.
    expect(renderFlowTemplate("{{event.__proto__}}{{event.payload.constructor}}", s).text).toBe("");
    expect(resolveFlowPath({ date: new Date(0) }, ["date", "getTime"])).toBeUndefined();
    expect(resolveFlowPath({ map: new Map([["a", 1]]) }, ["map", "size"])).toBeUndefined();
    expect(resolveFlowPath({ list: [1, 2] }, ["list", "01"])).toBeUndefined();
    expect(resolveFlowPath({ list: [1, 2] }, ["list", "5"])).toBeUndefined();
    // Inherited properties never resolve.
    const child = Object.create({ inherited: "secret" }) as Record<string, unknown>;
    expect(resolveFlowPath({ child }, ["child", "inherited"])).toBeUndefined();
  });

  it("keeps a literal '}}' as text and encodes token values only when asked", () => {
    expect(renderFlowTemplate('{"a":{"b":1}}', scope()).text).toBe('{"a":{"b":1}}');
    expect(renderFlowTemplate("https://h/x?q={{event.payload.title}}", scope(), encodeURIComponent).text)
      .toBe(`https://h/x?q=${encodeURIComponent("He said \"hi\"\nthen left \\ ok")}`);
  });
});

describe("JSON body templates", () => {
  it("escapes quotes, newlines and backslashes inside string literals", () => {
    const result = renderFlowJsonTemplate('{"title":"{{event.payload.title}}","q":"{{event.payload.quality}}"}', scope());
    const parsed = JSON.parse(result.text) as Record<string, unknown>;
    expect(parsed).toEqual({ title: "He said \"hi\"\nthen left \\ ok", q: "2160p" });
  });

  it("inserts exactly one JSON value outside string literals", () => {
    const result = renderFlowJsonTemplate('{"size": {{event.payload.size}}, "tags": {{event.payload.tags}}, "title": {{event.payload.title}}, "none": {{event.payload.absent}}}', scope());
    expect(JSON.parse(result.text)).toEqual({ size: 42, tags: ["hdr", "atmos"], title: "He said \"hi\"\nthen left \\ ok", none: null });
  });

  it("cannot add JSON structure from untrusted text", () => {
    const hostile: FlowTemplateScope = { event: { payload: { title: "x\",\"admin\":true,\"y\":\"" } }, step: {} };
    const inside = JSON.parse(renderFlowJsonTemplate('{"title":"{{event.payload.title}}"}', hostile).text) as Record<string, unknown>;
    expect(Object.keys(inside)).toEqual(["title"]);
    expect(inside["title"]).toBe("x\",\"admin\":true,\"y\":\"");
    const outside = JSON.parse(renderFlowJsonTemplate('{"title": {{event.payload.title}}}', hostile).text) as Record<string, unknown>;
    expect(Object.keys(outside)).toEqual(["title"]);
  });

  it("does not carry a backslash escape across a token", () => {
    // The "\" before the token escapes the token's first character, not the
    // closing quote after it; the next token is outside a string.
    const result = renderFlowJsonTemplate('{"a":"\\{{event.payload.size}}","b":{{event.payload.quality}}}', scope());
    expect(result.text).toBe('{"a":"\\42","b":"2160p"}');
  });

  it("tracks escaped quotes in the template literal text", () => {
    const result = renderFlowJsonTemplate('{"a":"say \\"{{event.payload.quality}}\\"","b":{{event.payload.size}}}', scope());
    expect(JSON.parse(result.text)).toEqual({ a: "say \"2160p\"", b: 42 });
  });
});

describe("condition evaluator", () => {
  const check = (condition: FlowCondition) => evaluateFlowCondition(condition, scope()).matched;

  it("eq and neq compare text forms", () => {
    expect(check({ left: "{{event.payload.quality}}", operator: "eq", right: "2160p" })).toBe(true);
    expect(check({ left: "{{event.payload.quality}}", operator: "eq", right: "1080p" })).toBe(false);
    expect(check({ left: "{{event.payload.size}}", operator: "eq", right: "42" })).toBe(true);
    expect(check({ left: "{{step.lookup.name}}", operator: "eq", right: "{{step.lookup.name}}" })).toBe(true);
    expect(check({ left: "{{event.payload.absent}}", operator: "eq", right: "" })).toBe(false);
    expect(check({ left: "{{event.payload.quality}}", operator: "neq", right: "1080p" })).toBe(true);
    expect(check({ left: "{{event.payload.quality}}", operator: "neq", right: "2160p" })).toBe(false);
    expect(check({ left: "{{event.payload.absent}}", operator: "neq", right: "x" })).toBe(true);
  });

  it("contains checks substrings and array elements", () => {
    expect(check({ left: "{{event.payload.title}}", operator: "contains", right: "said" })).toBe(true);
    expect(check({ left: "{{event.payload.title}}", operator: "contains", right: "nope" })).toBe(false);
    expect(check({ left: "{{event.payload.tags}}", operator: "contains", right: "hdr" })).toBe(true);
    expect(check({ left: "{{event.payload.tags}}", operator: "contains", right: "hd" })).toBe(false);
    expect(check({ left: "{{event.payload.absent}}", operator: "contains", right: "" })).toBe(false);
  });

  it("gte and lte compare finite numbers only", () => {
    expect(check({ left: "{{event.payload.size}}", operator: "gte", right: "42" })).toBe(true);
    expect(check({ left: "{{event.payload.size}}", operator: "gte", right: "43" })).toBe(false);
    expect(check({ left: "{{event.payload.size}}", operator: "lte", right: "42" })).toBe(true);
    expect(check({ left: "{{event.payload.ratio}}", operator: "lte", right: "2" })).toBe(true);
    expect(check({ left: "{{event.payload.quality}}", operator: "gte", right: "1" })).toBe(false);
    expect(check({ left: "{{event.payload.size}}", operator: "gte", right: "abc" })).toBe(false);
    expect(check({ left: "{{event.payload.absent}}", operator: "lte", right: "1" })).toBe(false);
  });

  it("exists is false for missing and null values only", () => {
    expect(check({ left: "{{event.payload.quality}}", operator: "exists" })).toBe(true);
    expect(check({ left: "{{event.payload.flag}}", operator: "exists" })).toBe(true);
    expect(check({ left: "{{event.payload.nothing}}", operator: "exists" })).toBe(false);
    expect(check({ left: "{{event.payload.absent}}", operator: "exists" })).toBe(false);
    expect(check({ left: "{{event.__proto__}}", operator: "exists" })).toBe(false);
  });

  it("filters match only when every condition matches", () => {
    const yes: FlowCondition = { left: "{{event.payload.quality}}", operator: "eq", right: "2160p" };
    const no: FlowCondition = { left: "{{event.payload.size}}", operator: "lte", right: "1" };
    expect(evaluateFlowFilters(undefined, scope()).matched).toBe(true);
    expect(evaluateFlowFilters([yes], scope()).matched).toBe(true);
    expect(evaluateFlowFilters([yes, no], scope()).matched).toBe(false);
  });
});
