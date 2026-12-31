/**
 * App updates: the daily check, what the last check found, and the start of an
 * update. update-feed.ts proves that a release comes from Tantalar. The
 * installer (update-installer.ts) replaces this copy. Nothing here installs
 * without a request of an administrator.
 */
import { Type } from "@sinclair/typebox";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { InstallKind, UpdateHistory, UpdateStatus } from "@tantalar/contracts";
import { jsonText, PluginDocumentStore, type Db } from "@tantalar/db";
import { API_KEY_PREFIX } from "./auth.js";
import type { ServiceContainer } from "./container.js";
import type { Scheduler } from "./scheduler.js";
import { compareVersions, fetchRelease, releasePage, UpdateError, type Release } from "./update-feed.js";
import { installKind, type UpdateInstaller } from "./update-installer.js";
import { TANTALAR_RELEASE } from "./version.js";

const OWNER = "core.updates";
/** One document for each install or failed update. A key names its event, so a failure is one entry. */
const HISTORY = "core.updates.history";
const JOB = "core::update-check";
const NIGHTLY = "This is a nightly build. Pull the nightly image again to update it.";
/** Why "Update now" does not work in a copy without an installer. */
const NO_INSTALLER: Readonly<Record<InstallKind, string>> = {
  docker: "This Docker installation cannot update itself without the host update service.",
  unraid: "Unraid manages updates for this container from the Unraid Docker tab.",
  kubernetes: "Kubernetes manages updates for this container. Update the image tag in your deployment or Helm values.",
  source: "This copy runs from the source code, so Tantalar cannot update itself here.",
  mac: "This copy of Tantalar cannot update itself.",
  windows: "This copy of Tantalar cannot update itself.",
  linux: "This copy of Tantalar cannot update itself.",
};
/** First automatic check runs shortly after startup on a new server instead of waiting 24 hours. */
const INITIAL_CHECK_DELAY_MS = 60_000;

/** The last release that a check read, and how the newest check ended. A failed check keeps the release. */
interface Saved { readonly release: Release | null; readonly lastCheckedAt: string | null; readonly error: string | null }

interface Install { readonly at: string; readonly version: string; readonly label?: string; readonly from: string | null; readonly error: string | null }

/** The day in "0.1.0-alpha.20261229.1385". */
function versionDay(version: string): string | null {
  const [, year, month, day] = /[-.](20\d\d)([01]\d)([0-3]\d)(?:\.|$)/.exec(version) ?? [];
  return year ? `${year}-${month}-${day}` : null;
}

export interface UpdatesOptions {
  /** Null when no part of Tantalar can replace this copy. */
  readonly installer: UpdateInstaller | null;
  /** What a restart interrupts now. */
  readonly active: () => Promise<UpdateStatus["active"]>;
  readonly current?: UpdateStatus["current"];
  readonly keys?: Readonly<Record<string, string>>;
  readonly env?: NodeJS.ProcessEnv;
}

export class Updates {
  readonly #store: PluginDocumentStore;
  readonly #current: UpdateStatus["current"];
  #reading: Promise<Release> | null = null;

  constructor(private readonly db: Kysely<Db>, private readonly scheduler: Scheduler, private readonly options: UpdatesOptions) {
    this.#store = new PluginDocumentStore(db);
    this.#current = options.current ?? TANTALAR_RELEASE;
  }

  /** Another image serves the nightly builds, so the release file says nothing about them. */
  get #nightly(): boolean { return this.#current.channel === "nightly"; }

