/**
 * The connection to Transmission: its session, one RPC call, and the test of a connection.
 * The server uses this file to test settings before it saves them, so a test
 * and a download use the same code. Passwords never go into a message.
 */
import { DownloadClientError } from "@tantalar/contracts";

/** Shorter than the time that the server gives a plugin call, so the reason below arrives. */
const REQUEST_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const NOT_TRANSMISSION = "The address of Transmission gives an answer that is not from Transmission.";
/** Version 4.0. Before it, a new torrent cannot have labels. */
const MINIMUM_RPC_VERSION = 17;

/** One RPC call. `result` is "success" or the reason of a refusal. */
export type TransmissionRpc = (method: string, args?: Record<string, unknown>) => Promise<{ result: string; arguments: Record<string, any> }>;

/** People copy the address of the web page. The RPC has an address of its own next to it. */
export function rpcUrl(address: string): string {
  const base = address.replace(/\/+$/, "");
  if (/\/rpc$/.test(base)) return base;
  return /\/transmission(?:\/web)?$/.test(base) ? base.replace(/(?:\/web)?$/, "/rpc") : `${base}/transmission/rpc`;
}

export function transmissionRpc(cfg: Record<string, unknown>): TransmissionRpc {
  const url = rpcUrl(String(cfg.baseUrl ?? "http://127.0.0.1:9091"));
  const username = String(cfg.username ?? "");
  const password = String(cfg.password ?? ""); // secret; never logged
  const headers = {
    "content-type": "application/json",
    ...(username ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` } : {}),
  };
  let session = "";
  // Transmission can count wrong passwords, so a refused sign-in is not sent again.
  let refused: DownloadClientError | null = null;
  return async (method, args = {}) => {
    if (refused) throw refused;
    const send = async (): Promise<{ res: Response; text: string }> => {
      try {
        const res = await fetch(url, { method: "POST", headers: { ...headers, "x-transmission-session-id": session }, body: JSON.stringify({ method, arguments: args }),
          redirect: "manual", signal: AbortSignal.timeout(method === "torrent-add" ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS) });
        return { res, text: await res.text() };
      } catch {
        throw new DownloadClientError("unavailable", "Transmission did not answer. Check its address.");
      }
    };
    let { res, text } = await send();
    // The first answer gives the session. It changes after a while, and after a restart.
    if (res.status === 409) {
      session = res.headers.get("x-transmission-session-id") ?? "";
      if (session) ({ res, text } = await send());
    }
    // This answer has two causes, and Transmission does not say which one.
    if (res.status === 403) throw new DownloadClientError("blocked", "Transmission refused access. Add the address of Tantalar to rpc-whitelist in its settings. After many wrong passwords, restart Transmission.");
    if (res.status === 421) throw new DownloadClientError("blocked", "Transmission refused the host name in its address. Use the IP address, or add the name to rpc-host-whitelist in the settings of Transmission.");
    if (res.status === 401) throw refused = new DownloadClientError("blocked", "Transmission refused the sign-in. Check the address, user name and password, then save the settings again.");
    if (res.status === 404 || res.status === 409 || (res.status >= 300 && res.status < 400)) throw new DownloadClientError("unavailable", NOT_TRANSMISSION);
    // A reverse proxy can answer while Transmission does not run.
    if (!res.ok) throw new DownloadClientError("unavailable", `Transmission is not available at its address (HTTP ${res.status}).`);
    let answer: { result?: unknown; arguments?: Record<string, any> } | null;
    try { answer = JSON.parse(text) as typeof answer; }
    catch { throw new DownloadClientError("unavailable", NOT_TRANSMISSION); }
    if (typeof answer?.result !== "string") throw new DownloadClientError("unavailable", NOT_TRANSMISSION);
    return { result: answer.result, arguments: answer.arguments ?? {} };
  };
}

/** The version, and the folder where Transmission puts finished downloads, as Transmission sees it. */
export async function transmissionConnection(rpc: TransmissionRpc): Promise<{ version: string; folder: string }> {
  const { result, arguments: session } = await rpc("session-get", { fields: ["version", "rpc-version", "download-dir"] });
  const version = /^\d+\.[\w.+-]+/.exec(String(session.version ?? ""))?.[0];
  if (result !== "success" || !version) throw new DownloadClientError("unavailable", NOT_TRANSMISSION);
  if (!(Number(session["rpc-version"]) >= MINIMUM_RPC_VERSION)) {
    throw new DownloadClientError("unavailable", `Transmission ${version} is too old for Tantalar. Update it to version 4.0 or later.`);
  }
  return { version, folder: String(session["download-dir"] ?? "") };
}

/** Test a connection with settings that are not saved. */
export const testConnection = (cfg: Record<string, unknown>) => transmissionConnection(transmissionRpc(cfg));
