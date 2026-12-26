import { Type } from "@sinclair/typebox";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import type { Kysely } from "kysely";

/**
 * Strict import verification is an administrator opt-in. When it is on, the
 * importer reads each copied file again and compares checksums. That extra
 * read is costly on network storage, so the default is off.
 */
const OWNER = "dev.tantalar.core.import";
const KEY = "verification";

export const ImportVerificationBody = Type.Object({ strict: Type.Boolean() }, { additionalProperties: false });

export async function getStrictVerification(db: Kysely<Db>): Promise<boolean> {
  const stored = (await new PluginDocumentStore(db).get(OWNER, KEY))?.doc as { strict?: unknown } | null | undefined;
  return stored?.strict === true;
}

export async function setStrictVerification(db: Kysely<Db>, strict: boolean): Promise<void> {
  await new PluginDocumentStore(db).put(OWNER, KEY, { strict });
}
