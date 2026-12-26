import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Kysely } from "kysely";
import { MAX_TRANSFER_COUNTERS, TransferMeter, validateTransferUsageReport, type TransferUsageReport } from "@tantalar/contracts";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { DOWNLOAD_USAGE_OWNER, DownloadUsageRecorder, shiftDay, usageDay } from "../apps/server/src/download-usage.js";

const CAP = "dev.tantalar.capability.download-client";
const USENET = "dev.tantalar.plugin.usenet-native";
const TORRENT = "dev.tantalar.plugin.torrent-native";

type Answer = TransferUsageReport | Error;

function client(container: ServiceContainer, pluginId: string, answer: () => Answer) {
  const calls = { count: 0 };
  container.register({
    pluginId,
    capability: CAP,
    invoke: async (operation) => {
      calls.count += 1;
      if (operation !== "transfer-usage") throw new Error(`invalid_request: unknown operation ${operation}`);
      const value = answer();
      if (value instanceof Error) throw value;
      return value;
    },
  });
  return calls;
}

const usenet = (session: string, primary: number, fill = 0): TransferUsageReport => ({
  session,
  counters: [
    { kind: "usenet", key: "primary", name: "Primary", bytes: primary },
    ...(fill ? [{ kind: "usenet" as const, key: "fill", name: "Fill", bytes: fill }] : []),
  ],
});

async function usageRows(db: Kysely<Db>) {
  return db.selectFrom("plugin_documents").select(["docKey", "doc"]).where("pluginId", "=", DOWNLOAD_USAGE_OWNER).orderBy("docKey").execute();
}

describe("transfer meter contract", () => {
  it("keeps bytes past the counter limit in one overflow counter", () => {
    const meter = new TransferMeter("s1");
    for (let i = 0; i < MAX_TRANSFER_COUNTERS + 5; i++) meter.add("usenet", `server-${i}`, `Server ${i}`, 10);
    const report = validateTransferUsageReport(meter.report());
    expect(report.counters).toHaveLength(MAX_TRANSFER_COUNTERS);
    expect(report.counters.reduce((sum, c) => sum + c.bytes, 0)).toBe((MAX_TRANSFER_COUNTERS + 5) * 10);
    expect(report.counters.at(-1)).toMatchObject({ name: "Other providers", bytes: 60 });
  });

  it("rejects malformed reports", () => {
    expect(() => validateTransferUsageReport({ session: "s", counters: [{ kind: "usenet", key: "a", name: "A", bytes: -1 }] })).toThrow();
    expect(() => validateTransferUsageReport({ session: "s", counters: [
      { kind: "usenet", key: "a", name: "A", bytes: 1 }, { kind: "usenet", key: "a", name: "A", bytes: 2 },
    ] })).toThrow(/duplicated/);
    expect(() => validateTransferUsageReport({ session: "s\n", counters: [] })).toThrow();
  });
});

