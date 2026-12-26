import { createHash } from "node:crypto";
import { FAVOURITES_KEY } from "@tantalar/contracts";
import { jsonText, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";

/** Select a `ui_preferences` document as its stored JSON text. */
export const preferencesText = jsonText("preferences");

export type Preferences = Record<string, unknown>;

/**
 * A short mark of each list that several devices change, "" when nothing is saved. A page sends back the mark of the
 * list that it read, so its save never removes the change of another device. A list can be almost as large as a request.
 */
export const listMarks = (preferences: Preferences): Record<string, string> =>
  Object.fromEntries([FAVOURITES_KEY, "mediaPlaylists"].map((key) => [key, preferences[key] === undefined ? ""
    : createHash("sha256").update(JSON.stringify(preferences[key])).digest("hex").slice(0, 32)]));

/** The saved preferences of the accounts, for a part of the server that keeps one key in them. */
export class AccountPreferences {
  readonly #db: Kysely<Db>;
  constructor(db: Kysely<Db>) {
    this.#db = db;
  }

  async read(userId: string): Promise<Preferences> {
    const row = await this.#db.selectFrom("ui_preferences").select(preferencesText).where("userId", "=", userId).executeTakeFirst();
    return row ? JSON.parse(row.preferences) as Preferences : {};
  }

  /** Save the keys that `change` returns. It gives null when there is nothing to save. */
  async change(userId: string, change: (current: Preferences) => Preferences | null): Promise<void> {
    await this.#db.transaction().execute(async (transaction) => {
      const updatedAt = new Date().toISOString();
      // Write before the read. The write locks the row, so no other save comes between the read and the save.
      const row = await transaction.insertInto("ui_preferences").values({ userId, preferences: "{}", updatedAt })
        .onConflict((oc) => oc.column("userId").doUpdateSet({ updatedAt })).returning(preferencesText).executeTakeFirstOrThrow();
      const current = JSON.parse(row.preferences) as Preferences;
      const next = change(current);
      if (next) {
        await transaction.updateTable("ui_preferences").set({ preferences: JSON.stringify({ ...current, ...next }) })
          .where("userId", "=", userId).execute();
      }
    });
  }
}
