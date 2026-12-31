/** The worker that reads the pages of one site. See site-runner.ts. */
import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { IndexerError } from "@tantalar/contracts";
import { readSiteFile, resolveSiteDownload, searchSite, SiteFileError, summarize, type SiteFile } from "./site-file.js";
import { checkPublicUrl, fetchSitePage } from "./site-net.js";
import type { SiteAsk, SiteHooks, SiteReply, SiteWorkerData } from "./site-runner.js";

/** Very deep templates or blocks stop the reader with an error of the engine. */
function read(source: string): SiteFile {
  try {
    return readSiteFile(source);
  } catch (error) {
    throw error instanceof SiteFileError ? error : new SiteFileError("it is too complex to read");
  }
}

/** Ask the server for a hook, and wait. When the hook rejects, the server ends this worker. */
async function ask(message: SiteAsk): Promise<void> {
  const allowed = once(parentPort!, "message");
  parentPort!.postMessage(message);
  await allowed;
}
const serverHooks: SiteHooks = {
  beforeRequest: () => ask({ ask: "beforeRequest" }),
  limited: (retryAfter) => ask({ ask: "limited", retryAfter }),
};

async function run({ job, hooked }: SiteWorkerData): Promise<unknown> {
  if (job.kind === "read") return summarize(read(job.source));
  const target = { file: read(job.source), baseUrl: job.baseUrl, values: job.values };
  const fetchPage = (request: Parameters<typeof fetchSitePage>[0]) => fetchSitePage(request, undefined, undefined, hooked ? serverHooks : undefined);
  if (job.kind === "search") return searchSite(target, job.query, fetchPage);
  const link = await resolveSiteDownload(target, job.url, job.title, fetchPage);
  if (/^https?:/i.test(link)) await checkPublicUrl(link);
  return link;
}

/** The text of an unknown error can quote an address, so only its code leaves the worker. */
function describe(error: unknown): Extract<SiteReply, { ok: false }> {
  if (error instanceof IndexerError) return { ok: false, code: error.code, message: error.message };
  if (error instanceof SiteFileError) return { ok: false, code: "invalid_query", message: `Tantalar cannot use this site file: ${error.message}` };
  const { name, code } = error as { name?: string; code?: unknown };
  if (name === "TimeoutError" || name === "AbortError") return { ok: false, code: "unavailable", message: "the site did not answer within 10 seconds" };
  return { ok: false, code: "unavailable", message: `the site could not be reached${typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : ""}` };
}

parentPort!.postMessage(await run(workerData as SiteWorkerData).then((value): SiteReply => ({ ok: true, value }), describe));
