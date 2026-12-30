import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../src/api";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("API stability boundaries", () => {
  it("waits for the configuration file to finish downloading after the headers arrive", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => Promise.resolve(new Response(
      new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode('{"format":"tantalar-configuration"}'));
            controller.close();
          }, 60_000);
        },
      }),
    ))));
    const result = expect(api.exportConfiguration()).resolves.toMatchObject({ format: "tantalar-configuration" });
    await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
  });

  it.each([
    ["save", () => api.backup()],
    ["import", () => api.importConfiguration({})],
    ["restore", () => api.restore("/data/backups/sample.json")],
  ])("waits for the server to %s a large configuration file", async (_name, act) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      setTimeout(() => resolve(Response.json({ error: "Backup storage is full." }, { status: 507 })), 60_000);
    })));
    const result = expect(act()).rejects.toThrow("Backup storage is full.");
    await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
  });

  it("waits for a large series correction beyond the ordinary request deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      setTimeout(() => resolve(Response.json({ matched: 250 })), 20_000);
    })));
    const files = Array.from({ length: 250 }, (_, i) => ({ fileId: String(i), itemKey: `existing:${i}` }));
    const result = expect(api.matchSeriesGroup("series-show", "0", files)).resolves.toMatchObject({ matched: 250 });
    await Promise.all([result, vi.advanceTimersByTimeAsync(20_000)]);
  });

  // The server permits 120 seconds for these actions: it restarts each downloader and checks the DNS address of the VPN.
  it.each([
    ["connect", () => api.configureVpn(["usenet", "torrent"], "[Interface]")], ["protect", () => api.protectVpnClient("usenet")],
    ["retry", () => api.reconnectVpn("usenet")], ["disconnect", () => api.disconnectVpn("usenet")],
  ])("shows the answer of the server when a VPN %s needs a minute", async (_name, act) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      setTimeout(() => resolve(Response.json({ error: "Check the DNS address of the VPN file." }, { status: 502 })), 60_000);
    })));
    const result = expect(act()).rejects.toThrow("Check the DNS address of the VPN file.");
    await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
  });

  it("names the silent DNS address of a new VPN file after 16 seconds, when it is for both download programs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      // The server stops the DNS check of each program after 8 seconds: 16.1 seconds in total.
      setTimeout(() => resolve(Response.json({ error: "Torrent and Usenet remain blocked. Verify the provider's endpoint and DNS." }, { status: 502 })), 16_100);
    })));
    const result = expect(api.configureVpn(["usenet", "torrent"], "[Interface]")).rejects.toThrow("Verify the provider's endpoint and DNS.");
    await Promise.all([result, vi.advanceTimersByTimeAsync(16_100)]);
  });

  // The server gives a download client one minute to take a release.
  it.each([
    ["from the search", () => api.grabManagedRelease("movie", "alpha", "release")],
    ["by hand", () => api.createDownload({ kind: "usenet", title: "Alpha", sourceUrl: "https://example.invalid/alpha.nzb" })],
  ])("waits for a slow download client when a person adds a release %s", async (_name, add) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      setTimeout(() => resolve(Response.json({ created: true })), 60_000);
    })));
    const result = expect(add()).resolves.toMatchObject({ created: true });
    await Promise.all([result, vi.advanceTimersByTimeAsync(60_000)]);
  });

  it("times out a request with a friendly error", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    })));

    const pending = api.events();
    const assertion = expect(pending).rejects.toThrow("Tantalar took too long to respond. Please try again.");
    await vi.advanceTimersByTimeAsync(15_000);
    await assertion;
  });

  it("passes query cancellation through to fetch", async () => {
    let fetchSignal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => {
      fetchSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }));
    const controller = new AbortController();
    const pending = api.events({}, { signal: controller.signal }).catch(() => undefined);
    controller.abort();
    await pending;
    expect(fetchSignal?.aborted).toBe(true);
  });

  it("turns a network failure into an actionable message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(api.events()).rejects.toThrow(
      "Could not reach Tantalar. Check that the server is running and try again.",
    );
  });
});
