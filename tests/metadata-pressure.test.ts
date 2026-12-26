import { describe, expect, it } from "vitest";
import {
  BACKGROUND_REQUESTS_PER_WINDOW, CLAIM_GRACE_MS, DEFAULT_COOLDOWN_MS, DIRECT_PACE, PRESSURE_WINDOW_MS, RequestPressure, retryAfterMs,
} from "../plugins/metadata-tmdb-tvdb/src/pressure.js";

/**
 * Controlled time. A scan looks up `shows` shows of 1 to 3 seasons, one after another: a search, the show page and
 * each season page. A deferred call waits retry_after_ms (at least 1 s), as the server does.
 */
async function scanShows(limit: number, shows: number) {
  let now = 0;
  let requests = 0;
  let deferrals = 0;
  const pressure = new RequestPressure(() => now, limit);
  const paced = async (call: () => Promise<void>) => {
    for (;;) {
      try { return await call(); } catch (error) {
        const wait = /^deferred: .*retry_after_ms=(\d+)/.exec((error as Error).message);
        if (!wait) throw error;
        deferrals++;
        now += Math.max(1_000, Number(wait[1]));
      }
    }
  };
  const seasons = Array.from({ length: shows }, (_, index) => [1, 2, 3, 1, 2][index % 5]!);
  for (const [index, count] of seasons.entries()) {
    await paced(async () => {
      const wait = pressure.admit("background");
      if (wait) throw new Error(`deferred: background metadata budget in use; retry_after_ms=${wait}`);
      requests++;
    });
    await paced(() => pressure.withSeries(`tmdb-${index}`, async (send, reserve) => {
      send();
      requests++;
      now += 200;
      reserve(count);
      for (let season = 0; season < count; season++) { send(); requests++; }
      now += 200;
    }));
  }
  return { requests, deferrals, ms: now };
}

