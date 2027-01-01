/**
 * Durable release decisions and blocklist.
 *
 *  - release_decisions: one immutable row per accepted OR rejected release
 *    candidate, with human-readable reasons. Append-shaped history.
 *  - release_blocklist: durable blocklist with expiry policy. Expired
 *    entries stop blocking but stay listed until pruned.
 *
 * Provider outages cannot corrupt this state: writes are local-only and
 * validated; reads never depend on a live provider.
 */
import type { Kysely, Selectable } from "kysely";
import { uuidv7 } from "@tantalar/contracts";
import type { Db, ReleaseDecisionsTable, ReleaseBlocklistTable } from "./index.js";
import { jsonText } from "./repositories.js";

export interface ReleaseDecision {
  decisionId: string;
  versionId: string;
  itemKey: string;
  mode: "automatic" | "interactive";
  outcome: "accepted" | "rejected";
  guid: string;
  title: string;
  reasons: string[];
  overridden: boolean;
  blocked: boolean;
  decidedAt: string;
}

export interface BlocklistRecord {
  guid: string;
  itemKey: string;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
}

export class DecisionStoreError extends Error {
  readonly statusCode = 400;
}

/** Human-readable sentence for a comparison reason code. */
export function humanReason(code: string, detail?: { quality?: string }): string {
  switch (code) {
    case "best_quality_available":
      return `Best quality available (${detail?.quality ?? "unknown"})`;
    case "preferred_quality":
      return "Quality matches the monitoring profile";
    case "proper_repack_upgrade":
      return "Preferred over the current copy as a proper/repack";
    case "size_within_limits":
      return "Size within the configured limit";
    case "seeders_sufficient":
      return "Enough seeders";
    case "no_qualifying_release":
      return "No release met the quality profile";
    case "size_exceeds_limit":
      return "Rejected: size exceeds the configured limit";
    case "size_below_minimum":
      return "Rejected: size is below the quality minimum for this runtime";
    case "runtime_unknown":
      return "Rejected: runtime is unavailable; size cannot be checked";
    case "bluray_remux_required":
      return "Rejected: this profile requires a release labelled Blu-ray Remux";
    case "not_quality_upgrade":
      return "Rejected: installed quality meets the cutoff, upgrades are disabled, or this release is not better";
    case "seeders_below_minimum":
      return "Rejected: too few seeders";
    case "seeders_not_reported":
      return "Rejected: indexer did not report a seeder count";
    case "grab_limit":
      return "Tantalar paused this download request (grab). Check Indexers for the account limit or indexer refusal.";
    case "duplicate_release":
      return "Another version of this title already uses this release.";
    case "release_held_by_sibling_version":
      return "Rejected: another version already holds this release";
    case "blacklisted_release":
      return "Rejected: release is on the blocklist";
    case "quality_below_profile":
      return "Rejected: quality below the profile minimum";
    case "cinema_recording_not_allowed":
      return "Rejected: recorded in a cinema (CAM or telesync)";
    case "availability_not_met":
      return "Rejected: the configured availability date has not been reached";
    case "language_not_allowed":
      return "Rejected: language does not match the monitoring profile";
    case "language_allowed":
      return "Language matches the monitoring profile";
    case "language_not_reported":
      return "Indexer did not report a language";
    case "eligible_lower_ranked":
      return "Eligible, but ranked below another release";
    default:
      return code.replace(/_/g, " ");
  }
}

function rowToDecision(row: Selectable<ReleaseDecisionsTable>): ReleaseDecision {
  return {
    decisionId: row.decisionId,
    versionId: row.versionId,
    itemKey: row.itemKey,
    mode: row.mode as ReleaseDecision["mode"],
    outcome: row.outcome as ReleaseDecision["outcome"],
    guid: row.guid,
    title: row.title,
    reasons: JSON.parse(row.reasons) as string[],
    overridden: row.overridden === 1,
    blocked: row.blocked === 1,
    decidedAt: row.decidedAt,
  };
}

