/**
 * A simulated Deluge web page with its daemon. Each answer was read from the real version 2.2.0.
 * tests/download-client-plugins.test.ts can also run against a real one.
 */
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { hasFile, readTorrent } from "./torrent-file.js";

interface Row { file: string; name: string; state: string; message: string; progress: number; total_wanted: number; total_done: number; all_time_download: number; total_payload_download: number; is_finished: boolean; save_path: string }

export async function startDeluge(options: { password: string; savePath: string }) {
  const torrents = new Map<string, Row>();
  const sessions = new Set<string>();
  let signIns = 0;
  /** A reverse proxy answers with this status in place of Deluge. */
  let proxy: number | undefined;
  /** The web page starts without a connection to the daemon. */
  let connected = false;
  let daemon = true;
  /** The disk stays full. */
  let full = false;
  let version = "2.2.0";
  let moveTo = "";
  const check = (row: Row) => {
    const complete = hasFile(row.save_path, row.file, row.total_wanted);
    // A file that was there already is complete, but not downloaded.
    Object.assign(row, { progress: complete ? 100 : 0, total_done: complete ? row.total_wanted : 0, is_finished: complete });
  };
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    if (proxy) return response.writeHead(proxy).end("<html><body>Proxy</body></html>");
    if (request.url !== "/json") return response.writeHead(404).end();
    const send = (result: unknown, error: { message: string; code: number } | null = null, headers: Record<string, string> = {}) =>
      response.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify({ result, error, id: 1 }));
    const refuse = (kind: string) => send(null, { message: `Failure: [Failure instance: Traceback (failure with no frames): <class 'deluge.error.${kind}'>]`, code: 4 });
    const { method, params } = JSON.parse(Buffer.concat(parts).toString()) as { method: string; params: any[] };
    if (method === "auth.login") {
      signIns++;
      if (params[0] !== options.password) return send(false);
      sessions.add(`sid${signIns}`);
      return send(true, null, { "set-cookie": `_session_id=sid${signIns}; Expires=Fri, 01 Jan 2038 00:00:00 GMT; Path=/` });
    }
    if (!sessions.has(/_session_id=(\w+)/.exec(request.headers.cookie ?? "")?.[1] ?? "")) return send(null, { message: "Not authenticated", code: 1 });
    if (method === "web.connected") return send(connected);
    if (method === "web.get_hosts") return send([["0123456789abcdef", "127.0.0.1", 58846, "localclient"]]);
    if (method === "web.connect") { connected = daemon && params[0] === "0123456789abcdef"; return send(connected ? ["core.add_torrent_file"] : null); }
    // Without the daemon, no answer comes.
    if (!connected) return;
    const row = torrents.get(String(params[0]));
    switch (method) {
      case "daemon.get_version": return version.startsWith("1") ? send(null, { message: "Unknown method", code: 2 }) : send(version);
      case "core.get_config_values": return send({ download_location: options.savePath, move_completed: Boolean(moveTo), move_completed_path: moveTo || options.savePath });
      case "core.add_torrent_file":
      case "core.add_torrent_magnet": {
        const magnet = method === "core.add_torrent_magnet";
        const found = readTorrent(magnet ? String(params[0]) : Buffer.from(String(params[1]), "base64"));
        if (!found || torrents.has(found.hash)) return refuse("AddTorrentError");
        const added: Row = { file: found.name, name: params[magnet ? 1 : 2]?.name ?? found.name, state: "Checking", message: "OK", progress: 0, total_wanted: found.size, total_done: 0, all_time_download: 0, total_payload_download: 0, is_finished: false, save_path: options.savePath };
        torrents.set(found.hash, added);
        setTimeout(() => { if (added.state === "Checking") { check(added); added.state = added.is_finished ? "Seeding" : "Downloading"; } }, 100);
        return send(found.hash);
      }
      case "core.get_torrents_status": return send(Object.fromEntries([...torrents].map(([hash, { file: _file, ...shown }]) => [hash, shown])));
      case "core.get_torrent_status":
        return send(row ? { files: row.total_wanted ? [{ index: 0, path: row.file, size: row.total_wanted, offset: 0 }] : [], file_priorities: row.total_wanted ? [4] : [], file_progress: row.total_wanted ? [row.progress / 100] : [] } : {});
      case "core.pause_torrent": if (!row) return refuse("WrappedException"); row.state = "Paused"; return send(null);
      case "core.resume_torrent":
        if (!row) return refuse("WrappedException");
        // An error stays for a moment.
        if (row.state !== "Error") row.state = row.is_finished ? "Seeding" : "Downloading";
        else if (!full) setTimeout(() => Object.assign(row, { state: row.is_finished ? "Seeding" : "Downloading", message: "OK" }), 150);
        return send(null);
      case "core.force_recheck": for (const hash of params[0] as string[]) { const found = torrents.get(hash); if (found) check(found); } return send(null);
      case "core.remove_torrent":
        if (!row) return refuse("InvalidTorrentError");
        torrents.delete(String(params[0]));
        if (params[1]) rmSync(join(row.save_path, row.file), { force: true });
        return send(true);
      default: return send(null, { message: "Unknown method", code: 2 });
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    torrents,
    signIns: () => signIns,
    setProxy: (status?: number) => { proxy = status; },
    setDaemon: (value: boolean) => { daemon = value; connected = false; },
    setOld: (value: boolean) => { version = value ? "1.3.15" : "2.2.0"; },
    setMoveTo: (value: string) => { moveTo = value; },
    setFull: (value: boolean) => { full = value; },
    endSessions: () => sessions.clear(),
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
