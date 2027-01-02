/**
 * A simulated SABnzbd. Each answer was read from the real versions 4.5.5, 5.0.4 and 5.2.0 on 25 December 2026.
 * The answers about the connection (fullstatus, get_config and the host name check) come from version 5.2.1.
 * tests/sabnzbd-client.test.ts can also run against a real one, with the news server below.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { encodeYenc } from "../../plugins/usenet-native/src/fixtures.js";

/** The news server has these articles. An ID that starts with "slow" never arrives. */
export type Articles = Map<string, { name: string; data: Buffer }>;
interface Slot { id: string; name: string; status: string; article: string; storage: string; bytes: number; failMessage: string }

export async function startSabnzbd(options: { apiKey: string; completeFolder: string; articles: Articles }) {
  const queue: Slot[] = [];
  const history: Slot[] = [];
  const folders = new Set<string>();
  let allPaused = false;
  /** A reverse proxy answers with this status in place of SABnzbd. */
  let proxy: number | undefined;
  /** SABnzbd takes the next NZB file, but its answer does not arrive. */
  let loseAnswer = false;
  /** The host name in the address is not in the host_whitelist of SABnzbd. */
  let refuseHost = false;
  let categoryFolder = "";
  const run = (slot: Slot) => {
    if (slot.article.startsWith("slow")) return;
    setTimeout(() => {
      const at = queue.indexOf(slot);
      if (at < 0) return;
      queue.splice(at, 1);
      slot.status = "Verifying";
      // For a moment the job is in none of the two lists.
      setTimeout(() => history.unshift(slot), 150);
      setTimeout(() => {
        const found = options.articles.get(slot.article);
        if (!found) return Object.assign(slot, { status: "Failed", failMessage: "Download failed - Not on your server(s) - https://sabnzbd.org/not-complete" });
        let folder = slot.name;
        for (let copy = 1; folders.has(folder); copy++) folder = `${slot.name}.${copy}`;
        folders.add(folder);
        mkdirSync(join(options.completeFolder, folder), { recursive: true });
        // One file: the history names the file. Several files: it names the folder. The path comes a moment after the status.
        const storage = join(options.completeFolder, folder, found.name);
        writeFileSync(storage, found.data);
        setTimeout(() => { slot.storage = storage; }, 200);
        return Object.assign(slot, { status: "Completed", bytes: found.data.length + 1_000 });
      }, 210);
    }, 60);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const send = (status: number, body: unknown) => response.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" })
      .end(typeof body === "string" ? body : JSON.stringify(body));
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    if (proxy) return send(proxy, "<html><body>Proxy</body></html>");
    const form = parts.length ? await new Response(Buffer.concat(parts), { headers: { "content-type": request.headers["content-type"]! } }).formData() : new FormData();
    const field = (name: string) => url.searchParams.get(name) ?? (typeof form.get(name) === "string" ? String(form.get(name)) : "");
    if (url.pathname !== "/api") return send(404, "Not Found");
    if (refuseHost) return send(403, "Access denied - Hostname verification failed: https://sabnzbd.org/hostname-check");
    // The version needs no key.
    if (field("mode") === "version") return send(200, { version: "5.2.1" });
    if (field("apikey") !== options.apiKey) return send(403, field("apikey") ? "API Key Incorrect" : "API Key Required");
    const shown = (slots: Slot[]) => slots.filter(slot => slot.name.toLowerCase().includes(field("search").toLowerCase()));
    const value = field("value");
    switch (field("mode")) {
      case "addfile": {
        const file = form.get("name");
        const article = file instanceof File ? /<segment [^>]*>([^<]+)<\/segment>/.exec(await file.text())?.[1] : undefined;
        if (!article) return send(200, { status: false, nzo_ids: [] });
        const slot: Slot = { id: randomUUID(), name: field("nzbname"), status: "Downloading", article, storage: "", bytes: 0, failMessage: "" };
        queue.push(slot);
        run(slot);
        if (loseAnswer) { loseAnswer = false; return send(504, "Gateway Timeout"); }
        return send(200, { status: true, nzo_ids: [slot.id] });
      }
      // SABnzbd gets the NZB file from the address itself. Tantalar used this before, and read "nzo_id" from the answer.
      case "addurl": {
        const article = /<segment [^>]*>([^<]+)<\/segment>/.exec(await (await fetch(field("name"))).text())?.[1];
        const slot: Slot = { id: randomUUID(), name: field("nzbname") || "release", status: "Downloading", article: article ?? "gone", storage: "", bytes: 0, failMessage: "" };
        queue.push(slot);
        run(slot);
        return send(200, { status: true, nzo_ids: [slot.id] });
      }
      case "fullstatus": return send(200, { status: { version: "5.2.1", completedir: options.completeFolder, paused: allPaused } });
      case "get_config": return send(200, { config: { categories: [{ name: "*", order: 0, dir: "" }, { name: "tantalar", order: 1, dir: categoryFolder }] } });
      // Without a list of downloads, these two pause and resume all of them.
      case "pause": allPaused = true; return send(200, { status: true });
      case "resume": allPaused = false; return send(200, { status: true });
      case "queue": {
        const slot = queue.find(row => row.id === value);
        if (["pause", "resume", "delete"].includes(field("name"))) {
          if (!value) return send(200, { status: false, ...(field("name") === "delete" ? { error: "expects one parameter" } : { nzo_ids: false }) });
          if (field("name") === "delete") {
            if (slot) queue.splice(queue.indexOf(slot), 1);
            return send(200, { status: Boolean(slot), nzo_ids: slot ? [value] : [] });
          }
          if (slot) slot.status = field("name") === "pause" ? "Paused" : "Downloading";
          // SABnzbd also says yes for an unknown download.
          return send(200, { status: true, nzo_ids: [value] });
        }
        return send(200, { queue: { paused: allPaused, slots: shown(queue).map(row => ({ nzo_id: row.id, filename: row.name,
          status: allPaused && row.status === "Downloading" ? "Queued" : row.status, percentage: "0", mb: "0.06", mbleft: "0.06", size: "60 KB", cat: "*", labels: [] })) } });
      }
      case "history":
        if (field("name") === "delete") {
          const at = history.findIndex(row => row.id === value);
          if (at >= 0) history.splice(at, 1);
          return send(200, value ? { status: true } : { status: false, error: "expects one parameter" });
        }
        return send(200, { history: { slots: shown(history).slice(0, Number(field("limit")) || 10).map(row => ({ nzo_id: row.id, name: row.name, status: row.status,
          fail_message: row.failMessage, storage: row.storage, bytes: row.bytes, category: "*", archive: false })) } });
      case "retry": {
        const at = history.findIndex(row => row.id === value && row.status === "Failed");
        if (at < 0) return send(200, { status: false, error: "item does not exist" });
        const [old] = history.splice(at, 1);
        // The name stays. The ID is new.
        const slot: Slot = { ...old!, id: randomUUID(), status: "Downloading", failMessage: "" };
        queue.push(slot);
        run(slot);
        return send(200, { status: true, nzo_id: slot.id });
      }
      default:
        return send(200, { status: false, error: "not implemented" });
    }
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    setProxy: (status?: number) => { proxy = status; },
    setRefuseHost: (value: boolean) => { refuseHost = value; },
    setCategoryFolder: (value: string) => { categoryFolder = value; },
    loseNextAnswer: () => { loseAnswer = true; },
    stop: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }),
  };
}

/** A small news server for a real SABnzbd. */
export async function startNews(port: number, articles: Articles) {
  const sockets = new Set<Socket>();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("latin1");
    socket.on("error", () => undefined);
    socket.write("200 ready\r\n");
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const id = /^BODY <(.+)>$/.exec(line)?.[1];
        if (id?.startsWith("slow")) continue;
        const found = id && articles.get(id);
        const text = found ? encodeYenc(found.data, found.name, 1, 1).split(/\r?\n/).map(row => row.startsWith(".") ? `.${row}` : row).join("\r\n") : "";
        socket.write(found ? `222 0 <${id}>\r\n${text}\r\n.\r\n` : id ? "430 no such article\r\n" : line === "QUIT" ? "205 bye\r\n" : "500 unsupported\r\n", "latin1");
      }
    });
  });
  await new Promise<void>(done => server.listen(port, "127.0.0.1", done));
  // A client can keep its connections open.
  return { stop: () => new Promise<void>(done => { server.close(() => done()); for (const socket of sockets) socket.destroy(); }) };
}
