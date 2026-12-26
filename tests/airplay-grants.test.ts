import { describe, expect, it } from "vitest";
import { AIRPLAY_GRANT_IDLE_MS, AIRPLAY_GRANT_LIMIT, AIRPLAY_GRANT_MAX_MS, AirPlayGrants } from "../apps/server/src/airplay.js";

const grant = (sessionId = "s-1") => ({ sessionId, userId: "u-1", fileId: "f-1", mode: "hls" as const, authSession: "a-1" });
const stored = (grants: AirPlayGrants) => (grants as unknown as { entries: Map<string, unknown> }).entries;

describe("AirPlay grant store", () => {
  it("issues unguessable URL-safe tokens and stores only their hash", () => {
    const grants = new AirPlayGrants(() => 0);
    const tokens = new Set(Array.from({ length: 50 }, () => grants.issue(grant())));
    expect(tokens.size).toBe(50);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const token = [...tokens][0]!;
    expect(grants.resolve(token)).toMatchObject(grant());
    expect(JSON.stringify([...stored(grants).keys()])).not.toContain(token);
  });

  it("refuses unknown and malformed tokens", () => {
    const grants = new AirPlayGrants(() => 0);
    grants.issue(grant());
    for (const token of ["", "x", "A".repeat(43), "A".repeat(44), "../../etc", "A".repeat(42) + "="]) expect(grants.resolve(token)).toBeNull();
  });

  it("does not extend the idle window on lookup before authorization", () => {
    let now = 0;
    const grants = new AirPlayGrants(() => now);
    const token = grants.issue(grant());
    now = AIRPLAY_GRANT_IDLE_MS - 1;
    expect(grants.resolve(token)).toMatchObject(grant());
    now += 2;
    expect(grants.resolve(token)).toBeNull();
  });

  it("expires a grant that is idle and one past its maximum lifetime", () => {
    let now = 1_000;
    const grants = new AirPlayGrants(() => now);
    const idle = grants.issue(grant("idle"));
    now += AIRPLAY_GRANT_IDLE_MS + 1;
    expect(grants.resolve(idle)).toBeNull();

    const busy = grants.issue(grant("busy"));
    const started = now;
    // Regular use extends the idle window, never past the maximum lifetime.
    while (now - started < AIRPLAY_GRANT_MAX_MS - AIRPLAY_GRANT_IDLE_MS / 2) {
      now += AIRPLAY_GRANT_IDLE_MS / 2;
      expect(grants.resolve(busy)).not.toBeNull();
      grants.touch("busy", "a-1");
    }
    now = started + AIRPLAY_GRANT_MAX_MS + 1;
    expect(grants.resolve(busy)).toBeNull();
  });

  it("keeps a late handoff available only for the active browser and playback session", () => {
    let now = 0;
    const grants = new AirPlayGrants(() => now);
    const active = grants.issue(grant());
    const other = grants.issue(grant("other"));
    const anotherLogin = grants.issue({ ...grant(), authSession: "another" });
    now = AIRPLAY_GRANT_IDLE_MS - 1;
    grants.touch("s-1", "a-1");
    now += 2;
    expect(grants.resolve(active)).toMatchObject(grant());
    expect(grants.resolve(other)).toBeNull();
    expect(grants.resolve(anotherLogin)).toBeNull();
    now += AIRPLAY_GRANT_IDLE_MS + 1;
    grants.touch("s-1", "a-1");
    expect(grants.resolve(active)).toBeNull();
  });

  it("revokes every grant of a closed session", () => {
    const grants = new AirPlayGrants(() => 0);
    const a = grants.issue(grant("s-a"));
    const b = grants.issue(grant("s-a"));
    const c = grants.issue(grant("s-c"));
    grants.revokeSession("s-a");
    expect(grants.resolve(a)).toBeNull();
    expect(grants.resolve(b)).toBeNull();
    expect(grants.resolve(c)).not.toBeNull();
  });

  it("keeps a bounded number of grants and drops the oldest first", () => {
    const grants = new AirPlayGrants(() => 0);
    const first = grants.issue(grant("s-0"));
    let last = first;
    for (let i = 1; i <= AIRPLAY_GRANT_LIMIT; i++) last = grants.issue(grant(`s-${i}`));
    expect(grants.resolve(first)).toBeNull();
    expect(grants.resolve(last)).not.toBeNull();
    expect(stored(grants).size).toBe(AIRPLAY_GRANT_LIMIT);
  });
});
