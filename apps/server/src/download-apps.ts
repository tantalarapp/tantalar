/**
 * The download apps, for example SABnzbd and qBittorrent: their connection, and
 * the choice of the client for new downloads. An administrator changes both in
 * Acquisition.
 *
 * The address and the folder are in the database. The key or password is in
 * the secret store, and no answer, event or audit entry holds it. The adapter
 * plugins stay the only code that controls the apps.
 */
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, parse, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { ReleaseKind } from "@tantalar/contracts";
import type { Db, PluginDocumentStore } from "@tantalar/db";
import { testConnection as testDeluge } from "dev.tantalar.plugin.deluge/connection";
import { testConnection as testNzbget } from "dev.tantalar.plugin.nzbget/connection";
import { testConnection as testQbittorrent } from "dev.tantalar.plugin.qbittorrent/connection";
import { testConnection as testSabnzbd } from "dev.tantalar.plugin.sabnzbd/connection";
import { testConnection as testTransmission } from "dev.tantalar.plugin.transmission/connection";
import type { ServiceContainer } from "./container.js";
import { BUILT_IN_CLIENT, DOWNLOAD_APPS, DOWNLOAD_ROUTE_CAP, downloadAppMessage, unsavedClient, type DownloadAppId } from "./download-route.js";
import type { PluginSet, PluginSetEntry } from "./lifecycle.js";
import type { PluginInstallationManager } from "./plugin-installation.js";
import { validSecretValue, type SecretStore } from "./secret-store.js";
import type { Supervisor } from "./supervisor.js";

type Config = Record<string, unknown>;
type Test = (cfg: Config) => Promise<{ version: string; folder: string }>;

/** How each app lets Tantalar in. With "user", an app can also trust the address of Tantalar, and then both fields stay empty. */
const SIGN_IN = {
  sabnzbd: { signIn: "key", test: testSabnzbd },
  nzbget: { signIn: "user", test: testNzbget },
  qbittorrent: { signIn: "user", test: testQbittorrent },
  transmission: { signIn: "user", test: testTransmission },
  deluge: { signIn: "password", test: testDeluge },
} as const satisfies Record<DownloadAppId, { signIn: "key" | "user" | "password"; test: Test }>;
const secretRef = (app: DownloadAppId): "apiKey" | "password" => SIGN_IN[app].signIn === "key" ? "apiKey" : "password";
const APP_IDS = Object.keys(DOWNLOAD_APPS) as DownloadAppId[];
const DOWNLOAD_CLIENT_CAP = "dev.tantalar.capability.download-client";
const OWNER = "dev.tantalar.core.download-apps";
const DOC = "settings";
const STATUS_TIMEOUT_MS = 10_000;

interface SavedApp { readonly baseUrl: string; readonly username?: string; readonly folder: string }
interface Saved { apps: Partial<Record<DownloadAppId, SavedApp>>; clients: Partial<Record<ReleaseKind, string>> }

class AppError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

