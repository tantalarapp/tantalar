import type { FastifyInstance } from "fastify";
import { sql, type Kysely } from "kysely";
import { jsonText, type Db } from "@tantalar/db";
import {
  ACTIVITY_CATEGORIES, classifyActivity,
  type ActivityCategory, type ActivityEntry, type ActivityPage, type ActivityTimeline,
} from "@tantalar/contracts";

/**
 * Control Audit and Trace. The timeline returns counts for every stored entry in
 * its range, so a busy hour cannot push older activity out of the view. The list
 * returns one page of the same entries with the full filtered count.
 */

const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const BUCKETS = [1, 2, 5, 10, 15, 30].map(n => n * SECOND)
  .concat([1, 2, 5, 10, 15, 30].map(n => n * MINUTE), [1, 2, 3, 6].map(n => n * HOUR));
const MAX_RANGE = 48 * HOUR;
const MAX_PAGE_SIZE = 500;

const SORTS: Readonly<Record<string, "occurredAt" | "category" | "source" | "actor" | "action" | "target" | "trace">> = {
  occurredAt: "occurredAt", category: "category", source: "source", actor: "actor", action: "action", target: "target", trace: "trace",
};

type Query = Record<string, string | undefined>;
type Source = "audit" | "event";

interface Scope {
  readonly sources: readonly Source[];
  readonly typePrefix?: string;
  readonly subject?: string;
  readonly correlationId?: string;
  readonly from?: string;
  readonly to?: string;
}

/** The smallest bucket that covers `range` with at most `count` buckets. */
export function bucketSize(range: number, count: number): number {
  return BUCKETS.find(size => size * count >= range) ?? BUCKETS.at(-1)!;
}

/** Text for a LIKE pattern that uses `escape '\\'`. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

function time(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new RangeError("from, to and asOf must be ISO times");
  return parsed;
}

function integer(value: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

function scopeOf(query: Query, from?: number, to?: number): Scope {
  return {
    // Audit entries carry no event type, subject or operation, so those filters read events only.
    sources: query.audit === "1" && !query.typePrefix && !query.subject && !query.correlationId ? ["audit", "event"] : ["event"],
    ...(query.typePrefix ? { typePrefix: query.typePrefix } : {}),
    ...(query.subject ? { subject: query.subject } : {}),
    ...(query.correlationId ? { correlationId: query.correlationId } : {}),
    ...(from === undefined ? {} : { from: new Date(from).toISOString() }),
    ...(to === undefined ? {} : { to: new Date(to).toISOString() }),
  };
}

/** Both logs with the same columns. Filters that do not depend on a column alias apply here. */
function rows(db: Kysely<Db>, source: Source, scope: Scope) {
  if (source === "audit") {
    return db.selectFrom("audit_log")
      .select([
        "id", sql<Source>`'audit'`.as("source"), "occurredAt", "action",
        sql<string>`coalesce(${sql.ref("actorUsername")}, 'system')`.as("actor"),
        sql<string>`${sql.ref("targetType")} || ':' || ${sql.ref("targetId")}`.as("target"),
        sql<string>`''`.as("trace"),
      ])
      .$if(scope.from !== undefined, q => q.where("occurredAt", ">=", scope.from!))
      .$if(scope.to !== undefined, q => q.where("occurredAt", "<", scope.to!));
  }
  return db.selectFrom("events")
    .select([
      "eventId as id", sql<Source>`'event'`.as("source"), "occurredAt", "type as action", "producer as actor",
      sql<string>`coalesce(${sql.ref("subject")}, '')`.as("target"),
      sql<string>`coalesce(${sql.ref("correlationId")}, '') || ' ' || coalesce(${sql.ref("causationId")}, '')`.as("trace"),
    ])
    .$if(scope.from !== undefined, q => q.where("occurredAt", ">=", scope.from!))
    .$if(scope.to !== undefined, q => q.where("occurredAt", "<", scope.to!))
    .$if(scope.typePrefix !== undefined, q => q.where(sql<boolean>`${sql.ref("type")} like ${`${escapeLike(scope.typePrefix!)}%`} escape '\\'`))
    .$if(scope.subject !== undefined, q => q.where("subject", "=", scope.subject!))
    .$if(scope.correlationId !== undefined, q => q.where("correlationId", "=", scope.correlationId!));
}

