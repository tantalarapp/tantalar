import { describe, expect, it } from "vitest";
import { SharedRequests } from "../plugins/metadata-tmdb-tvdb/src/request-cache.js";

describe("shared metadata requests", () => {
  it("shares one pending request and keeps only successful values until the TTL ends", async () => {
    let now = 0;
    const shared = new SharedRequests<string>(() => now, 1_000, 10);
    let loads = 0;
    let release!: (value: string) => void;
    const first = shared.start("a", () => { loads++; return new Promise<string>(done => { release = done; }); }, true);
    expect(shared.pending("a")).toBe(first);
    release("value");
    await first;
    expect(shared.pending("a")).toBeUndefined();
    expect(shared.cached("a")).toBe("value");
    expect(loads).toBe(1);
    now = 1_000;
    expect(shared.cached("a")).toBeUndefined();

    await expect(shared.start("b", async () => { throw new Error("rate_limited"); }, true)).rejects.toThrow();
    expect(shared.cached("b")).toBeUndefined();
    expect(shared.pending("b")).toBeUndefined();

    await shared.start("c", async () => "not kept", false);
    expect(shared.cached("c")).toBeUndefined();
  });

  it("evicts the least recently used entry at the bound", async () => {
    const shared = new SharedRequests<number>(() => 0, 1_000, 2);
    await shared.start("a", async () => 1, true);
    await shared.start("b", async () => 2, true);
    expect(shared.cached("a")).toBe(1);
    await shared.start("c", async () => 3, true);
    expect(shared.size).toBe(2);
    expect(shared.cached("b")).toBeUndefined();
    expect(shared.cached("a")).toBe(1);
    expect(shared.cached("c")).toBe(3);
  });

  it("discards a response that completes after a credential change", async () => {
    const shared = new SharedRequests<string>(() => 0);
    let release!: (value: string) => void;
    const old = shared.start("a", () => new Promise<string>(done => { release = done; }), true);
    shared.clear();
    release("old credential");
    await old;
    expect(shared.cached("a")).toBeUndefined();
  });
});
