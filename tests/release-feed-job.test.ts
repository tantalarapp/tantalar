import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { migrate, openDatabase } from "@tantalar/db";
import { IndexerSettingsService } from "../apps/server/src/indexer-settings.js";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

let kernel: Kernel | undefined, root: string, server: Server;
afterEach(async () => { await kernel?.shutdown(); server.close(); await rm(root, { recursive: true, force: true }); });

it("the job of a started server reads the new uploads of a saved indexer with one request", async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-feed-job-"));
  const requests: URL[] = [];
  server = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    requests.push(url);
    response.end(`<rss><channel><item><title>Paper.Lantern.2019.1080p.WEB-DL</title><guid>one</guid><enclosure url="http://127.0.0.1:1/one.nzb" length="4000000000"/></item>`
      + `<item><title>Other.Film.2020.1080p.WEB-DL</title><guid>two</guid><enclosure url="http://127.0.0.1:1/two.nzb" length="4000000000"/></item></channel></rss>`);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const sqlite = { path: join(root, "test.db") };
  const db = await openDatabase({ dialect: "sqlite", sqlitePath: sqlite.path });
  await migrate(db);
  await new IndexerSettingsService(db).add({ name: "Example", protocol: "newznab", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "fixture" });
  await db.destroy();

  kernel = await boot({ env: {}, cliOverrides: { plugins: { set: { "dev.tantalar.plugin.fixture-indexer": { enabled: false } } }, server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite } } });
  await kernel.container.resolve("dev.tantalar.capability.automation.movies").invoke("add-movie", { title: "Paper Lantern", year: 2019, monitored: true, availableAt: "2019-05-01", minimumAvailability: "released" });
  requests.length = 0;
  const job = (await kernel.scheduler.listJobs()).find((row) => row.name === "New uploads check")!;
  expect(job).toMatchObject({ jobKey: "core::release-feed", schedule: "every 15m", enabled: 1 });
  await kernel.scheduler.runNow(job.jobKey);
  expect((await kernel.scheduler.listRuns(job.jobKey)).runs[0]).toMatchObject({ outcome: expect.stringMatching(/^2 new uploads from 1 indexer, 1 title matched,/) });
  expect(requests.map(url => [url.pathname, url.searchParams.get("t"), url.searchParams.get("cat"), url.searchParams.has("q")])).toEqual([["/api", "search", "2000,5000", false]]);
});
