/**
 * Append-only event log + typed event bus (ADR-0007).
 * Append precedes fan-out. No update/delete path exists.
 */
import { validateEnvelope, uuidv7, type EventEnvelope } from "@tantalar/contracts";
import { Kysely, sql } from "kysely";
import { getSqliteDatabase, jsonText, type Db, type EventsTable } from "@tantalar/db";

export interface PublishInput {
  type: string;
  producer: string;
  payload?: Record<string, unknown>;
  subject?: string;
  correlationId?: string;
  causationId?: string;
  metadata?: Record<string, unknown>;
  eventId?: string; // used by replay-driven re-appends in tests only
}

type Subscriber = (envelope: EventEnvelope) => void | Promise<void>;

export interface EventBusOptions {
  /** Max time `fanout` waits for slow subscribers before returning to the producer. */
  fanoutTimeoutMs?: number;
}

const DEFAULT_FANOUT_TIMEOUT_MS = 1_000;

export class EventBus {
  readonly #db: Kysely<Db>;
  readonly #subscribers = new Set<{ prefix: string; fn: Subscriber }>();
  readonly #fanoutTimeoutMs: number;
  #sqliteInsertStmt: { run: (...params: unknown[]) => unknown } | null | undefined = undefined;

  constructor(db: Kysely<Db>, options: EventBusOptions = {}) {
    this.#db = db;
    this.#fanoutTimeoutMs = Math.max(0, options.fanoutTimeoutMs ?? DEFAULT_FANOUT_TIMEOUT_MS);
  }

  /** Append to the log first; then fan out to subscribers. */
  async publish(input: PublishInput): Promise<EventEnvelope> {
    const envelope = await this.append(input);
    await this.fanout(envelope);
    return envelope;
  }

  /**
   * Append without fan-out. Pass a transaction to commit the event with other
   * writes, then call `fanout` after the commit.
   */
  async append(input: PublishInput, db: Kysely<Db> = this.#db): Promise<EventEnvelope> {
    const envelope: EventEnvelope = {
      schemaVersion: 1,
      eventId: input.eventId ?? uuidv7(),
      type: input.type,
      occurredAt: new Date().toISOString(),
      producer: input.producer,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
      payload: input.payload ?? {},
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    validateEnvelope(envelope);

    const row: EventsTable = {
      eventId: envelope.eventId,
      schemaVersion: envelope.schemaVersion,
      type: envelope.type,
      occurredAt: envelope.occurredAt,
      producer: envelope.producer,
      subject: envelope.subject ?? null,
      correlationId: envelope.correlationId ?? null,
      causationId: envelope.causationId ?? null,
      payload: JSON.stringify(envelope.payload),
      metadata: envelope.metadata ? JSON.stringify(envelope.metadata) : null,
    };
    // Idempotency: duplicate eventId is a no-op append, not an error.
    if (db === this.#db) {
      const sqlite = getSqliteDatabase(this.#db);
      if (sqlite && sqlite.open && !sqlite.inTransaction) {
        if (this.#sqliteInsertStmt === undefined) {
          this.#sqliteInsertStmt = sqlite.prepare<unknown[]>(
            `INSERT INTO events (
              event_id, schema_version, type, occurred_at, producer,
              subject, correlation_id, causation_id, payload, metadata
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (event_id) DO NOTHING`,
          );
        }
        if (this.#sqliteInsertStmt) {
          this.#sqliteInsertStmt.run(
            row.eventId,
            row.schemaVersion,
            row.type,
            row.occurredAt,
            row.producer,
            row.subject,
            row.correlationId,
            row.causationId,
            row.payload,
            row.metadata,
          );
          return envelope;
        }
      }
    }
    await db
      .insertInto("events")
      .values(row)
      .onConflict((oc) => oc.column("eventId").doNothing())
      .execute();
    return envelope;
  }

