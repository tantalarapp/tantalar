/**
 * The connection to SABnzbd: one API call, and the test of a connection.
 * The server uses this file to test settings before it saves them, so a test
 * and a download use the same code. Keys never go into a message.
 */
import { isAbsolute } from "node:path";
import { DownloadClientError } from "@tantalar/contracts";

/** Shorter than the time that the server gives a plugin call, so the reason below arrives. */
const REQUEST_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const NOT_SABNZBD = "The address of SABnzbd gives an answer that is not from SABnzbd.";

export type Answer = Record<string, any>;
/** One API call. With an NZB file it is an upload. */
export type SabApi = (mode: string, params?: Record<string, string>, nzb?: Uint8Array) => Promise<Answer>;

export function sabApi(cfg: Record<string, unknown>): SabApi {
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:8081").replace(/\/+$/, "");
  const apiKey = String(cfg.apiKey ?? ""); // secret; never logged
  return async (mode, params = {}, nzb) => {
    const fields = { mode, output: "json", ...(apiKey ? { apikey: apiKey } : {}), ...params };
    let res: Response, text: string;
    try {
      const signal = AbortSignal.timeout(nzb ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      if (nzb) {
        const body = new FormData();
        for (const [key, value] of Object.entries(fields)) body.set(key, value);
        body.set("name", new Blob([new Uint8Array(nzb)], { type: "application/x-nzb" }), "release.nzb");
        res = await fetch(`${baseUrl}/api`, { redirect: "error", method: "POST", body, signal });
      } else res = await fetch(`${baseUrl}/api?${new URLSearchParams(fields)}`, { redirect: "error", signal });
      text = await res.text();
    } catch {
      throw new DownloadClientError("unavailable", "SABnzbd did not answer. Check its address.");
    }
    // SABnzbd accepts only the host names that it knows. That refusal has the same status as a wrong key.
    if (res.status === 403 && /hostname verification/i.test(text)) {
      throw new DownloadClientError("blocked", "SABnzbd refused the host name in its address. Use the IP address, or add the name to host_whitelist in SABnzbd under Config, Special.");
    }
    if (res.status === 401 || res.status === 403) throw new DownloadClientError("blocked", "SABnzbd refused the API key. Check the address, and use the API key, not the NZB key.");
    if (res.status === 404) throw new DownloadClientError("unavailable", NOT_SABNZBD);
    if (!res.ok) throw new DownloadClientError("unavailable", `SABnzbd API ${res.status} on ${mode}`);
    // A reverse proxy can answer with a page of its own.
    try { return JSON.parse(text) as Answer; }
    catch { throw new DownloadClientError("unavailable", NOT_SABNZBD); }
  };
}

/** The version, and the folder where SABnzbd puts the finished downloads of Tantalar, as SABnzbd sees it. */
export async function sabConnection(api: SabApi): Promise<{ version: string; folder: string }> {
  // "version" answers also with a wrong key. This question needs the full key.
  const status = (await api("fullstatus", { skip_dashboard: "1" })).status as Answer | undefined;
  const version = typeof status?.version === "string" ? status.version : "";
  if (!version) throw new DownloadClientError("unavailable", NOT_SABNZBD);
  const rows = (await api("get_config", { section: "categories" })).config?.categories;
  // A category can have a folder of its own. A relative one is inside the complete folder.
  const own = Array.isArray(rows) ? String(rows.find((row: Answer) => row?.name === "tantalar")?.dir ?? "").replace(/[*]+$/, "") : "";
  return { version, folder: isAbsolute(own) ? own : String(status!.completedir ?? "") };
}

/** Test a connection with settings that are not saved. */
export const testConnection = (cfg: Record<string, unknown>) => sabConnection(sabApi(cfg));