describe("download usage recorder", () => {
  let db: Kysely<Db>;
  let container: ServiceContainer;
  let now: number;
  let logs: string[];
  let recorder: DownloadUsageRecorder;
  const tzBefore = process.env.TZ;

  beforeEach(async () => {
    db = await openDatabase({ dialect: "sqlite", sqlitePath: ":memory:" });
    await migrate(db);
    container = new ServiceContainer();
    now = new Date(2026, 11, 16, 12, 0, 0).getTime();
    logs = [];
    recorder = new DownloadUsageRecorder({ db, container, now: () => now, log: (message) => logs.push(message) });
  });

  afterEach(async () => {
    process.env.TZ = tzBefore;
    await db.destroy();
  });

  it("counts only new bytes across duplicates, restarts and resets, and makes no write while idle", async () => {
    let answer: Answer = usenet("a", 100, 40);
    client(container, USENET, () => answer);
    await recorder.sample();
    await recorder.sample(); // duplicate report
    answer = usenet("a", 250, 40);
    await recorder.sample();
    answer = usenet("b", 30); // plugin restart: new session from zero
    await recorder.sample();
    answer = usenet("b", 10); // counter reset inside the session
    await recorder.sample();
    await recorder.flush();
    const history = await recorder.history(1);
    expect(history.providers).toEqual([
      { id: `${USENET}|primary`, kind: "usenet", name: "Primary", totalBytes: 250 + 30 + 10 },
      { id: `${USENET}|fill`, kind: "usenet", name: "Fill", totalBytes: 40 },
    ]);
    const rows = await usageRows(db);
    expect(rows.map(row => row.docKey)).toEqual([usageDay(now)]);
    const updatedAt = (await db.selectFrom("plugin_documents").select("updatedAt").where("pluginId", "=", DOWNLOAD_USAGE_OWNER).executeTakeFirstOrThrow()).updatedAt;
    // Idle: the same counters again add nothing and write nothing.
    await recorder.sample();
    await recorder.flush();
    expect((await db.selectFrom("plugin_documents").select("updatedAt").where("pluginId", "=", DOWNLOAD_USAGE_OWNER).executeTakeFirstOrThrow()).updatedAt).toBe(updatedAt);
    expect((await recorder.history(1)).totalBytes).toBe(330);
  });

  it("keeps bytes after a failed save and counts them once", async () => {
    client(container, USENET, () => usenet("a", 500));
    await recorder.sample();
    await sql`CREATE TRIGGER usage_fail BEFORE INSERT ON plugin_documents BEGIN SELECT RAISE(ABORT, 'disk full'); END`.execute(db);
    await recorder.flush();
    expect(await usageRows(db)).toHaveLength(0);
    expect((await recorder.history(1)).totalBytes).toBe(500);
    await sql`DROP TRIGGER usage_fail`.execute(db);
    await recorder.flush();
    await recorder.flush();
    expect((await recorder.history(1)).totalBytes).toBe(500);
    expect(JSON.parse(String((await usageRows(db))[0]!.doc))).toEqual({ version: 1, providers: { [`${USENET}|primary`]: { kind: "usenet", name: "Primary", bytes: 500 } } });
  });

  it("does not count a byte twice when history runs during a save", async () => {
    let bytes = 0;
    client(container, USENET, () => usenet("a", bytes));
    for (let i = 1; i <= 5; i++) {
      bytes = i * 100;
      await recorder.sample();
      const [, history] = await Promise.all([recorder.flush(), recorder.history(1)]);
      expect(history.totalBytes).toBe(bytes);
    }
  });

  it("reports aggregate speed, and no speed while a client is unavailable or after it recovers", async () => {
    let torrentBytes = 0;
    let torrentDown = false;
    let primary = 0;
    client(container, USENET, () => usenet("a", primary));
    client(container, TORRENT, () => torrentDown
      ? new Error("capability-unavailable: secret-host.example password=hunter2")
      : { session: "t", counters: [{ kind: "torrent", key: "peers", name: "Torrent peers", bytes: torrentBytes }] });
    expect(recorder.speed().bytesPerSecond).toBeNull();
    await recorder.sample(); // baseline
    expect(recorder.speed().bytesPerSecond).toBeNull();
    for (let i = 0; i < 3; i++) {
      now += 2_000;
      primary += 2_000_000;
      torrentBytes += 1_000_000;
      await recorder.sample();
    }
    expect(recorder.speed().bytesPerSecond).toBe(1_500_000);
    // Idle clients measure 0 B/s.
    now += 2_000;
    await recorder.sample();
    expect(recorder.speed().bytesPerSecond).toBe(1_125_000);
    // An unavailable client hides its bytes: no fabricated 0 B/s.
    torrentDown = true;
    now += 2_000;
    torrentBytes += 8_000_000;
    await recorder.sample();
    expect(recorder.speed().bytesPerSecond).toBeNull();
    // Recovery: the catch-up bytes are a baseline, not a spike.
    torrentDown = false;
    now += 2_000;
    await recorder.sample();
    expect(recorder.speed().bytesPerSecond).toBeNull();
    now += 2_000;
    primary += 400;
    await recorder.sample();
    expect(recorder.speed().bytesPerSecond).toBe(200);
    // The missed bytes still count in the history.
    expect((await recorder.history(1)).providers.find(p => p.kind === "torrent")?.totalBytes).toBe(11_000_000);
    // Sampling stopped: stale speed is unknown.
    now += 10_000;
    expect(recorder.speed().bytesPerSecond).toBeNull();
    expect(logs.join("\n")).not.toMatch(/hunter2|secret-host/);
    expect(logs).toHaveLength(1);
  });

  it("keeps 5 minutes of speed and disk samples while nobody asks, and gives only the part after a time", async () => {
    let primary = 0;
    let down = false;
    let usedBytes = 100;
    client(container, USENET, () => down ? new Error("offline") : usenet("a", primary));
    recorder = new DownloadUsageRecorder({ db, container, now: () => now, disk: async () => ({ kind: "usenet", usedBytes, totalBytes: 1_000 }) });
    expect(recorder.recent()).toEqual([]);
    const start = now;
    await recorder.tick(); // baseline: no speed yet
    for (let i = 0; i < 3; i++) {
      now += 2_000;
      primary += 2_000;
      usedBytes += 1;
      await recorder.tick();
    }
    down = true;
    now += 2_000;
    await recorder.tick();
    const at = (ms: number) => new Date(start + ms).toISOString();
    expect(recorder.recent().map(sample => [sample.sampledAt, sample.bytesPerSecond, sample.downloadDisk?.usedBytes])).toEqual([
      [at(0), null, 100], [at(2_000), 1_000, 101], [at(4_000), 1_000, 102], [at(6_000), 1_000, 103], [at(8_000), null, 103],
    ]);
    expect(recorder.recent(start + 4_000).map(sample => sample.sampledAt)).toEqual([at(6_000), at(8_000)]);
    expect(recorder.recent(start + 8_000)).toEqual([]);
    now = start + 5 * 60_000 + 4_000;
    expect(recorder.recent().map(sample => sample.sampledAt)).toEqual([at(4_000), at(6_000), at(8_000)]);
    await recorder.tick();
    now += 5 * 60_000;
    expect(recorder.recent()).toHaveLength(1);
    // The clock goes back: the times stay in order.
    await recorder.tick();
    now -= 1_000;
    await recorder.tick();
    const times = recorder.recent().map(sample => sample.sampledAt);
    expect(times.at(-1)).toBe(new Date(now).toISOString());
    expect(times).toEqual([...new Set(times)].sort());
  });

  it("counts and saves bytes while the disk does not answer, and starts no second disk read", async () => {
    let primary = 0;
    let reads = 0;
    let answerDisk = (_reading: null) => {};
    client(container, USENET, () => usenet("a", primary));
    recorder = new DownloadUsageRecorder({ db, container, now: () => now, disk: () => { reads += 1; return new Promise(resolve => { answerDisk = resolve; }); } });
    const ticks = [];
    for (let i = 0; i < 40; i++) {
      now += 2_000;
      primary += 1_000;
      ticks.push(recorder.tick());
      await recorder.sample();
    }
    await expect.poll(async () => (await usageRows(db)).length).toBe(1);
    expect(reads).toBe(1);
    expect(recorder.speed().bytesPerSecond).toBe(500);
    expect((await recorder.history(1)).totalBytes).toBe(40_000);
    answerDisk(null);
    await Promise.all(ticks);
    expect(recorder.recent()).toHaveLength(1);
  });

  it("reports no speed without a measuring client and asks a client without the operation rarely", async () => {
    const calls = client(container, "dev.tantalar.plugin.sabnzbd", () => new Error("invalid_request: unknown operation transfer-usage"));
    for (let i = 0; i < 5; i++) {
      now += 2_000;
      await recorder.sample();
    }
    expect(calls.count).toBe(1);
    expect(recorder.speed().bytesPerSecond).toBeNull();
    now += 10 * 60_000;
    await recorder.sample();
    expect(calls.count).toBe(2);
    const external = ["dev.tantalar.plugin.sabnzbd"];
    expect(await recorder.history(7)).toMatchObject({ measuring: false, excludedClients: external });
    expect(recorder.speed()).toMatchObject({ measuring: false, excludedClients: external });
    client(container, USENET, () => usenet("s", 0));
    await recorder.sample();
    now += 2_000;
    await recorder.sample();
    expect(recorder.speed()).toMatchObject({ measuring: true, bytesPerSecond: 0, excludedClients: external });
    expect(await recorder.history(7)).toMatchObject({ measuring: true, excludedClients: external });
  });

  it("rejects cumulative counter churn past the session limit", async () => {
    let batch = 0;
    client(container, USENET, () => ({ session: "s", counters: Array.from({ length: MAX_TRANSFER_COUNTERS },
      (_, i) => ({ kind: "usenet" as const, key: batch + "-" + i, name: "Primary", bytes: 1 })) }));
    await recorder.sample();
    batch++;
    await recorder.sample();
    expect((await recorder.history(1)).providers).toHaveLength(MAX_TRANSFER_COUNTERS);
    expect(recorder.speed().excludedClients).toEqual([USENET]);
  });

  it("splits bytes by local calendar day and keeps day ranges correct over DST", async () => {
    process.env.TZ = "Europe/London";
    let bytes = 0;
    client(container, USENET, () => usenet("a", bytes));
    // 29 March 2027, 00:30 BST. Clocks went forward on 28 March, so that day had 23 hours.
    now = new Date("2027-03-28T23:30:00Z").getTime();
    expect(usageDay(now)).toBe("2027-03-29");
    expect(shiftDay(now, -1)).toBe("2027-03-28");
    const lateSunday = new Date("2027-03-28T22:59:00Z").getTime();
    const earlySaturday = new Date("2027-03-27T00:30:00Z").getTime();
    for (const [at, total] of [[earlySaturday, 100], [lateSunday, 300], [now, 600]] as const) {
      now = at;
      bytes = total;
      await recorder.sample();
    }
    await recorder.flush();
    const history = await recorder.history(2);
    expect(history.days.map(day => [day.date, day.totalBytes])).toEqual([["2027-03-29", 300], ["2027-03-28", 200]]);
    expect((await recorder.history(3)).days.map(day => day.date)).toEqual(["2027-03-29", "2027-03-28", "2027-03-27"]);
  });

  it("removes days past retention once a day", async () => {
    await db.insertInto("plugin_documents").values([
      { pluginId: DOWNLOAD_USAGE_OWNER, docKey: shiftDay(now, -401), doc: "{}", updatedAt: "x" },
      { pluginId: DOWNLOAD_USAGE_OWNER, docKey: shiftDay(now, -399), doc: "{}", updatedAt: "x" },
    ]).execute();
    client(container, USENET, () => usenet("a", 5));
    await recorder.sample();
    await recorder.flush();
    expect((await usageRows(db)).map(row => row.docKey)).toEqual([shiftDay(now, -399), usageDay(now)]);
  });

  it("takes a final sample and saves it on stop", async () => {
    let bytes = 100;
    client(container, USENET, () => usenet("a", bytes));
    await recorder.sample();
    const pending = recorder.flush();
    bytes = 900;
    await recorder.stop();
    await pending;
    expect(JSON.parse(String((await usageRows(db))[0]!.doc)).providers[`${USENET}|primary`].bytes).toBe(900);
  });
});