/** A web address without credentials. A path is permitted, because an app can run under one behind a proxy. */
function readAddress(value: unknown, name: string): string {
  let url: URL;
  try { url = new URL(text(value)); }
  catch { throw new AppError(`Enter the address of ${name}, for example http://192.168.1.20:8080.`); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AppError(`The address of ${name} must start with http:// or https://.`);
  if (url.username || url.password) throw new AppError("Enter the user name and password in their own fields, not in the address.");
  if (url.search || url.hash) throw new AppError(`The address of ${name} cannot have a part after "?" or "#".`);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** The address in a configuration file can hold credentials. They do not go to the browser. */
function shownAddress(value: unknown): string {
  try {
    const url = new URL(text(value));
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch { return ""; }
}

/** An app reports the path that it sees. Tantalar must find the same files there. */
async function checkFolder(folder: string, name: string): Promise<string> {
  const shared = `${name} and Tantalar must see the finished downloads at the same path.`;
  if (!folder) throw new AppError(`${name} did not report a folder for finished downloads. Enter the folder.`);
  if (!isAbsolute(folder)) throw new AppError(`The folder ${folder} is not a full path on this server. ${shared}`);
  const path = resolve(folder);
  try {
    if (!(await stat(path)).isDirectory()) throw new Error("not a folder");
    await access(path, constants.R_OK | constants.X_OK);
  } catch {
    throw new AppError(`Tantalar cannot read the folder ${path}. ${shared} In Docker, give both containers the same folder at the same path.`);
  }
  const real = await realpath(path);
  if (real === parse(real).root) throw new AppError("Choose the folder of the finished downloads, not the whole disk.");
  return path;
}

interface Options {
  readonly db: Kysely<Db>;
  readonly documents: PluginDocumentStore;
  readonly secrets: SecretStore;
  readonly container: ServiceContainer;
  readonly supervisor: Supervisor;
  /** The plugin set of the server. This service owns the entries of the apps in it. */
  readonly desired: PluginSet;
  readonly log: (message: string) => void;
}

export class DownloadApps {
  readonly #opts: Options;
  #saved: Saved = { apps: {}, clients: {} };
  /** Entries from tantalar.yaml, before the saved settings replace them. */
  readonly #file = new Map<DownloadAppId, PluginSetEntry>();
  #installations: PluginInstallationManager | null = null;
  #last: Promise<unknown> = Promise.resolve();

  constructor(opts: Options) { this.#opts = opts; }

  /** Read the saved settings into the plugin set. This runs before the plugins start. */
  async load(): Promise<void> {
    const doc = (await this.#opts.documents.get(OWNER, DOC))?.doc as Partial<Saved> | null | undefined;
    this.#saved = { apps: { ...doc?.apps }, clients: { ...doc?.clients } };
    for (const app of APP_IDS) {
      const id = this.#pluginId(app);
      const file = this.#opts.desired[id];
      if (file && file.enabled !== false && file.manifestPath) this.#file.set(app, file);
      const saved = this.#saved.apps[app];
      if (!saved) continue;
      if (this.#file.has(app)) this.#opts.log(`the ${DOWNLOAD_APPS[app].name} settings saved in Control replace the ones in tantalar.yaml`);
      const secret = await this.#opts.secrets.get(id, secretRef(app));
      this.#opts.desired[id] = this.#entry(app, { ...saved, ...(secret === null ? {} : { [secretRef(app)]: secret }) });
    }
    this.#opts.container.register({
      pluginId: "core",
      capability: DOWNLOAD_ROUTE_CAP,
      invoke: async (operation, payload) => {
        if (operation !== "chosen") throw new Error(`unknown download route operation ${operation}`);
        return { pluginId: this.#saved.clients[payload.kind as ReleaseKind] ?? null };
      },
    });
  }

  attach(installations: PluginInstallationManager): void { this.#installations = installations; }

  /** The finished downloads folder of an app. Undefined for another client, and for an app without this setting. */
  folderOf(pluginId: string): string | undefined {
    if (!APP_IDS.some((app) => this.#pluginId(app) === pluginId)) return undefined;
    return text(this.#opts.desired[pluginId]?.config?.folder) || undefined;
  }

  async view() {
    return { apps: await Promise.all(APP_IDS.map(async (app) => {
      const { name, kind } = DOWNLOAD_APPS[app];
      const id = this.#pluginId(app);
      const entry = this.#current(app);
      const config = entry?.config ?? {};
      const running = this.#mounted(id);
      return {
        app, name, kind: kind === "nzb" ? "usenet" as const : "torrent" as const,
        signIn: SIGN_IN[app].signIn,
        connected: Boolean(entry),
        /** "file": tantalar.yaml sets this connection. */
        source: this.#saved.apps[app] ? "control" as const : entry ? "file" as const : null,
        baseUrl: shownAddress(config.baseUrl),
        username: text(config.username),
        hasSecret: Boolean(config[secretRef(app)]),
        folder: text(config.folder),
        running,
        builtInRunning: this.#mounted(BUILT_IN_CLIENT[kind]),
        /** The client of new downloads. */
        inUse: (this.#saved.clients[kind] ?? unsavedClient(this.#opts.container, kind)) === id,
        downloads: await this.#downloads(id),
      };
    })) };
  }

  /** Test settings that are not saved. Nothing changes. */
  async test(app: DownloadAppId, draft: unknown): Promise<{ version: string; folder: string }> {
    return (await this.#check(app, draft)).found;
  }

  /** Ask the running plugin, so that a refused sign-in is not sent again. */
  async status(app: DownloadAppId): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
    const { name } = DOWNLOAD_APPS[app];
    const id = this.#pluginId(app);
    if (!this.#mounted(id)) return { ok: false, error: `The ${name} plugin is not running.` };
    let timer: NodeJS.Timeout | undefined;
    try {
      const { version } = await Promise.race([
        this.#opts.container.resolveProvider(DOWNLOAD_CLIENT_CAP, id).invoke("connection-status", {}) as Promise<{ version: string }>,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), STATUS_TIMEOUT_MS); }),
      ]);
      return { ok: true, version };
    } catch (error) {
      return { ok: false, error: downloadAppMessage(error) ?? `${name} did not answer.` };
    } finally { clearTimeout(timer); }
  }

  /** Save a connection that passed its test. `use` also makes the app the client of new downloads. */
  connect(app: DownloadAppId, draft: unknown, use: boolean): Promise<{ version: string; folder: string }> {
    return this.#exclusive(async () => {
      const { kind } = DOWNLOAD_APPS[app];
      const secret = secretRef(app);
      const { config, found } = await this.#check(app, draft);
      const id = this.#pluginId(app);
      const before = this.#opts.desired[id];
      const previous = structuredClone(this.#saved);
      const previousSecret = await this.#opts.secrets.get(id, secret);
      const wasMounted = Boolean(this.#opts.supervisor.get(id));
      await this.#run(id, this.#entry(app, config));
      try {
        const value = text(config[secret]);
        if (value) await this.#opts.secrets.set(id, secret, value);
        else await this.#opts.secrets.delete(id, secret);
        const username = text(config.username);
        await this.#save({
          apps: { ...this.#saved.apps, [app]: { baseUrl: String(config.baseUrl), ...(username ? { username } : {}), folder: String(config.folder) } },
          clients: use ? { ...this.#saved.clients, [kind]: id } : this.#saved.clients,
        });
      } catch (error) {
        // The running plugin, the secret and the settings go back together.
        await (previousSecret === null ? this.#opts.secrets.delete(id, secret) : this.#opts.secrets.set(id, secret, previousSecret)).catch(() => undefined);
        await this.#save(previous).catch(() => { this.#saved = previous; });
        if (wasMounted && before) await this.#run(id, before).catch(() => undefined);
        else await this.#stop(id, before).catch(() => undefined);
        throw error;
      }
      return found;
    });
  }

  /** Choose the client of new downloads. Downloads that started stay where they are. */
  choose(app: DownloadAppId, client: unknown): Promise<void> {
    return this.#exclusive(async () => {
      if (client !== "app" && client !== "built-in") throw new AppError("Choose the built-in downloader or the app.");
      const { name, kind } = DOWNLOAD_APPS[app];
      if (client === "app" && !this.#current(app)) throw new AppError(`Connect ${name} first.`, 409);
      // A client that does not run now can be chosen. Until it runs, a grab fails with the reason.
      const id = client === "app" ? this.#pluginId(app) : BUILT_IN_CLIENT[kind];
      await this.#save({ ...this.#saved, clients: { ...this.#saved.clients, [kind]: id } });
    });
  }

  disconnect(app: DownloadAppId): Promise<void> {
    return this.#exclusive(async () => {
      const { name, kind } = DOWNLOAD_APPS[app];
      const id = this.#pluginId(app);
      if (this.#file.has(app)) throw new AppError(`tantalar.yaml also sets up ${name}. Remove it from that file and restart Tantalar. Then disconnect it here.`, 409);
      if (!this.#saved.apps[app]) throw new AppError(`${name} is not connected.`, 409);
      const count = await this.#downloads(id);
      if (count) throw new AppError(`${name} still has ${count === 1 ? "1 download" : `${count} downloads`} in the queue. Wait for ${count === 1 ? "it" : "them"}, or remove ${count === 1 ? "it" : "them"}. Then disconnect ${name}.`, 409);
      const { [app]: _app, ...apps } = this.#saved.apps;
      // The built-in downloader takes over, and never another app that is also connected.
      const clients = this.#saved.clients[kind] === id ? { ...this.#saved.clients, [kind]: BUILT_IN_CLIENT[kind] } : this.#saved.clients;
      // Save first. If the plugin does not stop, the next start does not start it.
      await this.#save({ apps, clients });
      await this.#opts.secrets.delete(id, secretRef(app));
      await this.#stop(id, undefined);
      // An old "switched off" mark must not stop a later connection.
      await this.#opts.db.deleteFrom("plugin_state").where("pluginId", "=", id).execute();
    });
  }

  #pluginId(app: DownloadAppId): string { return DOWNLOAD_APPS[app].pluginId; }
  #mounted(id: string): boolean { return this.#opts.container.providers(DOWNLOAD_CLIENT_CAP).some((provider) => provider.pluginId === id); }
  /** The entry that is in use, from Control or from tantalar.yaml. */
  #current(app: DownloadAppId): PluginSetEntry | undefined {
    return this.#saved.apps[app] || this.#file.has(app) ? this.#opts.desired[this.#pluginId(app)] : undefined;
  }
  #entry(app: DownloadAppId, config: Config): PluginSetEntry {
    return { enabled: true, manifestPath: this.#file.get(app)?.manifestPath ?? `plugins/${app}/manifest.json`, config };
  }

  async #downloads(pluginId: string): Promise<number> {
    const row = await this.#opts.db.selectFrom("download_jobs").select((eb) => eb.fn.countAll<number>().as("count"))
      .where("providerPluginId", "=", pluginId).where("removed", "=", 0).where("state", "!=", "cancelled").executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  async #save(next: Saved): Promise<void> {
    await this.#opts.documents.put(OWNER, DOC, next);
    this.#saved = next;
  }

  async #check(app: DownloadAppId, draft: unknown): Promise<{ config: Config; found: { version: string; folder: string } }> {
    const { name } = DOWNLOAD_APPS[app];
    const { signIn, test } = SIGN_IN[app];
    const secret = secretRef(app);
    const secretName = signIn === "key" ? "API key" : "password";
    const input = (draft && typeof draft === "object" && !Array.isArray(draft) ? draft : {}) as Config;
    const baseUrl = readAddress(input.baseUrl, name);
    const username = signIn === "user" ? text(input.username) : "";
    if (username.length > 256 || /[\0\r\n]/.test(username)) throw new AppError("The user name is not valid.");
    const current = this.#current(app)?.config ?? {};
    let value = typeof input.secret === "string" ? input.secret : "";
    if (value && !validSecretValue(this.#pluginId(app), value)) throw new AppError(`The ${secretName} is not valid.`);
    // The app can let Tantalar in without a sign-in.
    if (signIn === "user" && !username) value = "";
    else if (!value) {
      value = typeof current[secret] === "string" ? current[secret] : "";
      if (!value) throw new AppError(`Enter the ${secretName} of ${name}.`);
      // The saved secret goes only to the address and the user that it belongs to.
      if (shownAddress(current.baseUrl) !== baseUrl || text(current.username) !== username) {
        throw new AppError(`Enter the ${secretName} again, because the ${shownAddress(current.baseUrl) !== baseUrl ? "address" : "user name"} changed.`);
      }
    }
    const config: Config = { baseUrl, ...(username ? { username } : {}), ...(value ? { [secret]: value } : {}) };
    let found: { version: string; folder: string };
    try { found = await test(config); }
    catch (error) { throw new AppError(downloadAppMessage(error) ?? `${name} did not answer as expected.`, 502); }
    const folder = await checkFolder(text(input.folder) || found.folder, name);
    return { config: { ...config, folder }, found: { version: found.version, folder } };
  }

  /** Start the plugin with this entry, or give the running one its new settings. A failure keeps the old one. */
  async #run(id: string, entry: PluginSetEntry): Promise<void> {
    const { desired, supervisor } = this.#opts;
    try {
      if (!supervisor.get(id)) {
        // Use the installer guard and clear any disabled state from an older connection.
        await this.#installations!.enableModule(id, entry);
      } else {
        await supervisor.reconfigure(id, entry.config ?? {});
        desired[id] = entry;
      }
    } catch {
      throw new AppError("The plugin of this app did not start, so nothing was saved. Check it in Plugins.", 503);
    }
  }

  async #stop(id: string, before: PluginSetEntry | undefined): Promise<void> {
    if (before) this.#opts.desired[id] = before; else delete this.#opts.desired[id];
    if (this.#opts.supervisor.get(id)) await this.#opts.supervisor.unmount(id);
  }

  #exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#last.then(run, run);
    this.#last = next.catch(() => undefined);
    return next;
  }
}

type Admin = { userId: string; username: string };

export function registerDownloadAppRoutes(app: FastifyInstance, deps: {
  readonly apps: DownloadApps;
  requireAdmin(request: any, reply: any): Promise<Admin | null>;
  audit(actor: Admin, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>): Promise<void>;
}): void {
  const { apps } = deps;
  const handle = (run: (admin: Admin, id: DownloadAppId, body: Config) => Promise<unknown>) => async (request: any, reply: any) => {
    const admin = await deps.requireAdmin(request, reply);
    if (!admin) return;
    reply.header("cache-control", "no-store");
    const id = String(request.params?.app ?? "");
    if (!Object.hasOwn(DOWNLOAD_APPS, id)) return reply.code(404).send({ error: "unknown download app" });
    try {
      return await run(admin, id as DownloadAppId, (request.body ?? {}) as Config);
    } catch (error) {
      if (error instanceof AppError) return reply.code(error.statusCode).send({ error: error.message });
      request.log?.error?.({ err: error }, "download app change failed");
      return reply.code(500).send({ error: "Tantalar could not finish this change. Reload the page and check the settings." });
    }
  };
  app.get("/api/v1/downloads/apps", async (request: any, reply: any) => {
    if (!(await deps.requireAdmin(request, reply))) return;
    reply.header("cache-control", "no-store");
    return apps.view();
  });
  app.get("/api/v1/downloads/apps/:app/status", handle((_admin, id) => apps.status(id)));
  app.post("/api/v1/downloads/apps/:app/test", handle(async (_admin, id, body) => ({ ok: true, ...await apps.test(id, body) })));
  app.put("/api/v1/downloads/apps/:app", handle(async (admin, id, body) => {
    const found = await apps.connect(id, body, body.use === true);
    await deps.audit(admin, "acquisition.download-app.connected", "plugin", `dev.tantalar.plugin.${id}`, { use: body.use === true });
    return { ok: true, ...found, ...await apps.view() };
  }));
  app.put("/api/v1/downloads/apps/:app/client", handle(async (admin, id, body) => {
    await apps.choose(id, body.client);
    await deps.audit(admin, "acquisition.download-app.chosen", "plugin", `dev.tantalar.plugin.${id}`, { client: String(body.client) });
    return apps.view();
  }));
  app.delete("/api/v1/downloads/apps/:app", handle(async (admin, id) => {
    await apps.disconnect(id);
    await deps.audit(admin, "acquisition.download-app.disconnected", "plugin", `dev.tantalar.plugin.${id}`);
    return apps.view();
  }));
}