export async function readTimeline(db: Kysely<Db>, query: Query, now = Date.now()): Promise<ActivityTimeline> {
  const count = integer(query.buckets, "buckets", 96, 6, 200);
  const minutes = query.minutes === undefined ? undefined : integer(query.minutes, "minutes", 0, 1, 1_440);
  // `to` is exclusive, so one more millisecond includes an entry stored now.
  const to = minutes === undefined ? time(query.to) : now + 1;
  const from = minutes === undefined ? time(query.from) : now - minutes * MINUTE;
  if (from === undefined || to === undefined || to <= from) throw new RangeError("Give minutes, or a from time before the to time");
  if (to - from > MAX_RANGE) throw new RangeError("The range must be 48 hours or less");
  const bucketMs = bucketSize(minutes === undefined ? to - from : minutes * MINUTE, count);
  // A live window starts on a round bucket. A chosen period keeps its own start, so its buckets hold no earlier entries.
  const unit = minutes === undefined ? SECOND : bucketMs;
  const start = Math.floor(from / unit) * unit;
  // Report only the time that is counted, so the page adds later events itself.
  const end = Math.max(start, Math.min(to, now + 1));
  const scope = scopeOf(query, start, end);
  // Times are stored as fixed-width UTC text, so a prefix is an exact second or minute.
  const width = bucketMs % MINUTE || start % MINUTE ? 19 : 16;
  const totals = new Map<string, { at: string; category: ActivityCategory; count: number }>();
  for (const source of scope.sources) {
    const groups = await db.selectFrom(rows(db, source, scope).as("log"))
      .select([sql<string>`substr(${sql.ref("log.occurredAt")}, 1, ${sql.lit(width)})`.as("slot"), "log.action", sql<number>`count(*)`.as("count")])
      .groupBy(["slot", "log.action"])
      .execute();
    for (const group of groups) {
      const at = new Date(start + Math.floor((Date.parse(`${group.slot}${width === 16 ? ":00" : ""}Z`) - start) / bucketMs) * bucketMs).toISOString();
      const category = classifyActivity(group.action);
      const key = `${at}|${category}`;
      const total = totals.get(key) ?? { at, category, count: 0 };
      total.count += Number(group.count);
      totals.set(key, total);
    }
  }
  return {
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
    bucketMs,
    buckets: [...totals.values()].sort((a, b) => a.at.localeCompare(b.at) || a.category.localeCompare(b.category)),
  };
}

const parseObject = (raw: string) => JSON.parse(raw || "{}") as Record<string, unknown>;

