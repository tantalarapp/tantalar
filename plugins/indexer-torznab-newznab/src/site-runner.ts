/**
 * Run one job of a site file in a worker. The file itself, a pattern in it or a page
 * of the site can take very long to read. In a worker it cannot stop the server, and the
 * worker ends at the time limit.
 */
import { Worker } from "node:worker_threads";
import { IndexerError, type IndexerErrorCode } from "@tantalar/contracts";
import type { SiteQuery } from "./site-file.js";
import type { SiteValues } from "./site-settings.js";
import type { WireRelease } from "./wire.js";

interface Site {
  /** The text of the site file. */
  readonly source: string;
  readonly baseUrl: string;
  readonly values: SiteValues;
}
export type SiteJob =
  /** Check a file, and give its summary. No page of the site is read. */
  | { readonly kind: "read"; readonly source: string }
  | (Site & { readonly kind: "search"; readonly query: SiteQuery })
  | (Site & { readonly kind: "resolve"; readonly url: string; readonly title: string });
export type SiteReply = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: IndexerErrorCode; readonly message: string };

/** The caller counts the requests of a job. When a hook rejects, the job ends with that same error. */
export interface SiteHooks {
  /** Runs before each request that leaves the server, also for a redirect. The request waits for it. */
  readonly beforeRequest: () => Promise<void>;
  /** The site answered HTTP 429. `retryAfter` is the text of its Retry-After header. */
  readonly limited: (retryAfter?: string) => Promise<void>;
}
export interface SiteWorkerData {
  readonly job: SiteJob;
  /** True when the caller gave hooks. The worker then asks before each request. */
  readonly hooked: boolean;
}
/** A hook that the worker asks for. It waits for an empty message before it continues. */
export type SiteAsk = { readonly ask: "beforeRequest" } | { readonly ask: "limited"; readonly retryAfter?: string | undefined };

const JOB_TIMEOUT_MS = 30_000;

/** The time limit is for the full job, so it includes the time that the hooks take. */
function run(job: SiteJob, timeoutMs = JOB_TIMEOUT_MS, hooks?: SiteHooks): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const workerData: SiteWorkerData = { job, hooked: hooks !== undefined };
    const worker = new Worker(new URL("./site-worker.js", import.meta.url), { workerData, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    let ended = false;
    const timer = setTimeout(() => finish(job.kind === "read"
      ? { ok: false, code: "invalid_query", message: "Tantalar cannot use this site file: it takes too long to read" }
      : { ok: false, code: "unavailable", message: `the search did not end within ${timeoutMs / 1_000} seconds` }), timeoutMs);
    const end = () => {
      ended = true;
      clearTimeout(timer);
      void worker.terminate();
    };
    const finish = (reply: SiteReply) => {
      end();
      if (reply.ok) resolve(reply.value);
      else reject(new IndexerError(reply.code, reply.message));
    };
    const answer = async (asked: SiteAsk) => {
      try {
        await (asked.ask === "limited" ? hooks?.limited(asked.retryAfter) : hooks?.beforeRequest());
        if (!ended) worker.postMessage(null);
      } catch (error) {
        end();
        reject(error);
      }
    };
    worker.on("message", (message: SiteReply | SiteAsk) => {
      if (ended) return;
      if ("ask" in message) void answer(message);
      else finish(message);
    });
    worker.once("error", () => finish({ ok: false, code: "unavailable", message: "the reader of the site file stopped" }));
    worker.once("exit", () => finish({ ok: false, code: "unavailable", message: "the reader of the site file stopped" }));
  });
}

export type SiteRunner = (job: SiteJob, timeoutMs?: number, hooks?: SiteHooks) => Promise<unknown>;
export const runSiteJob: SiteRunner = run;
export type SiteSearchResult = { readonly releases: readonly WireRelease[]; readonly requests: number };
