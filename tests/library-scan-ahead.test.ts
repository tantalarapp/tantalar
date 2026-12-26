/**
 * A scan asks the provider about the next films before it reaches them. The
 * matches, the number of requests and the errors stay the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LibraryRepository } from "@tantalar/db";
import { boot, type Kernel } from "../apps/server/src/kernel.js";
import { identificationPacing } from "../apps/server/src/metadata-pacing.js";

vi.mock("../apps/server/src/media-probe.js", async original => ({ ...await original<object>(),
  probeMedia: async () => ({ summary: { durationMs: 6_000_000, videoCodec: "h264", audioTracks: [] }, detail: { durationMs: 6_000_000, streams: [{ index: 0, type: "video" }] } }) }));

const film = (index: number) => ({ kind: "movie", name: `Quiet Signal ${index}`, year: 2001, provider: "tmdb", externalId: `tmdb-${index}` });
const file = (index: number, copy = "") => `Quiet Signal ${index} (2001)/Quiet Signal ${index} (2001)${copy}.mkv`;
const all = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

let dir: string, kernel: Kernel, library: string, headers: Record<string, string>, address: string, id: string;
let asked: string[], active: number, most: number, before: (request: string) => void;
const pacing = { ...identificationPacing };

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "tantalar-scan-ahead-")));
  asked = []; active = 0; most = 0; before = () => {}; id = "";
  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false }, plugins: { requiredCapabilities: [] },
    database: { dialect: "sqlite", sqlite: { path: join(dir, "kernel.db") } } } });
  const provide = (name: string, invoke: (operation: string, payload: any) => Promise<unknown>) =>
    kernel.container.register({ pluginId: name, capability: `dev.tantalar.capability.${name}`, invoke });
  provide("metadata-provider", async (operation, payload) => {
    const request = `${operation} ${payload.query ?? payload.externalId}`;
    asked.push(request);
    most = Math.max(most, ++active);
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      before(request);
      const index = Number(/(\d+)$/.exec(request)![1]);
      return operation === "search" ? { candidates: [film(index)] } : { found: true, metadata: film(index), episodes: [] };
    } finally { active--; }
  });
  provide("automation.movies", async (operation, payload) => operation === "list-movies" ? { movies: [] } : { movieId: `movie-${payload.externalId}` });
  provide("serving", async () => ({ registered: true }));
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
  library = join(dir, "films");
  await mkdir(library);
});
afterEach(async () => { Object.assign(identificationPacing, pacing); await kernel.shutdown(); await rm(dir, { recursive: true, force: true }); });

async function scan(files: string[]) {
  for (const path of files) {
    await mkdir(dirname(join(library, path)), { recursive: true });
    await writeFile(join(library, path), "video bytes");
  }
  id ||= (await new LibraryRepository(kernel.db).create({ name: "Films", rootPath: library, kind: "movie" })).id;
  const response = await fetch(`${address}/api/v1/libraries/${id}/rescan`, { method: "POST", headers, body: "{}" });
  expect(response.status).toBe(200);
  return await response.json() as { checked: number; errors: string[] };
}
const keys = async () => Object.fromEntries((await kernel.db.selectFrom("media_catalog").select(["path", "itemKey"]).execute())
  .map(row => [row.path.slice(library.length + 1), row.itemKey]));

describe("a library scan with new films", () => {
  it("looks up the next films at the same time, with one search and one details request for each film", async () => {
    expect(await scan(all(20).map(index => file(index)))).toMatchObject({ checked: 20, errors: [] });
    expect(await keys()).toEqual(Object.fromEntries(all(20).map(index => [file(index), `movie-tmdb-${index}`])));
    expect(asked).toHaveLength(40);
    expect(new Set(asked).size).toBe(40);
    expect(most).toBeGreaterThan(4);
    expect(most).toBeLessThanOrEqual(9);
    // Matched films need no request in the next scan.
    asked = [];
    await scan([]);
    expect(asked).toEqual([]);
  });

  it("asks again for a film whose early lookup failed", async () => {
    let refused = 0;
    before = request => { if (request === "search Quiet Signal 5" && !refused++) throw new Error("unavailable: provider request failed"); };
    await scan(all(6).map(index => file(index)));
    expect((await keys())[file(5)]).toBe("movie-tmdb-5");
    expect(asked.filter(request => request === "search Quiet Signal 5")).toHaveLength(2);
  });

  it("waits for the request limit in early lookups too", async () => {
    const waits: number[] = [];
    identificationPacing.sleep = async ms => { waits.push(ms); };
    let refused = 0;
    before = request => { if (request.startsWith("search") && refused++ < 5) throw new Error("deferred: background metadata budget in use; retry_after_ms=1500"); };
    await scan(all(6).map(index => file(index)));
    expect(Object.values(await keys()).sort()).toEqual(all(6).map(index => `movie-tmdb-${index}`));
    expect(waits).toEqual([1500, 1500, 1500, 1500, 1500]);
  });

  it("sends no request for a second copy of a matched film", async () => {
    await scan([file(1)]);
    asked = [];
    await scan([file(1, " - 720p"), file(2)]);
    expect(asked.sort()).toEqual(["details tmdb-2", "search Quiet Signal 2"]);
    expect((await keys())[file(1, " - 720p")]).toMatch(/^existing:/);
  });
});