describe("metadata request pressure", () => {
  it("starts a series with one held slot and reserves only the seasons it lists", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now);
    expect(pressure.admit("background", 97)).toBe(0);
    // 97 sent: 3 slots stay. A fixed reservation of 51 slots would defer this lookup for a full window.
    const calls: string[] = [];
    await pressure.withSeries("tmdb-1", async (send, reserve) => {
      send();
      calls.push("show");
      reserve(2);
      send();
      send();
      calls.push("season 1", "season 2");
    });
    expect(calls).toEqual(["show", "season 1", "season 2"]);
    // 100 sent: the next slot frees when the requests from t=0 expire.
    expect(pressure.admit("background")).toBe(60_000);
  });

  it("holds reserved seasons across awaits and releases unused slots on failure", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now);
    await expect(pressure.withSeries("tmdb-1", async (send, reserve) => {
      send();
      reserve(10);
      await Promise.resolve();
      // 1 sent and 10 held: 89 slots stay for other background work.
      expect(pressure.admit("background", 89)).toBe(0);
      expect(pressure.admit("background")).toBeGreaterThan(0);
      expect(pressure.admit("interactive")).toBe(0);
      pressure.limited("10");
      send();
    })).rejects.toThrow(/deferred: provider cooldown; retry_after_ms=10000/);
    now = 60_000;
    // The 10 held slots were released: only the 91 sent requests at t=0 counted, and they expired.
    expect(pressure.admit("background", 100)).toBe(0);
  });

  it("counts a full series at the time each page starts", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now);
    await pressure.withSeries("tmdb-1", async (send, reserve) => {
      send();
      now += 1_000;
      reserve(50);
      for (let season = 1; season <= 50; season++) send();
    });
    now = 60_000;
    // The show page from t=0 expired. The 50 season pages from t=1 s still count.
    expect(pressure.admit("background", 50)).toBe(0);
    expect(pressure.admit("background")).toBe(1_000);
  });

  it("refuses a season page that was not reserved when no slot is free", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 3);
    await expect(pressure.withSeries("tmdb-1", async (send, reserve) => {
      send();
      reserve(2);
      send();
      send();
      send();
    })).rejects.toThrow(/^deferred: background metadata budget in use; retry_after_ms=60000$/);
    // A later free slot lets one extra page through, for example a fallback show page.
    now = 60_000;
    await pressure.withSeries("tmdb-2", async send => { send(); send(); });
  });

  it("defers seasons that do not fit and keeps their room for the retry, so smaller work cannot starve it", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 10);
    pressure.admit("background", 5);
    now = 10_000;
    const sent: string[] = [];
    const big = () => pressure.withSeries("tmdb-big", async (send, reserve) => {
      send();
      sent.push("big show");
      reserve(8);
      for (let season = 1; season <= 8; season++) send();
      sent.push("big seasons");
    });
    // 6 of 10 used: the 8 seasons do not fit. The retry needs the show page and 8 seasons: 9 fit when the first 5 expire.
    await expect(big()).rejects.toThrow(/^deferred: background metadata budget in use; retry_after_ms=50000$/);
    expect(sent).toEqual(["big show"]);
    // 5 slots expire at 60 s. Without the claim, a small show would take them and the big show would wait again.
    now = 60_000;
    expect(pressure.admit("background")).toBeGreaterThan(0);
    await expect(pressure.withSeries("tmdb-small", async send => { send(); })).rejects.toThrow(/^deferred:/);
    // Operator searches do not wait for the claim.
    expect(pressure.admit("interactive")).toBe(0);
    // Interactive sent 1 more, so the full 9 fit only when the big show page from 10 s expires.
    now = 70_000;
    await big();
    expect(sent).toEqual(["big show", "big show", "big seasons"]);
  });

  it("excludes the unused show slot from the delay when a lookup shares a request", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 5);
    pressure.admit("background", 2);
    now = 20_000;
    pressure.admit("background");
    now = 30_000;
    // The shared show page needed no send. The retry needs four slots, available at 60 s.
    await expect(pressure.withSeries("shared", async (_send, reserve) => reserve(3))).rejects.toThrow(/retry_after_ms=30000$/);
  });

  it("keeps a claim when an operator search delays the retry by another window", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 5);
    pressure.admit("background");
    const lookup = () => pressure.withSeries("show", async (send, reserve) => {
      send();
      reserve(4);
      for (let season = 0; season < 4; season++) send();
    });
    await expect(lookup()).rejects.toThrow(/retry_after_ms=60000$/);
    now = 60_000;
    pressure.admit("interactive");
    await expect(lookup()).rejects.toThrow(/retry_after_ms=60000$/);
    now = 120_000;
    expect(pressure.admit("background")).toBeGreaterThan(0);
    await lookup();
  });

  it("defers seasons during a provider cooldown without a claim", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 10);
    await expect(pressure.withSeries("tmdb-1", async (send, reserve) => {
      send();
      pressure.limited("5");
      reserve(3);
    })).rejects.toThrow(/^deferred: provider cooldown; retry_after_ms=5000; limiter=unknown$/);
    now = 5_000;
    expect(pressure.admit("background", 9)).toBe(0);
  });

  it("drops a claim whose lookup does not come back", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 10);
    pressure.admit("background", 5);
    await expect(pressure.withSeries("tmdb-big", async (send, reserve) => { send(); reserve(8); })).rejects.toThrow(/retry_after_ms=60000$/);
    // All sent requests expired, but the claim of 9 still leaves only 1 slot.
    now = 60_000;
    expect(pressure.admit("background", 2)).toBeGreaterThan(0);
    now = 60_000 + CLAIM_GRACE_MS;
    expect(pressure.admit("background", 10)).toBe(0);
  });

  it("finishes typical short shows in about the minimum time for their requests", async () => {
    const run = await scanShows(BACKGROUND_REQUESTS_PER_WINDOW, 40);
    // 152 needed requests at 100 per minute: at least 1 full window. Measured: 1.10 min, 153 requests, 1 deferral.
    // At 60 per minute this took 2.08 min; the old 51-slot reservation took 13.05 min and 32 deferrals.
    expect(run.requests).toBeLessThanOrEqual(152 + run.deferrals);
    expect(run.deferrals).toBeLessThanOrEqual(2);
    expect(run.ms).toBeLessThan(1.25 * 60_000);
  });

  it("matches a large retry faster at 100 background requests per minute than at 60", async () => {
    // 200 shows, 1 to 3 seasons each: 760 requests, the size of a large retry.
    const old = await scanShows(60, 200);
    const now = await scanShows(BACKGROUND_REQUESTS_PER_WINDOW, 200);
    // A lookup deferred at its season pages sends its show page again on retry.
    for (const run of [old, now]) {
      expect(run.requests).toBeGreaterThanOrEqual(760);
      expect(run.requests).toBeLessThanOrEqual(760 + run.deferrals);
    }
    // Measured with this controlled clock: 60 per minute 13.09 min (772 requests, 15 deferrals),
    // 100 per minute 7.15 min (766 requests, 7 deferrals).
    expect(old.ms).toBeGreaterThanOrEqual(13 * 60_000);
    expect(now.ms).toBeLessThan(7.5 * 60_000);
    expect(now.ms / old.ms).toBeLessThan(0.6);
  });

  it("counts operator requests against the shared budget and never holds them", () => {
    let now = 0;
    const pressure = new RequestPressure(() => now);
    // Idle: background work may use all 100.
    expect(pressure.admit("background", 100)).toBe(0);
    expect(pressure.admit("background")).toBe(60_000);
    // Operator requests start at once, also when background work used its full share.
    expect(pressure.admit("interactive", 2)).toBe(0);
    now = 60_000;
    // After the window, 30 operator requests leave 70 slots for background work.
    expect(pressure.admit("interactive", 30)).toBe(0);
    expect(pressure.admit("background", 70)).toBe(0);
    expect(pressure.admit("background")).toBe(60_000);
  });

  it("keeps background and operator requests under the gateway's 120 per minute", () => {
    // Controlled time. Background work asks for a request every 100 ms. An operator sends a Discover search
    // (2 requests) every 6 s, 20 per minute. No rolling 60 s window may hold more than 120 requests.
    let now = 0;
    const pressure = new RequestPressure(() => now);
    const sent: number[] = [];
    for (; now < 10 * 60_000; now += 100) {
      if (now % 6_000 === 0 && pressure.admit("interactive", 2) === 0) sent.push(now, now);
      if (pressure.admit("background") === 0) sent.push(now);
    }
    const busiest = Math.max(...sent.map(start => sent.filter(at => at >= start && at < start + PRESSURE_WINDOW_MS).length));
    expect(busiest).toBeLessThanOrEqual(120);
    expect(busiest).toBeGreaterThanOrEqual(100);
  });

  it("keeps the rest of the provider budget for operator searches", () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 3);
    expect([1, 2, 3].map(() => pressure.admit("background"))).toEqual([0, 0, 0]);
    now = 10_000;
    expect(pressure.admit("background")).toBe(50_000);
    expect(pressure.admit("interactive")).toBe(0);
    now = 60_001;
    expect(pressure.admit("background")).toBe(0);
  });

  it("holds background requests during a 429 cooldown but lets operator searches try", () => {
    let now = 1_000;
    const pressure = new RequestPressure(() => now);
    expect(pressure.limited("30")).toBe(30_000);
    expect(pressure.admit("background")).toBe(30_000);
    expect(pressure.admit("interactive")).toBe(0);
    expect(pressure.limited(null)).toBe(DEFAULT_COOLDOWN_MS);
    now += DEFAULT_COOLDOWN_MS;
    expect(pressure.cooldownMs()).toBe(0);
    expect(pressure.admit("background")).toBe(0);
  });

  it("counts season pages together and defers the whole batch when it would exhaust the budget", () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, 5);
    expect(pressure.admit("background", 2)).toBe(0);
    now = 1_000;
    expect(pressure.admit("background", 2)).toBe(0);
    expect(pressure.admit("background", 3)).toBe(59_000);
    expect(pressure.admit("background")).toBe(0);
    expect(pressure.admit("background", 3)).toBe(60_000);
    expect(pressure.admit("interactive")).toBe(0);
  });

  it("sends 20 background requests per second with an own TMDB key, and never more than 25 in one second", async () => {
    let now = 0;
    const pressure = new RequestPressure(() => now, BACKGROUND_REQUESTS_PER_WINDOW, DIRECT_PACE);
    const sent: number[] = [];
    while (sent.length < 1_000) {
      const wait = pressure.admit("background");
      if (wait) now += wait;
      else sent.push(now + pressure.spacing());
    }
    expect(sent.at(-1)).toBeLessThanOrEqual(50_000);
    for (const start of sent) expect(sent.filter(at => at >= start && at < start + 1_000).length).toBeLessThanOrEqual(25);
    // The largest show still fits in one window.
    now += DIRECT_PACE.windowMs;
    await expect(pressure.withSeries("tmdb-1", async (send, reserve) => { send(); reserve(50); for (let page = 0; page < 50; page++) send(); })).resolves.toBeUndefined();
    // A refusal by TMDB stops all background work for the normal time.
    pressure.limited(null, "tmdb");
    expect(pressure.admit("background")).toBe(DEFAULT_COOLDOWN_MS);
  });

  it("reads Retry-After as seconds or a date and bounds it", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    expect(retryAfterMs("12", now)).toBe(12_000);
    expect(retryAfterMs("Sun, 13 Dec 2026 12:00:20 GMT", now)).toBe(20_000);
    expect(retryAfterMs("soon", now)).toBe(DEFAULT_COOLDOWN_MS);
    expect(retryAfterMs("0", now)).toBe(DEFAULT_COOLDOWN_MS);
    expect(retryAfterMs("86400", now)).toBe(15 * 60_000);
  });
});
