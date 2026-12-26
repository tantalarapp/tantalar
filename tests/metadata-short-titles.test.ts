import { beforeEach, describe, expect, it, vi } from "vitest";

// Runs the real plugin code in this process, so that the test controls the transport.
type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
type Plugin = { mount(ctx: unknown): Promise<void> | void; handlers: Record<string, Handler> };
const captured = vi.hoisted(() => ({ plugins: [] as unknown[] }));
vi.mock("@tantalar/plugin-sdk", async (original) => ({
  ...(await original() as object),
  runPlugin: (plugin: unknown) => { captured.plugins.push(plugin); },
}));
const METADATA = "dev.tantalar.capability.metadata-provider";

/** The plugin with a provider that gives `answer`. `urls` has each request. */
async function load(config: Record<string, unknown>, answer: () => { status: number; body: string }) {
  const urls: URL[] = [];
  const plugin = await import("../plugins/metadata-tmdb-tvdb/src/plugin.js") as unknown as { setTransport(next: unknown): unknown };
  plugin.setTransport(async (url: string) => { urls.push(new URL(url)); return answer(); });
  const mounted = captured.plugins.at(-1) as Plugin;
  await mounted.mount({ config: { fixtureMode: false, ...config }, emit: async () => {}, log: () => {}, invoke: async () => ({}), storage: { get: async () => null, put: async () => {} } });
  return { urls, invoke: mounted.handlers[METADATA]! };
}
beforeEach(() => { vi.resetModules(); captured.plugins.length = 0; });

describe("metadata search for a title of one character", () => {
  const hit = (id: number, title: string) => ({ id, title, overview: "", release_date: "1931-05-11" });

  it("sends the search with the year and puts exact titles first", async () => {
    const { urls, invoke } = await load({ apiKey: "test-key" }, () => ({ status: 200, body: JSON.stringify({ results: [hit(1, "Moana"), hit(2, "Mulan"), hit(832, "M")] }) }));
    const found = await invoke("search", { kind: "movie", query: "M", year: 1931, limit: 2 }) as { candidates: Array<{ externalId: string }> };
    expect(found.candidates.map(item => item.externalId)).toEqual(["tmdb-832", "tmdb-1"]);
    expect(urls[0]!.searchParams.get("query")).toBe("M");
    expect(urls[0]!.searchParams.get("year")).toBe("1931");
    await invoke("search", { kind: "series", query: "V", year: 2009 });
    expect(urls[1]!.searchParams.get("first_air_date_year")).toBe("2009");
    await expect(invoke("search", { kind: "movie", query: " " })).rejects.toThrow("at least 1 character");
    expect(urls).toHaveLength(2);
  });

  it("does not report the provider as unavailable when an older gateway refuses the search", async () => {
    const { urls, invoke } = await load({}, () => ({ status: 400, body: "{}" }));
    await expect(invoke("search", { kind: "movie", query: "M", year: 1931 })).rejects.toThrow("query must contain at least 2 characters");
    expect(urls).toHaveLength(1);
    expect(await invoke("status", {})).not.toHaveProperty("lastError");
  });
});