export async function readActivity(db: Kysely<Db>, query: Query, now = Date.now()): Promise<ActivityPage> {
  const page = integer(query.page, "page", 1, 1, 1_000_000);
  const pageSize = integer(query.pageSize, "pageSize", 25, 1, MAX_PAGE_SIZE);
  const category = query.category;
  if (category !== undefined && !(ACTIVITY_CATEGORIES as readonly string[]).includes(category)) throw new RangeError("Unknown category");
  const asOf = time(query.asOf) ?? now + 1;
  const scope = scopeOf(query, time(query.from), Math.min(asOf, time(query.to) ?? asOf));
  const search = query.search?.trim() ?? "";
  const chosen = Object.hasOwn(SORTS, query.sort ?? "") ? SORTS[query.sort!] : undefined;
  const sort = chosen ?? "occurredAt";
  const direction = chosen && query.desc !== "1" ? "asc" as const : "desc" as const;

  // Categories come from the action, so a category becomes the list of stored actions in it.
  const actions = new Map<Source, string[]>();
  if (category || search || sort === "category") {
    for (const source of scope.sources) {
      const found = source === "audit"
        ? await db.selectFrom("audit_log").select("action").distinct().execute()
        : await db.selectFrom("events").select("type as action").distinct().execute();
      actions.set(source, found.map(row => row.action));
    }
  }
  const filtered = (source: Source) => {
    const stored = actions.get(source) ?? [];
    const like = `%${escapeLike(search)}%`;
    const named = stored.filter(action => classifyActivity(action).toLowerCase().includes(search.toLowerCase()));
    return db.selectFrom(rows(db, source, scope).as("log"))
      .$if(category !== undefined, q => {
        const matching = stored.filter(action => classifyActivity(action) === category);
        return matching.length ? q.where("log.action", "in", matching) : q.where(sql<boolean>`1 = 0`);
      })
      .$if(search !== "", q => q.where(eb => eb.or([
        // LIKE ignores letter case on SQLite only.
        ...(["action", "actor", "target", "trace", "source"] as const).map(column => sql<boolean>`lower(${sql.ref(`log.${column}`)}) like lower(${like}) escape '\\'`),
        ...(named.length ? [eb("log.action", "in", named)] : []),
      ])));
  };
  const rank = (source: Source) => {
    const stored = actions.get(source) ?? [];
    if (sort !== "category" || !stored.length) return sql<string>`''`;
    return sql<string>`case ${sql.ref("log.action")} ${sql.join(stored.map(action => sql`when ${action} then ${classifyActivity(action)}`), sql` `)} end`;
  };
  // Each log gives at most the rows that this page can need, so the time index bounds the read.
  const reach = page * pageSize;
  const slice = (source: Source) => filtered(source)
    .select(["log.id", "log.source", "log.occurredAt", "log.action", "log.actor", "log.target", "log.trace"])
    .select(rank(source).as("category"))
    .orderBy(sort, direction).orderBy("occurredAt", "desc").orderBy("id", "desc")
    .limit(reach);
  const counts = await Promise.all(scope.sources.map(source => filtered(source).select(sql<number>`count(*)`.as("n")).executeTakeFirstOrThrow()));
  const wrap = (source: Source) => db.selectFrom(slice(source).as("part")).selectAll();
  const union = scope.sources.length === 2 ? wrap("audit").unionAll(wrap("event")) : wrap(scope.sources[0]!);
  const picked = await db.selectFrom(union.as("log")).select(["log.id", "log.source"])
    .orderBy(`log.${sort}`, direction).orderBy("log.occurredAt", "desc").orderBy("log.id", "desc")
    .limit(pageSize).offset(reach - pageSize)
    .execute();

  const ids = (source: Source) => picked.filter(row => row.source === source).map(row => row.id);
  const entries = new Map<string, ActivityEntry>();
  if (ids("audit").length) {
    const auditRows = await db.selectFrom("audit_log").selectAll().select(jsonText("detail")).where("id", "in", ids("audit")).execute();
    const userIds = [...new Set(auditRows.map(row => row.actorUserId).filter((id): id is string => typeof id === "string" && id.length > 0))];
    const usernames = [...new Set(auditRows.map(row => row.actorUsername).filter((name): name is string => typeof name === "string" && name.length > 0))];
    const currentById = new Map<string, string>();
    const currentByName = new Map<string, string>();
    if (userIds.length || usernames.length) {
      const users = await db.selectFrom("users").select(["id", "username"])
        .where(eb => eb.or([
          ...(userIds.length ? [eb("id", "in", userIds)] : []),
          ...(usernames.length ? [eb("username", "in", usernames)] : []),
        ]))
        .execute();
      for (const user of users) {
        currentById.set(user.id, user.username);
        currentByName.set(user.username, user.id);
      }
    }
    const formatActor = (row: { actorUserId: string | null; actorUsername: string | null }): string => {
      const recorded = row.actorUsername ?? "system";
      if (!row.actorUserId || !row.actorUsername) return recorded;
      const currentName = currentById.get(row.actorUserId);
      const shortId = row.actorUserId.slice(-6);
      if (currentName && currentName !== row.actorUsername) {
        return `${recorded} (now ${currentName}, #${shortId})`;
      }
      const holder = currentByName.get(row.actorUsername);
      if (holder && holder !== row.actorUserId) {
        return `${recorded} (former account #${shortId})`;
      }
      return recorded;
    };
    for (const row of auditRows) {
      const detail = parseObject(row.detail);
      if (row.actorUserId && detail["actorUserId"] === undefined) {
        detail["actorUserId"] = row.actorUserId;
        const currentName = currentById.get(row.actorUserId);
        if (currentName && row.actorUsername && currentName !== row.actorUsername) {
          detail["actorCurrentUsername"] = currentName;
        }
      }
      entries.set(`audit:${row.id}`, {
        id: `audit:${row.id}`, category: classifyActivity(row.action), source: "Audit", occurredAt: row.occurredAt,
        actor: formatActor(row), action: row.action, target: `${row.targetType}:${row.targetId}`, detail,
      });
    }
  }
  if (ids("event").length) {
    for (const row of await db.selectFrom("events").selectAll().select(jsonText("payload")).where("eventId", "in", ids("event")).execute()) {
      entries.set(`event:${row.eventId}`, {
        id: `event:${row.eventId}`, category: classifyActivity(row.type), source: "Event", occurredAt: row.occurredAt,
        actor: row.producer, action: row.type, target: row.subject ?? "—", detail: parseObject(row.payload),
        ...(row.correlationId ? { correlationId: row.correlationId } : {}),
        ...(row.causationId ? { causationId: row.causationId } : {}),
      });
    }
  }
  return {
    entries: picked.flatMap(row => entries.get(`${row.source}:${row.id}`) ?? []),
    total: counts.reduce((sum, row) => sum + Number(row.n), 0),
    asOf: new Date(asOf).toISOString(),
  };
}

export function registerActivityLogRoutes(
  app: FastifyInstance,
  db: Kysely<Db>,
  requireAdmin: (request: any, reply: any) => Promise<unknown>,
): void {
  const route = (path: string, read: (db: Kysely<Db>, query: Query) => Promise<unknown>) =>
    app.get(path, async (request, reply) => {
      if (!await requireAdmin(request, reply)) return;
      try {
        return await read(db, (request.query ?? {}) as Query);
      } catch (error) {
        if (error instanceof RangeError) return reply.code(400).send({ error: error.message });
        throw error;
      }
    });
  route("/api/v1/system/activity", readActivity);
  route("/api/v1/system/activity/timeline", readTimeline);
}
