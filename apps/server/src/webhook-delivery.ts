/**
 * Deliveries to the webhook destinations in Integrations (`outbound_webhooks`).
 *
 * Every active destination gets the events that it selected. A request of the
 * flow step "Send webhook" goes only to the target of that step. Each
 * destination gets one event at a time, in order, and never delays the
 * producer of the event or another destination.
 */
import { EventTypes, type EventEnvelope } from "@tantalar/contracts";
import type { Db } from "@tantalar/db";
import { deliverWebhook } from "dev.tantalar.plugin.webhook/delivery";
import type { Kysely } from "kysely";
import type { EventBus } from "./events.js";
import { safeJobError } from "./scheduler.js";

/** Events that can wait for one destination. A receiver that stays down must not fill the memory. */
const MAX_WAITING = 1000;

interface Options {
  db: Kysely<Db>;
  bus: EventBus;
  log: { warn(detail: Record<string, unknown>, message: string): void };
}

export class WebhookDeliveries {
  readonly #options: Options;
  readonly #work = new Set<Promise<void>>();
  /** The last delivery and the number of unfinished deliveries of each destination. */
  readonly #lines = new Map<string, { last: Promise<void>; waiting: number }>();
  readonly #stopped = new AbortController();
  #unsubscribe: (() => void) | null = null;

  constructor(options: Options) {
    this.#options = options;
  }

  start(): void {
    this.#unsubscribe ??= this.#options.bus.subscribe("dev.tantalar.event.", (envelope) => {
      const work = this.#onEvent(envelope)
        .catch((error) => this.#options.log.warn({ error: safeJobError(error) }, "webhook delivery failed"))
        .finally(() => this.#work.delete(work));
      this.#work.add(work);
    });
  }

  /** Stop the open requests and drop the waiting events. */
  async stop(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#stopped.abort();
    await Promise.all(this.#work);
  }

  async #onEvent(envelope: EventEnvelope): Promise<void> {
    const rows = await this.#options.db.selectFrom("outbound_webhooks").select(["id", "eventTypes"]).where("active", "=", 1).execute();
    const selected = rows.filter((row) => envelope.type === EventTypes.FlowWebhookRequested
      ? row.id === envelope.payload["targetId"]
      : (JSON.parse(row.eventTypes) as string[]).some((prefix) => envelope.type.startsWith(prefix)));
    await Promise.all(selected.map((row) => this.#enqueue(row.id, envelope)));
  }

  #enqueue(id: string, envelope: EventEnvelope): Promise<void> {
    const line = this.#lines.get(id) ?? { last: Promise.resolve(), waiting: 0 };
    if (line.waiting >= MAX_WAITING) {
      this.#options.log.warn({ webhookId: id, type: envelope.type }, "webhook event dropped: too many events wait for this destination");
      return Promise.resolve();
    }
    this.#lines.set(id, line);
    line.waiting += 1;
    line.last = line.last
      .then(() => this.#deliver(id, envelope))
      .catch((error) => this.#options.log.warn({ webhookId: id, error: safeJobError(error) }, "webhook delivery failed"))
      .finally(() => {
        line.waiting -= 1;
        if (!line.waiting) this.#lines.delete(id);
      });
    return line.last;
  }

  async #deliver(id: string, envelope: EventEnvelope): Promise<void> {
    if (this.#stopped.signal.aborted) return;
    // Read the destination now: it can be deleted while an event waits.
    const row = await this.#options.db.selectFrom("outbound_webhooks").select(["url", "secretEnvVar"])
      .where("id", "=", id).where("active", "=", 1).executeTakeFirst();
    if (!row) return;
    const secret = process.env[row.secretEnvVar];
    if (!secret) {
      await this.#record(id, "skipped_no_secret", `env var ${row.secretEnvVar} not set`);
      return;
    }
    const result = await deliverWebhook({
      url: row.url, body: JSON.stringify(envelope), secret, maxRetries: 3, timeoutMs: 10_000, signal: this.#stopped.signal,
    });
    if (this.#stopped.signal.aborted && !result.ok) return;
    await this.#record(id, result.ok ? "delivered" : "failed", result.detail?.slice(0, 200) ?? `status ${result.status}`);
  }

  async #record(id: string, lastStatus: string, lastDetail: string): Promise<void> {
    await this.#options.db.updateTable("outbound_webhooks")
      .set({ lastStatus, lastDetail, lastDeliveryAt: new Date().toISOString() }).where("id", "=", id).execute();
  }
}
