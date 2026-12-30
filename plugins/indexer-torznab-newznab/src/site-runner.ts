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

const JOB_TIMEOUT_MS = 30_000;

function run(job: SiteJob, timeoutMs = JOB_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./site-worker.js", import.meta.url), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    const timer = setTimeout(() => finish(job.kind === "read"
      ? { ok: false, code: "invalid_query", message: "Tantalar cannot use this site file: it takes too long to read" }
      : { ok: false, code: "unavailable", message: `the search did not end within ${timeoutMs / 1_000} seconds` }), timeoutMs);
    const finish = (reply: SiteReply) => {
      clearTimeout(timer);
      void worker.terminate();
      if (reply.ok) resolve(reply.value);
      else reject(new IndexerError(reply.code, reply.message));
    };
    worker.once("message", finish);
    worker.once("error", () => finish({ ok: false, code: "unavailable", message: "the reader of the site file stopped" }));
    worker.once("exit", () => finish({ ok: false, code: "unavailable", message: "the reader of the site file stopped" }));
  });
}

export type SiteRunner = (job: SiteJob, timeoutMs?: number) => Promise<unknown>;
export const runSiteJob: SiteRunner = run;
export type SiteSearchResult = { readonly releases: readonly WireRelease[]; readonly requests: number };
