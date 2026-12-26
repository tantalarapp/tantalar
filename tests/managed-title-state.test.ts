import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const MOVIES = "dev.tantalar.capability.automation.movies";
const SERIES = "dev.tantalar.capability.automation.series";

let kernel: Kernel, root: string, address: string, headers: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-title-state-"));
  kernel = await boot({ env: {}, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("title-admin", "password-admin-1", "admin"));
  headers = { cookie: `tantalar_session=${session.token}` };
});
afterEach(async () => {
  await kernel?.shutdown();
  if (root) await rm(root, { recursive: true, force: true });
});

type Row = { id: string; kind: string; title: string; acquisitionState?: string };
const read = async (path: string) => {
  const response = await fetch(`${address}/api/v1/acquisition/managed${path}`, { headers });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ item: Row; items: Row[] }>;
};

describe("state of a managed title", () => {
  it("is the same on the title page as in the list", async () => {
    const movies = kernel.container.resolve(MOVIES);
    const series = kernel.container.resolve(SERIES);
    const movie = async (title: string, monitored = true) => (await movies.invoke("add-movie", { title, year: 2020, monitored }) as { movieId: string }).movieId;
    const show = async (name: string, monitored = true) => (await series.invoke("add-series", { name, monitored,
      episodes: [{ season: 1, episode: 1, title: "One" }, { season: 1, episode: 2, title: "Two" }] }) as { seriesId: string }).seriesId;

    await movies.invoke("mark-acquired", { movieId: await movie("Complete Film"), guid: "release-1" });
    await movie("Missing Film");
    await movie("Ignored Film", false);
    const complete = await show("Complete Show");
    for (const episodeKey of ["S01E01", "S01E02"]) await series.invoke("mark-acquired", { seriesId: complete, episodeKey });
    await series.invoke("mark-acquired", { seriesId: await show("Partial Show"), episodeKey: "S01E01" });
    await show("Ignored Show", false);

    const { items } = await read("?pageSize=100");
    const list = Object.fromEntries(items.map(item => [item.title, item.acquisitionState]));
    expect(list).toEqual({
      "Complete Film": "available", "Missing Film": "wanted", "Ignored Film": "unmonitored",
      "Complete Show": "available", "Partial Show": "wanted", "Ignored Show": "unmonitored",
    });
    const pages: Record<string, unknown> = {};
    for (const item of items) pages[item.title] = (await read(`/${item.kind}/${item.id}`)).item.acquisitionState;
    expect(pages).toEqual(list);
  }, 30_000);
});
