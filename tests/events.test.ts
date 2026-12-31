import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { Kysely } from "kysely";
import { EventBus } from "../apps/server/src/events.js";
import { uuidv7 } from "@tantalar/contracts";

let db: Kysely<Db>;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-events-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "test.db") });
  await migrate(db);
});

afterAll(async () => {
  try {
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

describe("event bus + append-only log (ADR-0007)", () => {
  it("append precedes fan-out and the envelope round-trips", async () => {
    const bus = new EventBus(db);
    const seen: string[] = [];
    const unsub = bus.subscribe("dev.tantalar.event.", async (env) => {
      // By fan-out time, the event must already be readable from the log.
      const rows = await bus.read({ correlationId: env.correlationId });
      if (rows.some((r) => r.eventId === env.eventId)) seen.push(env.eventId);
    });
    const env = await bus.publish({
      type: "dev.tantalar.event.test.appended",
      producer: "core",
      payload: { n: 1 },
      correlationId: "corr-1",
    });
    unsub();
    expect(seen).toEqual([env.eventId]);
  });

  it("duplicate eventId appends are idempotent", async () => {
    const bus = new EventBus(db);
    const before = await bus.count();
    const id = uuidv7();
    await bus.publish({ type: "dev.tantalar.event.test.dup", producer: "core", eventId: id });
    await bus.publish({ type: "dev.tantalar.event.test.dup", producer: "core", eventId: id });
    expect(await bus.count()).toBe(before + 1);
  });

  it("makes IDs that hold their time and the version of the standard, and never two equal ones", () => {
    const now = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    const ids = Array.from({ length: 1000 }, () => uuidv7(now));
    const time = now.toString(16).padStart(12, "0");
    for (const id of ids) expect(id).toMatch(new RegExp(`^${time.slice(0, 8)}-${time.slice(8)}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`));
    expect(new Set(ids).size).toBe(ids.length);
    expect(uuidv7(5).startsWith("00000000-0005-7")).toBe(true);
  });

  it("replay filters by type prefix, subject, correlation, and cursor", async () => {
    const bus = new EventBus(db);
    const e1 = await bus.publish({
      type: "dev.tantalar.event.replay.a",
      producer: "core",
      subject: "s1",
      correlationId: "rc1",
      payload: {},
    });
    await bus.publish({
      type: "dev.tantalar.event.other.b",
      producer: "core",
      subject: "s2",
      payload: {},
    });
    await bus.publish({
      type: "dev.tantalar.event.replay.c",
      producer: "core",
      subject: "s1",
      correlationId: "rc1",
      causationId: e1.eventId,
      payload: {},
    });

    const byType = await bus.read({ typePrefix: "dev.tantalar.event.replay." });
    expect(byType.length).toBe(2);
    const byCorrelation = await bus.read({ correlationId: "rc1" });
    expect(byCorrelation.length).toBe(2);
    expect(byCorrelation[1]?.causationId).toBe(e1.eventId); // chain preserved
    const bySubject = await bus.read({ subject: "s1" });
    expect(bySubject.length).toBe(2);
    const byCursor = await bus.read({ afterEventId: e1.eventId, correlationId: "rc1" });
    expect(byCursor.length).toBe(1);
  });

  it("a failing subscriber does not block the producer", async () => {
    const bus = new EventBus(db);
    bus.subscribe("dev.tantalar.event.boom.", () => {
      throw new Error("subscriber exploded");
    });
    const env = await bus.publish({
      type: "dev.tantalar.event.boom.x",
      producer: "core",
    });
    expect(env.eventId).toBeTruthy();
  });

  it("fanout is non-blocking so a slow subscriber does not block other subscribers or stall the producer", async () => {
    const bus = new EventBus(db, { fanoutTimeoutMs: 50 });
    const order: string[] = [];
    let releaseSlow!: () => void;
    const slowDone = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const unsubSlow = bus.subscribe("dev.tantalar.event.nonblock.", async () => {
      order.push("slow-start");
      await slowDone;
      order.push("slow-end");
    });
    const unsubFast = bus.subscribe("dev.tantalar.event.nonblock.", () => {
      order.push("fast");
    });
    const started = Date.now();
    try {
      await bus.publish({ type: "dev.tantalar.event.nonblock.ping", producer: "core" });
      const elapsed = Date.now() - started;
      expect(order).toEqual(["slow-start", "fast"]);
      expect(elapsed).toBeLessThan(500);
    } finally {
      releaseSlow();
      unsubSlow();
      unsubFast();
    }
  });
});
