import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import { preferencesText } from "./ui-preferences.js";

/** The file IDs and title keys in the saved Favourites of a viewer. A missing or unreadable list names nothing. */
export async function savedFavourites(db: Kysely<Db>, userId: string): Promise<ReadonlySet<string>> {
  const row = await db.selectFrom("ui_preferences").select(preferencesText).where("userId", "=", userId).executeTakeFirst();
  try {
    const { items } = (JSON.parse(row!.preferences) as { mediaFavourites: { items: Array<{ key?: unknown; fileId?: unknown } | null> } }).mediaFavourites;
    return new Set(items.flatMap(entry => [entry?.key, entry?.fileId]).filter(name => typeof name === "string"));
  } catch {
    return new Set();
  }
}
