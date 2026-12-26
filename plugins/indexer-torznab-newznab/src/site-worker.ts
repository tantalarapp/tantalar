/** The worker that reads the pages of one site. See site-runner.ts. */
import { parentPort, workerData } from "node:worker_threads";
import { IndexerError } from "@tantalar/contracts";
import { readSiteFile, resolveSiteDownload, searchSite, SiteFileError, summarize, type SiteFile } from "./site-file.js";
import { checkPublicUrl, fetchSitePage } from "./site-net.js";
import type { SiteJob, SiteReply } from "./site-runner.js";

/** Very deep templates or blocks stop the reader with an error of the engine. */
function read(source: string): SiteFile {
  try {
    return readSiteFile(source);
  } catch (error) {
    throw error instanceof SiteFileError ? error : new SiteFileError("it is too complex to read");
  }
}

async function run(job: SiteJob): Promise<unknown> {
  if (job.kind === "read") return summarize(read(job.source));
  const target = { file: read(job.source), baseUrl: job.baseUrl, values: job.values };
  const fetchPage = (request: Parameters<typeof fetchSitePage>[0]) => fetchSitePage(request);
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

parentPort!.postMessage(await run(workerData as SiteJob).then((value): SiteReply => ({ ok: true, value }), describe));
