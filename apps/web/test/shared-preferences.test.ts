import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

/** A server that answers each request when the test says so. */
function server() {
  const asked: Array<{ method: string; answer: (body: unknown, status?: number) => void }> = [];
  vi.stubGlobal("fetch", (_path: string, init?: RequestInit) => new Promise<Response>(resolve => {
    asked.push({ method: init?.method ?? "GET", answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) });
  }));
  return asked;
}

afterEach(() => vi.unstubAllGlobals());

describe("reads of the preferences", () => {
  it("share one request while it runs, for one user", async () => {
    const asked = server();
    const reads = [api.uiPreferences("a"), api.uiPreferences("a"), api.uiPreferences("b")];
    expect(asked).toHaveLength(2);
    asked[0]!.answer({ preferences: { startPage: "media" } });
    asked[1]!.answer({ preferences: {} });
    expect(await Promise.all(reads)).toEqual([{ preferences: { startPage: "media" } }, { preferences: { startPage: "media" } }, { preferences: {} }]);

    const next = api.uiPreferences("a");
    expect(asked).toHaveLength(3);
    asked[2]!.answer({ preferences: { startPage: "control" } });
    expect(await next).toEqual({ preferences: { startPage: "control" } });
  });

  it("do not give a failure to a later read", async () => {
    const asked = server();
    const failed = api.uiPreferences("a");
    asked[0]!.answer({ error: "no" }, 500);
    await expect(failed).rejects.toThrow("no");
    const next = api.uiPreferences("a");
    asked[1]!.answer({ preferences: {} });
    expect(await next).toEqual({ preferences: {} });
  });

  it("see a save that started or ended before them", async () => {
    const asked = server();
    const before = api.uiPreferences("a");
    const save = api.saveUiPreferences("a", { startPage: "media" });
    const during = api.uiPreferences("a");
    expect(asked.map(request => request.method)).toEqual(["GET", "PUT", "GET"]);
    asked[1]!.answer({ saved: true });
    await save;
    const after = api.uiPreferences("a");
    expect(asked).toHaveLength(4);
    asked[0]!.answer({ preferences: { from: "before" } });
    asked[2]!.answer({ preferences: { from: "during" } });
    await Promise.all([before, during]);
    // The end of an older read keeps the newer one.
    expect(api.uiPreferences("a")).toBe(after);
    asked[3]!.answer({ preferences: { from: "after" } });
    expect(await after).toEqual({ preferences: { from: "after" } });
  });
});
