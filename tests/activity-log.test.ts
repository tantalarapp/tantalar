import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { readActivity, readTimeline, registerActivityLogRoutes } from "../apps/server/src/activity-log.js";

const Fastify = createRequire(new URL("../apps/server/package.json", import.meta.url))("fastify");
const NOW = Date.parse("2026-12-24T15:27:42.500Z");
const MINUTE = 60_000, HOUR = 60 * MINUTE;
let db: Kysely<Db>, root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tantalar-activity-log-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(root, "activity.db") });
  await migrate(db);
});
afterEach(async () => { await db.destroy(); await rm(root, { recursive: true, force: true }); });

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;
async function events(items: { n: number; at: number; type?: string; subject?: string; correlationId?: string }[]) {
  for (let start = 0; start < items.length; start += 500) {
    await db.insertInto("events").values(items.slice(start, start + 500).map(item => ({
      eventId: id(item.n), schemaVersion: 1, type: item.type ?? "dev.tantalar.event.download.progress",
      occurredAt: new Date(item.at).toISOString(), producer: "core", subject: item.subject ?? null,
      correlationId: item.correlationId ?? null, causationId: null, payload: JSON.stringify({ n: item.n }), metadata: null,
    }))).execute();
  }
}
const auditEntry = (n: number, at: number, action = "user.role.changed") => db.insertInto("audit_log").values({
  id: id(n), actorUserId: "u1", actorUsername: "robin", action, targetType: "user", targetId: "u2", detail: '{"role":"admin"}', occurredAt: new Date(at).toISOString(),
}).execute();
const sum = (buckets: readonly { count: number }[]) => buckets.reduce((total, bucket) => total + bucket.count, 0);

describe("activity timeline", () => {
  it("counts the full 24 hours when the newest hour holds more than 500 events", async () => {
    await events([
      ...Array.from({ length: 1_200 }, (_, n) => ({ n, at: NOW - n * 1_000 })),
      { n: 5_000, at: NOW - 23 * HOUR, type: "dev.tantalar.event.library.scan.completed" },
      { n: 5_001, at: NOW - 25 * HOUR },
    ]);
    const timeline = await readTimeline(db, { minutes: "1440", buckets: "96" }, NOW);
    expect(timeline.bucketMs).toBe(15 * MINUTE);
    expect(timeline.from).toBe("2026-12-23T15:15:00.000Z");
    expect(sum(timeline.buckets)).toBe(1_201);
    expect(timeline.buckets[0]).toEqual({ at: "2026-12-23T16:15:00.000Z", category: "Media", count: 1 });
  });

  it("splits a selected period into smaller buckets with an exclusive end", async () => {
    const from = Date.parse("2026-12-24T14:00:00.000Z");
    await events([{ n: 1, at: from }, { n: 2, at: from + 59_999 }, { n: 3, at: from + 14 * MINUTE }, { n: 4, at: from + 15 * MINUTE }]);
    const timeline = await readTimeline(db, { from: new Date(from).toISOString(), to: new Date(from + 15 * MINUTE).toISOString(), buckets: "96" }, NOW);
    expect(timeline.bucketMs).toBe(10_000);
    expect(timeline.buckets.map(bucket => bucket.at)).toEqual(["2026-12-24T14:00:00.000Z", "2026-12-24T14:00:50.000Z", "2026-12-24T14:14:00.000Z"]);
  });

  it("starts buckets at a period that does not fit the bucket size", async () => {
    const at = (clock: string) => Date.parse(`2026-12-24T${clock}Z`);
    await events(["14:14:30", "14:15:30", "16:14:30", "16:15:30"].map((clock, n) => ({ n, at: at(clock) })));
    const period = { from: "2026-12-24T14:15:00.000Z", to: "2026-12-24T16:15:00.000Z" };
    const timeline = await readTimeline(db, { ...period, buckets: "96" }, NOW + HOUR);
    expect(timeline).toMatchObject({ from: period.from, bucketMs: 2 * MINUTE });
    expect(timeline.buckets.map(bucket => [bucket.at, bucket.count])).toEqual([["2026-12-24T14:15:00.000Z", 1], ["2026-12-24T16:13:00.000Z", 1]]);
    expect((await readActivity(db, period, NOW + HOUR)).total).toBe(2);
    // A period that is still open reports the time of the count, not its future end.
    expect((await readTimeline(db, { ...period, buckets: "96" }, NOW)).to).toBe(new Date(NOW + 1).toISOString());
  });

  it("adds audit entries only when asked, and applies event filters", async () => {
    await auditEntry(1, NOW - MINUTE);
    await events([{ n: 2, at: NOW, subject: "job-1", correlationId: "c1" }, { n: 3, at: NOW, type: "dev_tantalar.x" }]);
    expect(sum((await readTimeline(db, { minutes: "5" }, NOW)).buckets)).toBe(2);
    expect(sum((await readTimeline(db, { minutes: "5", audit: "1" }, NOW)).buckets)).toBe(3);
    expect(sum((await readTimeline(db, { minutes: "5", audit: "1", correlationId: "c1" }, NOW)).buckets)).toBe(1);
    expect(sum((await readTimeline(db, { minutes: "5", subject: "job-1" }, NOW)).buckets)).toBe(1);
    // A typed underscore is text, not a wildcard.
    expect(sum((await readTimeline(db, { minutes: "5", typePrefix: "dev_" }, NOW)).buckets)).toBe(1);
  });
});

