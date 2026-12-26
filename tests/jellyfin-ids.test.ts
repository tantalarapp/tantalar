/**
 * Jellyfin identifiers. Deterministic HMAC item IDs with
 * UUID-safe bits, persisted server identity (SQLite always, PostgreSQL when
 * TEST_POSTGRES_URL is set), image tags and user ID normalization.
 */
import { afterAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import {
  JELLYFIN_OWNER,
  imageTag,
  imageTagMatches,
  jellyfinItemId,
  jellyfinUserId,
  loadJellyfinIdentity,
  naturalKeys,
  normalizeJellyfinId,
  sameUserId,
} from "../apps/server/src/jellyfin/ids.js";

afterAll(() => cleanupTempDirectories());

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hyphenate = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

describe("jellyfinItemId", () => {
  it("is deterministic, 32 lower-case hex, and a strict-parser-safe UUID", () => {
    const keys = [
      naturalKeys.view("lib-1", "movies"), naturalKeys.view("lib-1", "tvshows"), naturalKeys.movie("movie-x-2024"),
      naturalKeys.series("series-y"), naturalKeys.existingSeries("lib-2", "showname"),
      naturalKeys.season("series:series-y", 1), naturalKeys.episode("series-y:S01E02"), naturalKeys.mediaSource("file-1"),
    ];
    const ids = keys.map((key) => jellyfinItemId(KEY_A, key));
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(hyphenate(id)).toMatch(UUID_RE);
      expect(id[12]).toBe("5");
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(keys.map((key) => jellyfinItemId(KEY_A, key))).toEqual(ids);
    expect(jellyfinItemId(KEY_B, keys[0]!)).not.toBe(ids[0]);
  });

  it("natural keys have their fixed form", () => {
    expect(naturalKeys.view("L", "movies")).toBe("view:L:movies");
    expect(naturalKeys.movie("movie-a-2020")).toBe("movie:movie-a-2020");
    expect(naturalKeys.series("series-b")).toBe("series:series-b");
    expect(naturalKeys.existingSeries("L", "show")).toBe("series:existing:L:show");
    expect(naturalKeys.season("series:series-b", 2)).toBe("season:series:series-b:2");
    expect(naturalKeys.episode("series-b:S02E03")).toBe("episode:series-b:S02E03");
    expect(naturalKeys.mediaSource("f1")).toBe("file:f1");
  });
});

describe("image tags", () => {
  it("bind item, type and revision, and compare in constant time", () => {
    const tag = imageTag(KEY_A, "0".repeat(32), "Primary", "file-1");
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(imageTag(KEY_A, "0".repeat(32), "Primary", "file-1")).toBe(tag);
    expect(imageTag(KEY_A, "0".repeat(32), "Backdrop", "file-1")).not.toBe(tag);
    expect(imageTag(KEY_A, "0".repeat(32), "Primary", "file-2")).not.toBe(tag);
    expect(imageTag(KEY_B, "0".repeat(32), "Primary", "file-1")).not.toBe(tag);
    expect(imageTagMatches(tag, tag)).toBe(true);
    expect(imageTagMatches(tag, tag.toUpperCase())).toBe(true);
    expect(imageTagMatches(tag, tag.slice(0, -1) + (tag.endsWith("0") ? "1" : "0"))).toBe(false);
    expect(imageTagMatches(tag, tag.slice(1))).toBe(false);
    expect(imageTagMatches(tag, "é".repeat(32))).toBe(false);
    expect(imageTagMatches(tag, "İ".repeat(32))).toBe(false);
    expect(imageTagMatches(tag, undefined)).toBe(false);
    expect(imageTagMatches(tag, ["x"])).toBe(false);
  });
});

describe("ID normalization", () => {
  it("accepts hyphenated and upper-case GUIDs and rejects anything else", () => {
    const id = jellyfinItemId(KEY_A, "movie:x");
    expect(normalizeJellyfinId(hyphenate(id).toUpperCase())).toBe(id);
    expect(normalizeJellyfinId(id)).toBe(id);
    expect(normalizeJellyfinId("not-an-id")).toBeNull();
    expect(normalizeJellyfinId(`${id}0`)).toBeNull();
    expect(normalizeJellyfinId(undefined)).toBeNull();
  });

  it("maps Tantalar user IDs and compares both forms", () => {
    const userId = "0190f0c2-7a1b-7c3d-8e4f-0123456789ab";
    expect(jellyfinUserId(userId)).toBe("0190f0c27a1b7c3d8e4f0123456789ab");
    expect(sameUserId("0190F0C27A1B7C3D8E4F0123456789AB", userId)).toBe(true);
    expect(sameUserId(userId.toUpperCase(), userId)).toBe(true);
    expect(sameUserId("0190f0c27a1b7c3d8e4f0123456789ac", userId)).toBe(false);
    expect(sameUserId(undefined, userId)).toBe(false);
  });
});

async function identityRoundTrip(open: () => Promise<Kysely<Db>>) {
  const first = await open();
  let identity;
  try {
    await migrate(first);
    // Concurrent first loads on a fresh database agree on one identity.
    const [a, b] = await Promise.all([loadJellyfinIdentity(first), loadJellyfinIdentity(first)]);
    expect(a).toEqual(b);
    identity = a;
    expect(identity.serverId).toMatch(/^[0-9a-f]{32}$/);
    expect(identity.idKey).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    await first.destroy();
  }
  const second = await open();
  try {
    expect(await loadJellyfinIdentity(second)).toEqual(identity);
    await second.updateTable("plugin_documents").set({ doc: JSON.stringify({ serverId: "bad" }) })
      .where("pluginId", "=", JELLYFIN_OWNER).where("docKey", "=", "identity").execute();
    await expect(loadJellyfinIdentity(second)).rejects.toThrow(/invalid/);
  } finally {
    await second.destroy();
  }
}

describe("persisted Jellyfin identity", () => {
  it("survives a database reopen on SQLite and fails closed when corrupted", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "tantalar-jellyfin-ids-")), "ids.db");
    await identityRoundTrip(() => openDatabase({ dialect: "sqlite", sqlitePath: path }));
  });

  const pgUrl = process.env["TEST_POSTGRES_URL"];
  it.skipIf(!pgUrl)("survives a reconnect on PostgreSQL", async () => {
    const open = () => openDatabase({ dialect: "postgres", postgresUrl: pgUrl! });
    const cleanup = await open();
    try {
      await migrate(cleanup);
      await cleanup.deleteFrom("plugin_documents").where("pluginId", "=", JELLYFIN_OWNER).execute();
    } finally {
      await cleanup.destroy();
    }
    await identityRoundTrip(open);
    const last = await open();
    try {
      await last.deleteFrom("plugin_documents").where("pluginId", "=", JELLYFIN_OWNER).execute();
    } finally {
      await last.destroy();
    }
  });
});
