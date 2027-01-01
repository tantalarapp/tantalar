/**
 * Grabs: requests for the NZB or torrent file of a release. An indexer can count them apart from
 * searches, so they have their own record and their own optional limit. A refusal of the indexer
 * pauses grabs with and without that limit. The bytes of the download
 * itself are no grab, and a magnet link needs none.
 *
 * A grab is saved before its request leaves, so a restart or a second grab at the same time
 * cannot use the same place. The record is separate from the one of searches, so that a grab does
 * not wait for a slow search and neither can overwrite the other.
 */
import { DownloadClientError, grabPauseMessage } from "@tantalar/contracts";
import type { PluginDocumentStore } from "@tantalar/db";
import { asksToWait, inTurn, refusalEnd } from "./indexer-budget.js";
import type { IndexerSettingsRecord } from "./indexer-settings.js";

const OWNER = "dev.tantalar.core.indexer-grabs";
const DAY = 86_400_000;
export const MAX_GRAB_WINDOW_MS = 31 * DAY;

interface Grabs { times: number[]; until: number; strikes: number }

export interface GrabUsage {
  /** Grabs in the period of the limit. */
  readonly used: number;
  /** Null without a limit. */
  readonly remaining: number | null;
  /** ISO time when a grab is possible again. Null when it is possible now. */
  readonly recoverAt: string | null;
  readonly reason: "limit" | "provider" | null;
}

export class IndexerGrabs {
  constructor(private store: PluginDocumentStore, private recordOf: (id: string) => Promise<IndexerSettingsRecord | null>) {}

  async #read(id: string): Promise<Grabs> {
    return { times: [], until: 0, strikes: 0, ...(await this.store.get(OWNER, id))?.doc as Partial<Grabs> | undefined };
  }

  #turn<T>(id: string, work: () => Promise<T>): Promise<T> {
    return inTurn(`${OWNER}:${id}`, false, work);
  }

  #usage(record: IndexerSettingsRecord, { times, until }: Grabs, now: number): GrabUsage {
    const limit = record.maxGrabsPerWindow;
    const recent = times.filter(at => at > now - record.grabWindowMs);
    const free = limit && recent.length >= limit ? recent[recent.length - limit]! + record.grabWindowMs : 0;
    const refused = until > now ? until : 0;
    const end = Math.max(free, refused);
    return {
      used: recent.length,
      remaining: limit ? Math.max(0, limit - recent.length) : null,
      recoverAt: end ? new Date(end).toISOString() : null,
      reason: !end ? null : refused >= free ? "provider" : "limit",
    };
  }

  #refused(record: IndexerSettingsRecord, until: string): DownloadClientError {
    return new DownloadClientError("blocked", grabPauseMessage(`${record.name} refused more download requests (grabs).`, until));
  }

  async view(record: IndexerSettingsRecord): Promise<GrabUsage> {
    return this.#usage(record, await this.#read(record.id), Date.now());
  }

  /** Grabs in the last 24 hours. */
  async day(id: string): Promise<number> {
    const { times } = await this.#read(id);
    return times.filter(at => at > Date.now() - DAY).length;
  }

  /** Take one place, or refuse. Call it directly before the request. */
  async begin(id: string): Promise<void> {
    await this.#turn(id, async () => {
      // The limit can change while this grab waits for its turn.
      const record = await this.recordOf(id);
      if (!record) return;
      const state = await this.#read(id);
      const now = Date.now();
      const { recoverAt, reason } = this.#usage(record, state, now);
      if (recoverAt) {
        throw reason === "provider" ? this.#refused(record, recoverAt)
          : new DownloadClientError("blocked", grabPauseMessage(`Tantalar paused download requests to ${record.name}. The account reached its grab limit of ${record.maxGrabsPerWindow}.`, recoverAt));
      }
      const keep = Math.max(DAY, record.grabWindowMs);
      state.times = [...state.times.filter(at => at > now - keep), now];
      await this.store.put(OWNER, id, state);
    });
  }

  /**
   * What the indexer answered. A refusal, such as HTTP 429, pauses the grabs of this indexer.
   * It then rejects with that pause, so that the release waits and does not count as a dead link.
   */
  async answered(id: string, status: number, retryAfter?: string): Promise<void> {
    await this.#turn(id, async () => {
      const record = await this.recordOf(id);
      if (!record) return;
      const wait = asksToWait({ status, ...(retryAfter ? { retryAfter } : {}) });
      const state = await this.#read(id);
      const now = Date.now();
      if (wait) {
        // Answers of grabs that ran at the same time are one refusal.
        if (state.until <= now) state.strikes++;
        state.until = Math.max(state.until, refusalEnd(retryAfter, record.budget.recoveryMinutes, state.strikes - 1, now));
      } else if (status >= 200 && status < 300 && state.strikes && state.until <= now) {
        state.strikes = state.until = 0;
      } else return;
      await this.store.put(OWNER, id, state);
      if (wait) throw this.#refused(record, new Date(state.until).toISOString());
    });
  }

  /** An answer of the indexer says that its plan has no grab left now. */
  async usedUp(id: string): Promise<void> {
    await this.#turn(id, async () => {
      const record = await this.recordOf(id);
      if (!record) return;
      const state = await this.#read(id);
      await this.store.put(OWNER, id, { ...state, until: Math.max(state.until, Date.now() + record.budget.recoveryMinutes * 60_000) });
    });
  }

  async remove(id: string): Promise<void> {
    await this.#turn(id, async () => { await this.store.delete(OWNER, id); });
  }
}