export class ReleaseDecisionStore {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async record(input: {
    versionId?: string;
    itemKey: string;
    mode: "automatic" | "interactive";
    outcome: "accepted" | "rejected";
    guid: string;
    title: string;
    reasons: readonly string[];
    overridden?: boolean;
    blocked?: boolean;
  }): Promise<ReleaseDecision> {
    if (!input.itemKey || !input.guid) throw new DecisionStoreError("itemKey and guid required");
    const row: Selectable<ReleaseDecisionsTable> = {
      decisionId: uuidv7(),
      versionId: input.versionId ?? "default",
      itemKey: input.itemKey,
      mode: input.mode,
      outcome: input.outcome,
      guid: input.guid,
      title: input.title,
      reasons: JSON.stringify([...input.reasons]),
      overridden: input.overridden ? 1 : 0,
      blocked: input.blocked ? 1 : 0,
      decidedAt: new Date().toISOString(),
    };
    await this.#db.insertInto("release_decisions").values(row).execute();
    return rowToDecision(row);
  }

  async listForItem(itemKey: string, limit = 100): Promise<ReleaseDecision[]> {
    const rows = await this.#db
      .selectFrom("release_decisions")
      .selectAll()
      .select(jsonText("reasons"))
      .where("itemKey", "=", itemKey)
      .orderBy("decidedAt desc")
      .limit(Math.max(1, Math.min(500, limit)))
      .execute();
    return rows.map(rowToDecision);
  }

  // ---- Durable blocklist ---------------------------------------------------

  async block(input: { guid: string; itemKey: string; reason: string; expiresAt?: string | null }): Promise<BlocklistRecord> {
    if (!input.guid) throw new DecisionStoreError("guid required");
    const existing = await this.#db
      .selectFrom("release_blocklist")
      .selectAll()
      .where("guid", "=", input.guid)
      .executeTakeFirst();
    if (existing) {
      return {
        guid: existing.guid,
        itemKey: existing.itemKey,
        reason: existing.reason,
        expiresAt: existing.expiresAt,
        createdAt: existing.createdAt,
      };
    }
    const row: ReleaseBlocklistTable = {
      guid: input.guid,
      itemKey: input.itemKey,
      reason: input.reason || "manual block",
      expiresAt: input.expiresAt ?? null,
      createdAt: new Date().toISOString(),
    };
    await this.#db.insertInto("release_blocklist").values(row).execute();
    return { ...row };
  }

  async unblock(guid: string): Promise<boolean> {
    const result = await this.#db.deleteFrom("release_blocklist").where("guid", "=", guid).executeTakeFirst();
    return Number(result?.numDeletedRows ?? 0) > 0;
  }

  /**
   * Remove a block at the request of a person. The decision history keeps the time,
   * so a failure from before it does not stop the automatic search.
   */
  async allowAgain(block: BlocklistRecord): Promise<boolean> {
    const blocked = (await this.listForItem(block.itemKey, 500)).find((d) => d.guid === block.guid && d.blocked);
    await this.record({
      itemKey: block.itemKey, versionId: blocked?.versionId, mode: "interactive", outcome: "accepted",
      guid: block.guid, title: blocked?.title ?? "", reasons: ["Allowed again after a block"],
    });
    return this.unblock(block.guid);
  }

  /** When a person last allowed each blocked release of an item again, by its key in the blocklist. */
  async allowedAgain(itemKey: string): Promise<Map<string, string>> {
    const rows = await this.#db.selectFrom("release_decisions").select(["guid", "decidedAt"])
      .where("itemKey", "=", itemKey).where("outcome", "=", "accepted").where("guid", "like", "queue:%")
      .orderBy("decidedAt").execute();
    return new Map(rows.map((r) => [r.guid, r.decidedAt]));
  }

  /** Blocks that currently apply to searches (expiry policy applied at read time). */
  async activeBlocks(itemKey?: string): Promise<BlocklistRecord[]> {
    let q = this.#db.selectFrom("release_blocklist").selectAll();
    if (itemKey !== undefined) q = q.where("itemKey", "=", itemKey);
    const now = new Date().toISOString();
    return (await q.execute()).filter((r) => r.expiresAt === null || r.expiresAt > now);
  }

  async activeBlockedGuids(itemKey?: string): Promise<string[]> {
    return (await this.activeBlocks(itemKey)).map((r) => r.guid);
  }

  async listBlocklist(): Promise<BlocklistRecord[]> {
    const rows = await this.#db.selectFrom("release_blocklist").selectAll().orderBy("createdAt desc").execute();
    return rows.map((r) => ({
      guid: r.guid,
      itemKey: r.itemKey,
      reason: r.reason,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
    }));
  }
}