describe("activity pages", () => {
  it("reaches every event of a dense period with stable pages", async () => {
    await events(Array.from({ length: 1_100 }, (_, n) => ({ n, at: NOW - (n % 7) })));
    await auditEntry(9_000, NOW);
    const seen = new Set<string>();
    let asOf: string | undefined;
    for (let page = 1; page <= 3; page++) {
      const result = await readActivity(db, { audit: "1", page: String(page), pageSize: "500", asOf }, NOW + page);
      asOf ??= result.asOf;
      expect(result.total).toBe(1_101);
      for (const entry of result.entries) seen.add(entry.id);
      // An entry that arrives between two pages does not move the rows.
      await events([{ n: 20_000 + page, at: NOW + 100 + page }]);
    }
    expect(seen.size).toBe(1_101);
  });

  it("filters by period and category and returns the stored record", async () => {
    await events([
      { n: 1, at: NOW - HOUR, type: "dev.tantalar.event.import.completed", subject: "movie-1", correlationId: "c1" },
      { n: 2, at: NOW - HOUR }, { n: 3, at: NOW },
    ]);
    const result = await readActivity(db, {
      from: new Date(NOW - 2 * HOUR).toISOString(), to: new Date(NOW - MINUTE).toISOString(), category: "Media",
    }, NOW);
    expect(result.total).toBe(1);
    expect(result.entries[0]).toEqual({
      id: `event:${id(1)}`, category: "Media", source: "Event", occurredAt: new Date(NOW - HOUR).toISOString(), actor: "core",
      action: "dev.tantalar.event.import.completed", target: "movie-1", correlationId: "c1", detail: { n: 1 },
    });
    expect((await readActivity(db, { category: "Playback" }, NOW)).total).toBe(0);
  });

  it("sorts and searches both logs", async () => {
    await auditEntry(1, NOW - 5);
    await events([{ n: 2, at: NOW, subject: "100%_done" }, { n: 3, at: NOW - 1, type: "dev.tantalar.event.scheduler.job.finished" }]);
    const read = async (query: Record<string, string>) => (await readActivity(db, { audit: "1", ...query }, NOW)).entries.map(entry => entry.category);
    expect(await read({ sort: "category" })).toEqual(["Access", "Acquisition", "Automation"]);
    expect(await read({ sort: "category", desc: "1" })).toEqual(["Automation", "Acquisition", "Access"]);
    expect(await read({})).toEqual(["Acquisition", "Automation", "Access"]);
    expect(await read({ search: "ROBIN" })).toEqual(["Access"]);
    expect(await read({ search: "%_" })).toEqual(["Acquisition"]);
    expect(await read({ sort: "toString" })).toEqual(["Acquisition", "Automation", "Access"]);
    expect(await read({ search: "automation" })).toEqual(["Automation"]);
  });
});

describe("activity routes", () => {
  it("requires an administrator and rejects an invalid range", async () => {
    const server = Fastify();
    registerActivityLogRoutes(server, db, async (req: any, reply: any) => {
      if (req.headers.authorization !== "admin") { reply.code(403).send({ error: "admin only" }); return null; }
      return { userId: "admin" };
    });
    const get = (url: string, authorization = "admin") => server.inject({ url: `/api/v1/system/activity${url}`, headers: { authorization } });
    try {
      expect((await get("", "viewer")).statusCode).toBe(403);
      expect((await get("/timeline?minutes=5", "viewer")).statusCode).toBe(403);
      expect((await get("")).statusCode).toBe(200);
      expect((await get("/timeline?minutes=5")).statusCode).toBe(200);
      for (const url of ["/timeline", "/timeline?from=x&to=y", "/timeline?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z", "?pageSize=501", "?category=Nope"]) {
        expect((await get(url)).statusCode, url).toBe(400);
      }
    } finally { await server.close(); }
  });
});