  async register(): Promise<void> {
    await this.#recordFailure();
    await this.#recordStart();
    await this.scheduler.declareJob("core", "update-check", "every 24h", async () => {
      if (this.#nightly) return { state: "skipped", outcome: "Nightly builds do not check for updates." };
      // A home without internet is normal, so a failed check is not a failed job.
      const error = await this.check();
      if (error) return { state: "skipped", outcome: error };
      const release = this.#newer((await this.#saved()).release);
      return { outcome: release ? `Tantalar ${release.label} is available.` : "No newer version." };
    }, {
      name: "Update check",
      scope: "Tantalar releases",
      ...(this.#nightly ? {} : { initialDelayMs: INITIAL_CHECK_DELAY_MS }),
    });
  }

  async status(): Promise<UpdateStatus> {
    const { installer } = this.options;
    const [saved, job, active] = await Promise.all([
      this.#saved(),
      this.db.selectFrom("scheduler_jobs").select("enabled").where("jobKey", "=", JOB).executeTakeFirst(),
      this.options.active(),
    ]);
    const install = installKind(this.options.env);
    const release = this.#nightly ? null : this.#newer(saved.release);
    const last = installer?.lastResult() ?? null;
    // The installer can forget it, for example when the update service of Docker starts again.
    await this.#recordFailure();
    return {
      current: { version: this.#current.version, label: this.#current.label, channel: this.#current.channel },
      install,
      check: this.#nightly ? { enabled: false, lastCheckedAt: null, error: null }
        : { enabled: Boolean(job?.enabled), lastCheckedAt: saved.lastCheckedAt, error: saved.error },
      available: release && {
        version: release.version, label: release.label, publishedAt: release.publishedAt,
        notes: release.notes.filter(notes => compareVersions(notes.version, this.#current.version) > 0)
          .sort((a, b) => compareVersions(b.version, a.version)),
        notesUrl: releasePage(release.version),
        installBlocked: installer ? await installer.blocked(release) : NO_INSTALLER[install],
        ...(install === "docker" && installer ? { dockerManaged: true } : {}),
      },
      active,
      progress: installer?.progress() ?? null,
      // A failed update is history when this version, or a later one, arrived in another way.
      lastResult: last && !last.installed && compareVersions(this.#current.version, last.version) >= 0 ? null : last,
    };
  }

  /** The changelog of this version and the ones before it, and what was installed here. */
  async history(): Promise<UpdateHistory> {
    await this.#recordFailure();
    const [{ release }, installs] = await Promise.all([this.#saved(), this.#installs()]);
    const notes = release?.notes ?? [];
    const labels = new Map([...notes, ...installs, this.#current].flatMap(({ version, label }) => label ? [[version, label] as const] : []));
    const named = (version: string) => ({ version, label: labels.get(version) ?? version });
    return {
      releases: this.#nightly ? [] : notes.filter(entry => compareVersions(entry.version, this.#current.version) <= 0)
        .sort((a, b) => compareVersions(b.version, a.version))
        .map(entry => ({ ...entry, day: versionDay(entry.version), url: releasePage(entry.version) })),
      installs: installs.reverse().map(({ at, version, from, error }) => ({ at, ...named(version), from: from === null ? null : named(from), error })),
    };
  }

  /** Read the release file now. The answer is the reason when that fails. */
  async check(): Promise<string | null> {
    this.#refuseNightly();
    try { await this.#read(); return null; }
    catch (error) { if (error instanceof UpdateError) return error.message; throw error; }
  }

  async setCheckEnabled(enabled: boolean): Promise<void> {
    this.#refuseNightly();
    await this.scheduler.updateJob(JOB, { enabled });
    // Without the check, an old problem with it is no news.
    if (!enabled) await this.#store.put(OWNER, "check", { ...await this.#saved(), error: null } satisfies Saved);
  }

  /** Start the update to `version`. It throws an UpdateError when that is not possible. */
  async install(version: string): Promise<void> {
    this.#refuseNightly();
    const { installer } = this.options;
    const blocked = installer ? await installer.blocked() : NO_INSTALLER[installKind(this.options.env)];
    if (!installer || blocked) throw new UpdateError(blocked!);
    const release = await this.#read();
    // The person gets exactly the version whose notes the page showed.
    if (release.version !== version) throw new UpdateError(`The newest version is now ${release.label}. Read its notes, then start the update again.`);
    if (!this.#newer(release)) throw new UpdateError(`Tantalar ${release.label} is not newer than the installed version.`);
    // The installer forgets the last result when a new update starts.
    await this.#recordFailure();
    await installer.start(release);
  }

  #refuseNightly(): void { if (this.#nightly) throw new UpdateError(NIGHTLY); }

  #newer(release: Release | null): Release | null {
    return release && compareVersions(release.version, this.#current.version) > 0 ? release : null;
  }

  /** Oldest first. */
  async #installs(): Promise<Install[]> {
    const rows = await this.db.selectFrom("plugin_documents").select(jsonText("doc")).where("pluginId", "=", HISTORY).execute();
    return rows.map(row => JSON.parse(row.doc) as Install).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  async #add(key: string, install: Install): Promise<void> { await this.#store.put(HISTORY, key, install); }

  /** Each way to install ends with a start of the new version, so the start is what this records. */
  async #recordStart(): Promise<void> {
    let last = (await this.#installs()).filter(install => !install.error).at(-1);
    if (!last) last = await this.#recordOlder();
    if (last?.version === this.#current.version) return;
    const nowMs = Date.now();
    const prevMs = last ? Date.parse(last.at) : Number.NaN;
    // Keep install timestamps strictly increasing so fast restarts never collide on key or sort order.
    const at = new Date(Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs).toISOString();
    await this.#add(`installed:${at}`, { at, version: this.#current.version, label: this.#current.label, from: last?.version ?? null, error: null });
  }

  /**
   * Versions from before this history. The audit log names each started update and the version that
   * started it, so an update was installed when the next one started from it.
   */
  async #recordOlder(): Promise<Install | undefined> {
    const rows = await this.db.selectFrom("audit_log").select(["targetId", "occurredAt", jsonText("detail")])
      .where("action", "=", "system.update.started").orderBy("occurredAt").execute();
    const started = rows.map(row => ({ at: row.occurredAt, version: row.targetId, from: (JSON.parse(row.detail) as { from?: string }).from ?? null }));
    let last: Install | undefined;
    for (const [index, { at, version, from }] of started.entries()) {
      if ((started[index + 1]?.from ?? this.#current.version) !== version) continue;
      last = { at, version, from, error: null };
      await this.#add(`installed:${at}`, last);
    }
    return last;
  }

  async #recordFailure(): Promise<void> {
    const last = this.options.installer?.lastResult();
    if (!last || last.installed || !Number.isFinite(Date.parse(last.at))) return;
    const key = `failed:${last.at}`;
    // The installer still names it after a later version arrived in another way. The first record is right.
    if (await this.#store.get(HISTORY, key)) return;
    const from = compareVersions(this.#current.version, last.version) < 0 ? this.#current.version : null;
    await this.#add(key, { at: last.at, version: last.version, from, error: last.error ?? "The update did not install." });
  }

  async #saved(): Promise<Saved> {
    return (await this.#store.get(OWNER, "check"))?.doc as Saved | undefined ?? { release: null, lastCheckedAt: null, error: null };
  }

  /** One request serves everyone who asks at the same time. */
  #read(): Promise<Release> {
    return this.#reading ??= (async () => {
      try {
        const release = await fetchRelease({ ...(this.options.keys ? { keys: this.options.keys } : {}), ...(this.options.env ? { env: this.options.env } : {}) });
        await this.#store.put(OWNER, "check", { release, lastCheckedAt: new Date().toISOString(), error: null } satisfies Saved);
        return release;
      } catch (error) {
        if (error instanceof UpdateError) await this.#store.put(OWNER, "check", { ...await this.#saved(), error: error.message } satisfies Saved);
        throw error;
      } finally { this.#reading = null; }
    })();
  }
}

/** Running streams and downloads, counted as in the diagnostics. */
export async function activeWork(db: Kysely<Db>, container: ServiceContainer): Promise<UpdateStatus["active"]> {
  const [streams, downloads] = await Promise.all([
    // Without the serving plugin nothing plays.
    (async () => {
      const { sessions } = await container.resolve("dev.tantalar.capability.serving").invoke("playback-sessions", {}) as { sessions: Array<{ state: string }> };
      return sessions.filter(session => session.state !== "ended").length;
    })().catch(() => 0),
    db.selectFrom("download_jobs").select(eb => eb.fn.countAll<number>().as("n"))
      .where("removed", "=", 0).where("state", "=", "downloading").executeTakeFirstOrThrow(),
  ]);
  return { streams, downloads: Number(downloads.n) };
}

interface Actor { userId: string; username: string }

export function registerUpdateRoutes(app: FastifyInstance, updates: Updates, deps: {
  requireAdmin: (request: any, reply: any) => Promise<Actor | null>;
  audit: (actor: Actor, action: string, targetType: string, targetId: string, detail?: Record<string, unknown>) => Promise<void>;
}): void {
  /** Only a person at the browser changes the program. No API key can, whatever its scopes. */
  const requirePerson = async (request: any, reply: any): Promise<Actor | null> => {
    if (!request.cookies?.["tantalar_session"] && String(request.headers?.authorization ?? "").startsWith(`Bearer ${API_KEY_PREFIX}`)) {
      void reply.code(403).send({ error: "An API key cannot read or install updates. Sign in as an administrator." });
      return null;
    }
    return deps.requireAdmin(request, reply);
  };
  /** Do the work, then answer with the new status. A reason for the person is 409. */
  const answer = async (reply: any, work: () => Promise<unknown>, code = 200) => {
    try { await work(); }
    catch (error) { if (error instanceof UpdateError) return reply.code(409).send({ error: error.message }); throw error; }
    return reply.code(code).send(await updates.status());
  };

  app.get("/api/v1/system/updates", async (request, reply) => {
    if (!await requirePerson(request, reply)) return;
    return updates.status();
  });
  app.get("/api/v1/system/updates/history", async (request, reply) => {
    if (!await requirePerson(request, reply)) return;
    return updates.history();
  });
  app.post("/api/v1/system/updates/check", async (request, reply) => {
    if (!await requirePerson(request, reply)) return;
    return answer(reply, () => updates.check());
  });
  app.put("/api/v1/system/updates/settings", { schema: { body: Type.Object({ checkEnabled: Type.Boolean() }, { additionalProperties: false }) } }, async (request, reply) => {
    const admin = await requirePerson(request, reply);
    if (!admin) return;
    const { checkEnabled } = request.body as { checkEnabled: boolean };
    return answer(reply, async () => {
      await updates.setCheckEnabled(checkEnabled);
      await deps.audit(admin, "system.update.settings", "system", "update-check", { checkEnabled });
    });
  });
  app.post("/api/v1/system/updates/install", { schema: { body: Type.Object({ version: Type.String({ minLength: 1, maxLength: 100 }) }, { additionalProperties: false }) } }, async (request, reply) => {
    const admin = await requirePerson(request, reply);
    if (!admin) return;
    const { version } = request.body as { version: string };
    return answer(reply, async () => {
      await updates.install(version);
      await deps.audit(admin, "system.update.started", "system", version, { from: TANTALAR_RELEASE.version });
    }, 202);
  });
}
