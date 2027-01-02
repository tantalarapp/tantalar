/**
 * A simulated qBittorrent WebUI. Each answer (status, text, cookie name, state names) was read from the real
 * servers 4.6.7, 5.1.2 and 5.3.1 on 25 December 2026. tests/qbittorrent-client.test.ts can also run against a real one.
 * The ban, the host name check and the settings come from version 5.3.2.
 */
import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export type QbittorrentVersion = "4.6.7" | "5.1.2" | "5.3.1";
interface Row { hash: string; name: string; state: string; progress: number; size: number; completed: number; downloaded: number; save_path: string; tags: string; category: string }

export async function startQbittorrent(version: QbittorrentVersion, options: { password: string; savePath: string }) {
  const latest = version === "5.3.1";
  const torrents = new Map<string, Row>();
  const sessions = new Set<string>();
  let signIns = 0;
  /** A reverse proxy answers with this status in place of qBittorrent. */
  let proxy: number | undefined;
  /** The disk stays full. */
  let full = false;
  /** The host name in the address is not one of the server domains. */
  let refuseHost = false;
  let banned = false;
  let preferences: Record<string, unknown> = { save_path: options.savePath, auto_tmm_enabled: false };
  let categories: Record<string, unknown> = {};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const answer = (status: number, text = "", headers: Record<string, string> = {}) =>
      response.writeHead(status, { ...(text ? { "content-type": /^[[{]/.test(text) ? "application/json" : "text/plain; charset=UTF-8" } : {}), ...headers }).end(text);
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const type = request.headers["content-type"] ?? "";
    if (proxy) return answer(proxy, "<html><body>Proxy</body></html>");
    // JSON and other bodies are refused before the sign-in check.
    if (request.method === "POST" && parts.length && !/^(?:application\/x-www-form-urlencoded|multipart\/form-data)/.test(type)) return answer(400);
    const form = parts.length ? await new Response(Buffer.concat(parts), { headers: { "content-type": type } }).formData() : new FormData();
    const field = (name: string) => String(form.get(name) ?? "");
    if (refuseHost) return answer(401, "Unauthorized");
    const referer = request.headers.origin ?? request.headers.referer;
    if (referer && new URL(referer).host !== request.headers.host) return answer(401, "Unauthorized");
    if (url.pathname === "/api/v2/auth/login") {
      signIns++;
      if (banned) return answer(403, "Your IP address has been banned after too many failed authentication attempts.");
      if (field("username") !== "admin" || field("password") !== options.password) return latest ? answer(401, "Unauthorized") : answer(200, "Fails.");
      const sid = `sid/${signIns}+`;
      sessions.add(sid);
      const cookie = `${latest ? `QBT_SID_${(server.address() as AddressInfo).port}` : "SID"}=${sid}; HttpOnly; SameSite=${latest ? "Lax" : "Strict"}; path=/`;
      return latest ? answer(204, "", { "set-cookie": cookie }) : answer(200, "Ok.", { "set-cookie": cookie });
    }
    const cookies = (request.headers.cookie ?? "").split("; ").map(cookie => cookie.slice(cookie.indexOf("=") + 1));
    if (!cookies.some(sid => sessions.has(sid))) return answer(403, "Forbidden");
    if (url.pathname === "/api/v2/app/version") return answer(200, `v${version}`);
    if (url.pathname === "/api/v2/app/preferences") return answer(200, JSON.stringify(preferences));
    if (url.pathname === "/api/v2/torrents/categories") return answer(200, JSON.stringify(categories));
    const chosen = field("hashes").split("|").flatMap(hash => torrents.get(hash) ?? []);
    const set = (state: (row: Row) => string) => { for (const row of chosen) row.state = state(row); return answer(200); };
    const seeds = (row: Row) => row.progress === 1;
    switch (url.pathname.replace("/api/v2/torrents/", "")) {
      case "info": {
        const tag = url.searchParams.get("tag"), hashes = url.searchParams.get("hashes")?.split("|");
        return answer(200, JSON.stringify([...torrents.values()].filter(row => (!tag || row.tags.split(", ").includes(tag)) && (!hashes || hashes.includes(row.hash)))));
      }
      case "files": {
        const row = torrents.get(url.searchParams.get("hash") ?? "");
        return row ? answer(200, JSON.stringify([{ index: 0, name: row.name, size: row.size, progress: row.progress, priority: 1, is_seed: seeds(row), availability: -1, piece_range: [0, 0] }])) : answer(404, "Not Found");
      }
      case "add": {
        const file = form.get("torrents");
        const row = { save_path: options.savePath, tags: field("tags"), category: field("category"), progress: 0, size: 0, completed: 0, downloaded: 0 };
        const ok = (hashes: string[]) => latest ? answer(200, JSON.stringify({ added_torrent_ids: hashes, failure_count: 0, pending_count: 0, success_count: hashes.length })) : answer(200, "Ok.");
        const refused = () => latest ? answer(409, "Conflict") : answer(200, "Fails.");
        let added: Row;
        if (file instanceof File) {
          const bytes = Buffer.from(await file.arrayBuffer());
          const text = bytes.toString("latin1");
          const size = Number(/6:lengthi(\d+)e/.exec(text)?.[1]);
          const name = /4:name\d+:(.*?)12:piece length/.exec(text)?.[1];
          if (!size || !name) return answer(415, `Error: '${file.name}' is not a valid torrent file.`);
          const path = join(options.savePath, name);
          const complete = existsSync(path) && statSync(path).size === size;
          const hash = createHash("sha1").update(bytes.subarray(text.indexOf("4:info") + 6, -1)).digest("hex");
          // A file that was there already is complete, but not downloaded.
          added = { ...row, hash, name, size, progress: complete ? 1 : 0, completed: complete ? size : 0, state: "checkingResumeData" };
          setTimeout(() => { if (added.state === "checkingResumeData") added.state = complete ? "stalledUP" : "stalledDL"; }, 150);
        } else {
          // Each line is a torrent of its own, without the spaces around it.
          const hashes: string[] = [];
          for (const line of field("urls").split("\n").map(line => line.trim())) {
            const magnet = /^magnet:\?xt=urn:btih:([0-9a-fA-F]{40})(?:&dn=([^&]*))?/.exec(line);
            // qBittorrent gets the file behind an address itself, after its answer.
            const hash = magnet?.[1]!.toLowerCase() ?? (/^https?:/.test(line) ? createHash("sha1").update(line).digest("hex") : "");
            if (!hash || torrents.has(hash)) continue;
            const linked: Row = { ...row, hash, name: magnet?.[2] ?? hash, state: "queuedDL" };
            setTimeout(() => { if (linked.state === "queuedDL") linked.state = "metaDL"; }, 100);
            setTimeout(() => torrents.set(hash, linked), 15);
            hashes.push(hash);
          }
          return hashes.length ? ok(hashes) : refused();
        }
        if (torrents.has(added.hash)) return refused();
        setTimeout(() => torrents.set(added.hash, added), 15);
        return ok([added.hash]);
      }
      // Version 5 renamed these two.
      case "pause": case "resume": case "stop": case "start": {
        const [stop, start, suffix] = version === "4.6.7" ? ["pause", "resume", "paused"] : ["stop", "start", "stopped"];
        if (url.pathname.endsWith(`/${stop}`)) return set(row => `${suffix}${seeds(row) ? "UP" : "DL"}`);
        if (url.pathname.endsWith(`/${start}`)) return set(row => {
          // The measured order after a fault: missing files are searched again, and an error stays for a moment.
          if (row.state === "missingFiles") {
            const found = existsSync(join(row.save_path, row.name));
            setTimeout(() => Object.assign(row, found ? { state: "stalledUP", progress: 1 } : { state: "missingFiles" }), 150);
            return "checkingResumeData";
          }
          if (row.state === "error") {
            if (!full) setTimeout(() => { row.state = "downloading"; }, 400);
            return "error";
          }
          return seeds(row) ? "stalledUP" : row.size ? "stalledDL" : "metaDL";
        });
        return answer(404, latest ? "Endpoint does not exist" : "Not Found");
      }
      case "delete":
        setTimeout(() => {
          for (const row of chosen) {
            torrents.delete(row.hash);
            if (field("deleteFiles") === "true") rmSync(join(row.save_path, row.name), { force: true });
          }
        }, 30);
        return answer(200);
      case "deleteTags":
        return answer(200);
      default:
        return answer(404, latest ? "Endpoint does not exist" : "Not Found");
    }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    torrents,
    signIns: () => signIns,
    setProxy: (status?: number) => { proxy = status; },
    setRefuseHost: (value: boolean) => { refuseHost = value; },
    setBanned: (value: boolean) => { banned = value; },
    setCategory: (savePath: string, automatic: boolean) => { categories = { tantalar: { name: "tantalar", savePath } }; preferences = { ...preferences, auto_tmm_enabled: automatic }; },
    setFull: (value: boolean) => { full = value; },
    endSessions: () => sessions.clear(),
    stop: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
