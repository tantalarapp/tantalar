/**
 * A simulated NZBGet. Each answer was read from the real version 26.3.
 * tests/download-client-plugins.test.ts can also run against a real one, with the news server of sabnzbd-server.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Articles } from "./sabnzbd-server.js";

interface Group { NZBID: number; NZBName: string; Status: string; DestDir: string; FinalDir: string; Category: string; article: string; size: number; remaining: number; paused: number; Parameters: Array<{ Name: string; Value: string }> }

export async function startNzbget(options: { username: string; password: string; completeFolder: string; articles: Articles }) {
  const queue: Group[] = [];
  const history: Group[] = [];
  let ids = 0;
  /** A reverse proxy answers with this status in place of NZBGet. */
  let proxy: number | undefined;
  /** NZBGet takes the next NZB file, but its answer does not arrive. */
  let loseAnswer = false;
  /** This user can only add files. */
  let limited = false;
  let categoryFolder = "";
  const run = (group: Group) => {
    if (group.article.startsWith("slow")) return;
    const step = (after: number, change: () => void) => setTimeout(() => { if (queue.includes(group)) change(); }, after);
    step(60, () => Object.assign(group, { Status: "RENAMING", remaining: 0 }));
    step(120, () => { group.Status = "PP_FINISHED"; });
    step(200, () => {
      const found = options.articles.get(group.article);
      if (found) {
        group.DestDir = join(options.completeFolder, group.Category, group.NZBName);
        mkdirSync(group.DestDir, { recursive: true });
        writeFileSync(join(group.DestDir, found.name), found.data);
      }
      group.Status = found ? "SUCCESS/HEALTH" : "FAILURE/HEALTH";
      queue.splice(queue.indexOf(group), 1);
      history.unshift(group);
    });
  };
  const commands: string[] = [];
  const shown = ({ size, remaining, paused, article: _article, ...group }: Group) => ({ ...group, Kind: "NZB", FileSizeLo: size, FileSizeHi: 0, RemainingSizeLo: remaining, RemainingSizeHi: 0, PausedSizeLo: paused, PausedSizeHi: 0 });
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part as Buffer);
    if (proxy) return response.writeHead(proxy).end("<html><body>Proxy</body></html>");
    if (request.headers.authorization !== `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`) return response.writeHead(401, { "www-authenticate": "Basic realm=\"NZBGet\"" }).end();
    if (request.url !== "/jsonrpc") return response.writeHead(404).end();
    const { method, params } = JSON.parse(Buffer.concat(parts).toString()) as { method: string; params: any[] };
    const send = (body: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "1.1", id: 1, ...body as object }));
    const result = (value: unknown) => send({ result: value });
    if (limited && method !== "version" && method !== "append") return send({ error: { name: "JSONRPCError", code: 401, message: "Access denied" } });
    switch (method) {
      case "version": return result("26.3");
      case "config": return result([{ Name: "MainDir", Value: "/config" }, { Name: "DestDir", Value: options.completeFolder }, { Name: "Category1.Name", Value: "Movies" }, { Name: "Category1.DestDir", Value: "" },
        ...(categoryFolder ? [{ Name: "Category2.Name", Value: "Tantalar" }, { Name: "Category2.DestDir", Value: categoryFolder }] : [])]);
      case "append": {
        const [filename, content, category, , , , , , dupeMode, parameters] = params as [string, string, string, number, boolean, boolean, string, number, string, Array<Record<string, string>>];
        const article = /<segment [^>]*>([^<]+)<\/segment>/.exec(Buffer.from(content, "base64").toString())?.[1];
        // NZBGet keeps only the text after the last "/" as the name.
        const NZBName = filename.split("/").at(-1)!.replace(/\.nzb$/, "");
        const group: Group = { NZBID: ++ids, NZBName, Status: "DOWNLOADING", DestDir: `/part/${NZBName}.#${ids}`, FinalDir: "", Category: category, article: article ?? "", size: article ? 41_000 : 0, remaining: article ? 41_000 : 0, paused: 0,
          Parameters: [...parameters.flatMap((row) => Object.entries(row).map(([Name, Value]) => ({ Name, Value }))), { Name: "*Unpack:", Value: "yes" }] };
        // The same file is in the queue or the history already.
        if (dupeMode !== "FORCE" && [...queue, ...history].some((row) => row.article === article)) history.unshift({ ...group, Status: "DELETED/COPY" });
        // NZBGet accepts a damaged file, and finds the fault a moment later.
        else if (!article) setTimeout(() => history.unshift({ ...group, Status: "FAILURE/SCAN" }), 30);
        else { setTimeout(() => { queue.push(group); run(group); }, 15); }
        if (loseAnswer) { loseAnswer = false; await new Promise((done) => setTimeout(done, 40)); return response.writeHead(504).end("Gateway Timeout"); }
        return result(group.NZBID);
      }
      case "listgroups": return result(queue.map(shown));
      case "history": return result(history.map((group) => ({ ...shown(group), Name: group.NZBName })));
      case "editqueue": {
        const [command, , [id]] = params as [string, string, number[]];
        commands.push(command);
        const list = command.startsWith("Group") ? queue : history;
        const group = list.find((row) => row.NZBID === id);
        if (!group) return result(false);
        // The status stays until the last article arrives.
        if (command === "GroupPause") group.paused = group.remaining;
        else if (command === "GroupResume") group.paused = 0;
        else if (command === "GroupPauseExtraPars") return result(true);
        else if (command === "GroupParkDelete") {
          queue.splice(queue.indexOf(group), 1);
          history.unshift({ ...group, Status: "DELETED/MANUAL" });
        } else if (command === "GroupFinalDelete" || command === "HistoryFinalDelete") list.splice(list.indexOf(group), 1);
        else if (command === "HistoryRedownload") {
          if (!group.article) return result(false);
          // The ID and the parameters stay.
          history.splice(history.indexOf(group), 1);
          queue.push(Object.assign(group, { Status: "DOWNLOADING", remaining: group.size }));
          run(group);
        } else return result(false);
        return result(true);
      }
      default: return send({ error: { name: "JSONRPCError", code: 1, message: "Invalid procedure" } });
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    commands,
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    queue, history,
    setProxy: (status?: number) => { proxy = status; },
    setLimited: (value: boolean) => { limited = value; },
    setCategoryFolder: (value: string) => { categoryFolder = value; },
    loseNextAnswer: () => { loseAnswer = true; },
    stop: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
