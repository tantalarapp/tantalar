/**
 * A simulated Transmission RPC. Each answer was read from the real version 4.1.5.
 * tests/download-client-plugins.test.ts can also run against a real one.
 */
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { hasFile, readTorrent } from "./torrent-file.js";

interface Row { hashString: string; name: string; status: number; error: number; errorString: string; percentDone: number; metadataPercentComplete: number; sizeWhenDone: number; leftUntilDone: number; haveValid: number; downloadedEver: number; downloadDir: string; labels: string[] }

export async function startTransmission(options: { username: string; password: string; savePath: string }) {
  const torrents = new Map<string, Row>();
  let session = "session-1";
  let signIns = 0;
  /** A reverse proxy answers with this status in place of Transmission. */
  let proxy: number | undefined;
  let refuseHost = false;
  let refuseAddress = false;
  /** The disk stays full. */
  let full = false;
  let version = { version: "4.1.5 (004527f8d1)", "rpc-version": 19 };
  const check = (row: Row) => {
    const complete = hasFile(row.downloadDir, row.name, row.sizeWhenDone);
    // A file that was there already is valid, but not downloaded.
    Object.assign(row, { percentDone: complete ? 1 : 0, leftUntilDone: complete ? 0 : row.sizeWhenDone, haveValid: complete ? row.sizeWhenDone : 0 });
    return complete;
  };
  const start = (row: Row) => {
    if (row.error === 3 && full) return;
    Object.assign(row, { error: 0, errorString: "", status: row.metadataPercentComplete && row.percentDone === 1 ? 6 : 4 });
  };
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    const answer = (status: number, text: string, headers: Record<string, string> = {}) => response.writeHead(status, headers).end(text);
    if (proxy) return answer(proxy, "<html><body>Proxy</body></html>");
    if (request.url !== "/transmission/rpc") return answer(404, "<h1>404: Not Found</h1>");
    if (refuseAddress) return answer(403, "<h1>403: Forbidden</h1>");
    signIns++;
    if (request.headers.authorization !== `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`) return answer(401, "<h1>401: Unauthorized</h1>");
    if (refuseHost) return answer(421, "<h1>421: Misdirected Request</h1><p>Transmission received your request, but the hostname was unrecognized.</p>");
    if (request.headers["x-transmission-session-id"] !== session) return answer(409, "<h1>409: Conflict</h1>", { "x-transmission-session-id": session });
    const { method, arguments: args } = JSON.parse(Buffer.concat(parts).toString()) as { method: string; arguments: Record<string, any> };
    const send = (result: string, body: unknown = {}) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ arguments: body, result }));
    // An unknown hash is no error.
    const chosen = ((args.ids ?? []) as string[]).flatMap((id) => torrents.get(id) ?? []);
    switch (method) {
      case "session-get": return send("success", { ...version, "download-dir": options.savePath });
      case "torrent-add": {
        const found = readTorrent(args.metainfo ? Buffer.from(args.metainfo, "base64") : String(args.filename));
        if (!found) return send("unrecognized info");
        const old = torrents.get(found.hash);
        if (old) return send("success", { "torrent-duplicate": { hashString: old.hashString, id: 1, name: old.name } });
        const row: Row = { hashString: found.hash, name: found.name, status: 2, error: 0, errorString: "", percentDone: 0, metadataPercentComplete: found.size ? 1 : 0, sizeWhenDone: found.size, leftUntilDone: found.size, haveValid: 0, downloadedEver: 0, downloadDir: options.savePath, labels: args.labels ?? [] };
        torrents.set(found.hash, row);
        setTimeout(() => { if (row.status === 2) { check(row); start(row); } }, 100);
        return send("success", { "torrent-added": { hashString: found.hash, id: 1, name: found.name } });
      }
      case "torrent-get": {
        const rows = args.ids ? chosen : [...torrents.values()];
        return send("success", { torrents: rows.map((row) => ({ ...row, files: row.sizeWhenDone ? [{ name: row.name, length: row.sizeWhenDone, bytesCompleted: row.haveValid }] : [], fileStats: row.sizeWhenDone ? [{ wanted: true, bytesCompleted: row.haveValid, priority: 0 }] : [] })) });
      }
      // The change comes a moment after the answer.
      case "torrent-stop": setTimeout(() => { for (const row of chosen) row.status = 0; }, 30); return send("success");
      case "torrent-start": for (const row of chosen) start(row); return send("success");
      case "torrent-verify":
        for (const row of chosen) if (!check(row) && row.error === 3) row.errorString = "Paused torrent as no data was found! Ensure your drives are connected or use \"Set Location\", then use \"Verify Local Data\" again. To re-download, start the torrent.";
        return send("success");
      case "torrent-remove":
        for (const row of chosen) {
          torrents.delete(row.hashString);
          if (args["delete-local-data"]) rmSync(join(row.downloadDir, row.name), { force: true });
        }
        return send("success");
      default: return send("no method name");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    torrents,
    signIns: () => signIns,
    setProxy: (status?: number) => { proxy = status; },
    setRefuseHost: (value: boolean) => { refuseHost = value; },
    setRefuseAddress: (value: boolean) => { refuseAddress = value; },
    setOld: (value: boolean) => { version = value ? { version: "3.00 (bb6b5a062e)", "rpc-version": 16 } : { version: "4.1.5 (004527f8d1)", "rpc-version": 19 }; },
    setFull: (value: boolean) => { full = value; },
    endSessions: () => { session = `session-${signIns + 2}`; },
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
