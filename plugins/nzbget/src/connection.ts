/**
 * The connection to NZBGet: one API call, and the test of a connection.
 * The server uses this file to test settings before it saves them, so a test
 * and a download use the same code. Passwords never go into a message.
 */
import { isAbsolute } from "node:path";
import { DownloadClientError } from "@tantalar/contracts";

/** Shorter than the time that the server gives a plugin call, so the reason below arrives. */
const REQUEST_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const NOT_NZBGET = "The address of NZBGet gives an answer that is not from NZBGet.";

/** One API call. It gives the result of the method. */
export type NzbgetApi = (method: string, params?: unknown[]) => Promise<any>;

export function nzbgetApi(cfg: Record<string, unknown>): NzbgetApi {
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:6789").replace(/\/+$/, "");
  const username = String(cfg.username ?? "");
  const password = String(cfg.password ?? ""); // secret; never logged
  const headers = {
    "content-type": "application/json",
    // NZBGet can close a kept connection at the moment that the next call uses it.
    connection: "close",
    ...(username ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` } : {}),
  };
  return async (method, params = []) => {
    let res: Response, text: string;
    try {
      const signal = AbortSignal.timeout(method === "append" ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      res = await fetch(`${baseUrl}/jsonrpc`, { redirect: "error", method: "POST", headers, body: JSON.stringify({ method, params, id: 1 }), signal });
      text = await res.text();
    } catch {
      throw new DownloadClientError("unavailable", "NZBGet did not answer. Check its address.");
    }
    if (res.status === 401 || res.status === 403) throw new DownloadClientError("blocked", "NZBGet refused the sign-in. Check the address, user name and password.");
    if (res.status === 404) throw new DownloadClientError("unavailable", NOT_NZBGET);
    // A reverse proxy can answer while NZBGet does not run.
    if (!res.ok) throw new DownloadClientError("unavailable", `NZBGet is not available at its address (HTTP ${res.status}).`);
    let answer: { result?: unknown; error?: { message?: unknown } } | null;
    try { answer = JSON.parse(text) as typeof answer; }
    catch { throw new DownloadClientError("unavailable", NOT_NZBGET); }
    // A user with fewer rights signs in, but cannot use the queue.
    if (/access denied/i.test(String(answer?.error?.message ?? ""))) {
      throw new DownloadClientError("blocked", "NZBGet does not let this user control downloads. Use the user name in ControlUsername, in NZBGet under Settings, Security.");
    }
    if (!answer || typeof answer !== "object" || !("result" in answer)) throw new DownloadClientError("unavailable", NOT_NZBGET);
    return answer.result;
  };
}

/** The version, and the folder where NZBGet puts the finished downloads of Tantalar, as NZBGet sees it. */
export async function nzbgetConnection(api: NzbgetApi): Promise<{ version: string; folder: string }> {
  const version = await api("version");
  const rows = await api("config");
  if (typeof version !== "string" || !Array.isArray(rows)) throw new DownloadClientError("unavailable", NOT_NZBGET);
  const options = new Map((rows as Array<{ Name?: string; Value?: string }>).map((row) => [row.Name ?? "", row.Value ?? ""]));
  // A category can have a folder of its own. Without one, NZBGet uses a folder inside the folder for all downloads.
  const category = [...options].find(([name, value]) => /^Category\d+\.Name$/.test(name) && value.toLowerCase() === "tantalar")?.[0];
  const own = category ? options.get(category.replace(/Name$/, "DestDir")) ?? "" : "";
  return { version, folder: isAbsolute(own) ? own : options.get("DestDir") ?? "" };
}

/** Test a connection with settings that are not saved. */
export const testConnection = (cfg: Record<string, unknown>) => nzbgetConnection(nzbgetApi(cfg));
