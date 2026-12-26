/**
 * Jellyfin-compatible identifiers.
 *
 * Jellyfin clients key every object by a 32-hex GUID. Tantalar derives them
 * deterministically from a natural key with a keyed HMAC, so the same item
 * keeps its ID across restarts and the ID reveals nothing about the key.
 * The server ID and HMAC key are created once and persisted in
 * `plugin_documents` (works on SQLite and PostgreSQL).
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";

export const JELLYFIN_OWNER = "dev.tantalar.core.jellyfin";
const IDENTITY_KEY = "identity";

export interface JellyfinIdentity {
  /** 32 lower-case hex characters. */
  serverId: string;
  /** 32 random bytes as 64 lower-case hex characters. */
  idKey: string;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function parseIdentity(value: unknown): JellyfinIdentity | null {
  let doc: unknown = value;
  if (typeof value === "string") {
    try {
      doc = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (!doc || typeof doc !== "object") return null;
  const { serverId, idKey } = doc as Record<string, unknown>;
  return typeof serverId === "string" && HEX32.test(serverId) && typeof idKey === "string" && HEX64.test(idKey)
    ? { serverId, idKey }
    : null;
}

/**
 * Load the persisted identity, creating it on first use. Insert-if-absent
 * plus re-read means concurrent first boots agree on one identity. A stored
 * but invalid identity fails closed: regenerating it would silently change
 * every ID that clients have cached.
 */
export async function loadJellyfinIdentity(db: Kysely<Db>): Promise<JellyfinIdentity> {
  const read = async () =>
    db
      .selectFrom("plugin_documents")
      .select("doc")
      .where("pluginId", "=", JELLYFIN_OWNER)
      .where("docKey", "=", IDENTITY_KEY)
      .executeTakeFirst();
  let row = await read();
  if (!row) {
    const fresh: JellyfinIdentity = {
      serverId: randomUUID().replace(/-/g, ""),
      idKey: randomBytes(32).toString("hex"),
    };
    await db
      .insertInto("plugin_documents")
      .values({ pluginId: JELLYFIN_OWNER, docKey: IDENTITY_KEY, doc: JSON.stringify(fresh), updatedAt: new Date().toISOString() })
      .onConflict((oc) => oc.columns(["pluginId", "docKey"]).doNothing())
      .execute();
    row = await read();
  }
  const identity = row ? parseIdentity(row.doc) : null;
  if (!identity) throw new Error("stored Jellyfin identity is invalid; refusing to replace it");
  return identity;
}

/**
 * Item ID: the first 16 bytes of HMAC-SHA256(idKey, naturalKey), with the
 * UUID version (5) and RFC 4122 variant bits set so strict UUID parsers
 * accept it.
 */
export function jellyfinItemId(idKey: string, naturalKey: string): string {
  const bytes = createHmac("sha256", Buffer.from(idKey, "hex")).update(naturalKey).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString("hex");
}

/**
 * Image tag: only a viewer who may see an item receives it in a
 * DTO, and a request that carries no token must present it.
 */
export function imageTag(idKey: string, itemId: string, variant: string, revision: string): string {
  return createHmac("sha256", Buffer.from(idKey, "hex"))
    .update(`image\0${itemId}\0${variant}\0${revision}`)
    .digest("hex")
    .slice(0, 32);
}

/** Constant-time comparison for a presented 32-hex image tag. */
export function imageTagMatches(expected: string, presented: unknown): boolean {
  if (typeof presented !== "string") return false;
  const normalized = presented.toLowerCase();
  if (!HEX32.test(normalized)) return false;
  const a = Buffer.from(normalized, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Normalize a GUID that a client sends: hyphens removed, lower case.
 * Returns null when the result is not 32 hex characters.
 */
export function normalizeJellyfinId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const out = value.replace(/-/g, "").toLowerCase();
  return HEX32.test(out) ? out : null;
}

/** Jellyfin user ID for a Tantalar user UUID. */
export function jellyfinUserId(userId: string): string {
  return userId.replace(/-/g, "").toLowerCase();
}

/** Compare a client-supplied user ID (hyphenated or not) with a Tantalar user ID. */
export function sameUserId(presented: unknown, userId: string): boolean {
  return typeof presented === "string" && presented.replace(/-/g, "").toLowerCase() === jellyfinUserId(userId);
}

/** Natural keys. Changing one changes the client-visible ID. */
export const naturalKeys = {
  view: (libraryId: string, type: "movies" | "tvshows") => `view:${libraryId}:${type}`,
  movie: (itemKey: string) => `movie:${itemKey}`,
  series: (seriesId: string) => `series:${seriesId}`,
  existingSeries: (libraryId: string, normalizedTitle: string) => `series:existing:${libraryId}:${normalizedTitle}`,
  season: (seriesNaturalKey: string, seasonNumber: number) => `season:${seriesNaturalKey}:${seasonNumber}`,
  episode: (itemKey: string) => `episode:${itemKey}`,
  mediaSource: (fileId: string) => `file:${fileId}`,
} as const;