  async fanout(envelope: EventEnvelope): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const sub of [...this.#subscribers]) {
      if (!envelope.type.startsWith(sub.prefix)) continue;
      // Dispatch every matching subscriber concurrently so a slow or failing
      // subscriber never delays other subscribers or blocks the producer.
      const task = Promise.resolve()
        .then(() => sub.fn(envelope))
        .catch(() => undefined);
      tasks.push(task);
    }
    if (tasks.length === 0) return;
    const allDone = Promise.all(tasks).then(() => undefined);
    if (this.#fanoutTimeoutMs === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.#fanoutTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  subscribe(prefix: string, fn: Subscriber): () => void {
    const entry = { prefix, fn };
    this.#subscribers.add(entry);
    return () => this.#subscribers.delete(entry);
  }

  /** Replay API: by time range, type prefix, subject, or correlationId. */
  async read(filter: {
    from?: string;
    to?: string;
    typePrefix?: string;
    subject?: string;
    correlationId?: string;
    limit?: number;
    afterEventId?: string;
    /** Return the most recently appended matching events first. */
    newestFirst?: boolean;
  }): Promise<EventEnvelope[]> {
    // Insertion order is the authoritative tiebreaker: UUIDv7 random bits do
    // not preserve append order within one occurredAt millisecond. Keep the
    // historical replay default ascending, while bounded UIs can explicitly
    // ask for the newest slice. PostgreSQL has no rowid: there the event ID
    // gives a stable order within one millisecond.
    const sqlite = getSqliteDatabase(this.#db) !== null;
    const tiebreaker = sqlite ? sql`rowid` : sql.ref("eventId");
    const direction = filter.newestFirst ? "desc" : "asc";
    let q = selectEvents(this.#db).orderBy("occurredAt", direction).orderBy(tiebreaker, direction);
    if (filter.from) q = q.where("occurredAt", ">=", filter.from);
    if (filter.to) q = q.where("occurredAt", "<=", filter.to);
    if (filter.typePrefix) q = q.where("type", "like", `${filter.typePrefix}%`);
    if (filter.subject) q = q.where("subject", "=", filter.subject);
    if (filter.correlationId) q = q.where("correlationId", "=", filter.correlationId);
    if (filter.afterEventId) {
      // Cursor pagination uses the identical tiebreaker in one query.
      const anchor = await this.#db
        .selectFrom("events")
        .select(["occurredAt", "eventId"])
        .$if(sqlite, (select) => select.select(sql<number>`rowid`.as("rowid")))
        .where("eventId", "=", filter.afterEventId)
        .executeTakeFirst();
      if (!anchor) throw new Error(`unknown afterEventId ${filter.afterEventId}`);
      q = sqlite
        ? q.where(sql`rowid`, ">", anchor.rowid)
        : q.where(sql<boolean>`(${sql.ref("occurredAt")}, ${sql.ref("eventId")}) > (${anchor.occurredAt}, ${anchor.eventId})`);
    }
    const rows = await q.limit(filter.limit ?? 1000).execute();
    return rows.map(rowToEnvelope);
  }

  async count(): Promise<number> {
    const [row] = await this.#db
      .selectFrom("events")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .execute();
    return Number(row?.n ?? 0);
  }
}

/** Stored events with the JSON text that rowToEnvelope reads. */
export function selectEvents(db: Kysely<Db>) {
  return db.selectFrom("events").select(["eventId", "schemaVersion", "type", "occurredAt", "producer", "subject", "correlationId", "causationId",
    jsonText("payload"), jsonText("metadata")]);
}

export function rowToEnvelope(row: EventsTable): EventEnvelope {
  const { schemaVersion, eventId, type, occurredAt, producer, subject, correlationId, causationId, payload, metadata } = row;
  const envelope: Partial<Record<keyof EventEnvelope, unknown>> = { schemaVersion, eventId, type, occurredAt, producer };
  if (subject !== null) envelope.subject = subject;
  if (correlationId !== null) envelope.correlationId = correlationId;
  if (causationId !== null) envelope.causationId = causationId;
  envelope.payload = JSON.parse(payload);
  if (metadata) envelope.metadata = JSON.parse(metadata);
  return validateEnvelope(envelope);
}
