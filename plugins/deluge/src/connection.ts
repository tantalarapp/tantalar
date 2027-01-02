/**
 * The connection to Deluge: its session, one call, and the test of a connection.
 * The server uses this file to test settings before it saves them, so a test
 * and a download use the same code. Passwords never go into a message.
 *
 * The web page of Deluge is a program of its own. It sends each call to the
 * daemon, which has the torrents, and it can run without a connection to it.
 */
import { DownloadClientError } from "@tantalar/contracts";

/** Shorter than the time that the server gives a plugin call, so the reason below arrives. */
const REQUEST_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const NOT_DELUGE = "The address of Deluge gives an answer that is not from Deluge.";
const NOT_SIGNED_IN = 1;

/** One call to the daemon. It gives the result, or the text of the error. */
export type DelugeApi = (method: string, params?: unknown[]) => Promise<{ result: any; error: string | null }>;

export function delugeApi(cfg: Record<string, unknown>): DelugeApi {
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:8112").replace(/\/+$/, "");
  const password = String(cfg.password ?? ""); // secret; never logged

  const send = async (method: string, params: unknown[], cookie: string): Promise<{ result: any; error: { message: string; code: number } | null; cookie: string }> => {
    let res: Response, text: string;
    try {
      res = await fetch(`${baseUrl}/json`, { redirect: "error", method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify({ method, params, id: 1 }),
        signal: AbortSignal.timeout(method.startsWith("core.add_torrent") ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS) });
      text = await res.text();
    } catch {
      throw new DownloadClientError("unavailable", "Deluge did not answer. Check its address.");
    }
    if (res.status === 401 || res.status === 403) throw new DownloadClientError("blocked", "Deluge refused access at its address. Check the address and the sign-in of a proxy before it.");
    if (res.status === 404 || res.status === 405) throw new DownloadClientError("unavailable", NOT_DELUGE);
    // A reverse proxy can answer while Deluge does not run.
    if (!res.ok) throw new DownloadClientError("unavailable", `Deluge is not available at its address (HTTP ${res.status}).`);
    let answer: { result?: unknown; error?: { message?: unknown; code?: unknown } | null } | null;
    try { answer = JSON.parse(text) as typeof answer; }
    catch { throw new DownloadClientError("unavailable", NOT_DELUGE); }
    if (!answer || typeof answer !== "object" || !("result" in answer)) throw new DownloadClientError("unavailable", NOT_DELUGE);
    return { result: answer.result, error: answer.error ? { message: String(answer.error.message ?? "error"), code: Number(answer.error.code) } : null,
      cookie: res.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
  };

  let session: Promise<string> | null = null;
  const signIn = async (): Promise<string> => {
    const { result, cookie } = await send("auth.login", [password], "");
    if (result !== true) throw new DownloadClientError("blocked", "Deluge refused the password. Use the password of its web page, then save the settings again.");
    if (!cookie) throw new DownloadClientError("unavailable", NOT_DELUGE);
    return cookie;
  };
  // A refused password is not sent again.
  const cookie = (): Promise<string> => session ??= signIn().catch((error: unknown) => {
    if ((error as DownloadClientError).code !== "blocked") session = null;
    throw error;
  });

  const call = async (method: string, params: unknown[] = []) => {
    let sid = await cookie();
    let answer = await send(method, params, sid);
    // The session ended, or Deluge restarted.
    if (answer.error?.code === NOT_SIGNED_IN) {
      if (await session === sid) session = null;
      sid = await cookie();
      answer = await send(method, params, sid);
    }
    return answer;
  };

  /** Without this connection, a call to the daemon gets no answer. */
  const connect = async (): Promise<void> => {
    if ((await call("web.connected")).result === true) return;
    const hosts = ((await call("web.get_hosts")).result ?? []) as Array<[string, string, ...unknown[]]>;
    // Most installations have one daemon, on the same computer.
    const host = hosts.find(([, address]) => address === "127.0.0.1" || address === "localhost") ?? hosts[0];
    if (host) await call("web.connect", [host[0]]);
    if (!host || (await call("web.connected")).result !== true) {
      throw new DownloadClientError("unavailable", "Deluge is not available: its web page has no connection to the Deluge daemon. Start the daemon, and check it in Deluge under Connection Manager.");
    }
  };

  return async (method, params = []) => {
    await connect();
    const { result, error } = await call(method, params);
    return { result, error: error?.message ?? null };
  };
}

/** The version, and the folder where Deluge puts finished downloads, as Deluge sees it. */
export async function delugeConnection(api: DelugeApi): Promise<{ version: string; folder: string }> {
  const { result: version } = await api("daemon.get_version");
  // Version 1 does not know this question.
  if (typeof version !== "string" || !/^[2-9]/.test(version)) throw new DownloadClientError("unavailable", "Deluge is too old for Tantalar. Update it to version 2 or later.");
  const { result } = await api("core.get_config_values", [["download_location", "move_completed", "move_completed_path"]]);
  const config = (result ?? {}) as { download_location?: string; move_completed?: boolean; move_completed_path?: string };
  return { version, folder: String((config.move_completed ? config.move_completed_path : config.download_location) ?? "") };
}

/** Test a connection with settings that are not saved. */
export const testConnection = (cfg: Record<string, unknown>) => delugeConnection(delugeApi(cfg));
