/**
 * The connection to qBittorrent: its session, one WebUI call, and the test of a connection.
 * The server uses this file to test settings before it saves them, so a test
 * and a download use the same code. Passwords never go into a message.
 */
import { isAbsolute, join } from "node:path";
import { DownloadClientError } from "@tantalar/contracts";

/** Shorter than the time that the server gives a plugin call, so the reason below arrives. */
const REQUEST_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
const NOT_QBITTORRENT = "The address of qBittorrent gives an answer that is not from qBittorrent.";

/** One WebUI call. The status stays visible, because it is a part of several answers. */
export interface QbitTransport {
  call(method: "GET" | "POST", path: string, fields?: Record<string, string>, torrentFile?: Uint8Array): Promise<{ status: number; text: string }>;
}

export function httpTransport(cfg: Record<string, unknown>): QbitTransport {
  const baseUrl = String(cfg.baseUrl ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
  const username = String(cfg.username ?? "");
  const password = String(cfg.password ?? "");
  // The WebUI refuses a request whose Referer or Origin is another site.
  const headers = { referer: baseUrl };
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    try { return await fetch(`${baseUrl}${path}`, { redirect: "error", ...init, signal: AbortSignal.timeout(init.body instanceof FormData ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS) }); }
    catch { throw new DownloadClientError("unavailable", "qBittorrent did not answer. Check its address."); }
  };

  let session: Promise<string> | null = null;
  const signIn = async (): Promise<string> => {
    // Without a name, qBittorrent must trust the address of Tantalar.
    if (!username) return "";
    const res = await send("/api/v2/auth/login", { method: "POST", headers, body: new URLSearchParams({ username, password }) });
    // Up to 5.1 a wrong password gives 200 with "Fails.". Later versions give 401. The cookie name also differs.
    const text = await res.text();
    if (res.status === 403 && /banned/i.test(text)) {
      throw new DownloadClientError("blocked", "qBittorrent blocks Tantalar after too many wrong passwords. Restart qBittorrent or wait for its ban to end, then save the settings again.");
    }
    if (res.status === 401 || res.status === 403 || text.startsWith("Fails")) {
      throw new DownloadClientError("blocked", "qBittorrent refused the sign-in. Check the address, user name and password, then save the settings again.");
    }
    // A reverse proxy can answer while qBittorrent does not run.
    if (!res.ok) throw new DownloadClientError("unavailable", `qBittorrent is not available at its address (HTTP ${res.status}).`);
    return res.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
  };
  // qBittorrent bans an address after a few wrong passwords, so a refused sign-in is not sent again.
  // An answer without a cookie is no session, for example the page of a reverse proxy.
  const cookie = (): Promise<string> => session ??= signIn().then((sid) => {
    if (!sid) session = null;
    return sid;
  }, (error: unknown) => {
    if ((error as DownloadClientError).code !== "blocked") session = null;
    throw error;
  });

  return {
    async call(method, path, fields = {}, torrentFile) {
      const request = async (sid: string): Promise<Response> => {
        const auth = sid ? { ...headers, cookie: sid } : headers;
        if (method === "GET") return send(`${path}?${new URLSearchParams(fields)}`, { headers: auth });
        let body: URLSearchParams | FormData = new URLSearchParams(fields);
        if (torrentFile) {
          body = new FormData();
          for (const [key, value] of Object.entries(fields)) body.set(key, value);
          body.set("torrents", new Blob([new Uint8Array(torrentFile)], { type: "application/x-bittorrent" }), "release.torrent");
        }
        return send(path, { method, headers: auth, body });
      };
      let sid = await cookie();
      let res = await request(sid);
      // The session ended, or qBittorrent restarted.
      if (res.status === 403 && sid) {
        if (await session === sid) session = null;
        sid = await cookie();
        res = await request(sid);
      }
      if (res.status === 401 || res.status === 403) {
        throw new DownloadClientError("unavailable", "qBittorrent refused access. Check the address, user name and password.");
      }
      return { status: res.status, text: await res.text() };
    },
  };
}

/** The version, and the folder where qBittorrent puts the finished downloads of Tantalar, as qBittorrent sees it. */
export async function qbitConnection(transport: QbitTransport): Promise<{ version: string; folder: string }> {
  const read = async (path: string): Promise<string> => {
    const { status, text } = await transport.call("GET", path);
    if (status >= 400) throw new DownloadClientError("unavailable", NOT_QBITTORRENT);
    return text;
  };
  const version = /^v?(\d+\.[\w.]+)$/.exec((await read("/api/v2/app/version")).trim())?.[1];
  if (!version) throw new DownloadClientError("unavailable", NOT_QBITTORRENT);
  let preferences: { save_path?: string; auto_tmm_enabled?: boolean };
  let categories: Record<string, { savePath?: string } | undefined>;
  try {
    preferences = JSON.parse(await read("/api/v2/app/preferences")) as typeof preferences;
    categories = JSON.parse(await read("/api/v2/torrents/categories")) as typeof categories;
  } catch (error) {
    if (error instanceof DownloadClientError) throw error;
    throw new DownloadClientError("unavailable", NOT_QBITTORRENT);
  }
  const folder = preferences.save_path ?? "";
  // The folder of a category counts only when qBittorrent manages the paths itself.
  const own = preferences.auto_tmm_enabled ? categories.tantalar?.savePath ?? "" : "";
  return { version, folder: !own ? folder : isAbsolute(own) ? own : join(folder, own) };
}

/** Test a connection with settings that are not saved. */
export async function testConnection(cfg: Record<string, unknown>): Promise<{ version: string; folder: string }> {
  // Without a session, qBittorrent answers 403. It answers 401 to a host name that it does not accept, and a
  // wrong password has the same 401, so ask this first.
  const base = String(cfg.baseUrl ?? "").replace(/\/+$/, "");
  const first = await fetch(`${base}/api/v2/app/version`, { redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(() => {
    throw new DownloadClientError("unavailable", "qBittorrent did not answer. Check its address.");
  });
  await first.body?.cancel();
  if (first.status === 401) {
    throw new DownloadClientError("blocked", "qBittorrent or its proxy refused the request (HTTP 401). Check the proxy sign-in and the allowed host names in Options, WebUI.");
  }
  return qbitConnection(httpTransport(cfg));
}
