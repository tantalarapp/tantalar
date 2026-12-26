import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

let kernel: Kernel, root: string;
afterEach(async () => { await kernel?.shutdown(); await rm(root, { recursive: true, force: true }); });

it("the missing media search says that no indexer can search", async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-no-indexer-"));
  // The container image removes the fixture indexer of the source tree.
  kernel = await boot({ env: {}, cliOverrides: { plugins: { set: { "dev.tantalar.plugin.fixture-indexer": { enabled: false } } }, server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  await kernel.container.resolve("dev.tantalar.capability.automation.movies").invoke("add-movie", { title: "Arrival", year: 2016, monitored: true });
  const job = (await kernel.scheduler.listJobs()).find((row) => row.name === "Missing media search")!;
  await kernel.scheduler.runNow(job.jobKey);
  expect((await kernel.scheduler.listRuns(job.jobKey)).runs[0]).toMatchObject({ state: "skipped", outcome: "No indexer allows automatic search." });
});
