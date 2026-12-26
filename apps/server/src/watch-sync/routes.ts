/**
 * Opt-in Trakt and Simkl watch history sync for the signed-in account.
 *
 *  GET    /api/v1/watch-sync                        status of both providers
 *  POST   /api/v1/watch-sync/:provider/pair         start the device flow
 *  POST   /api/v1/watch-sync/:provider/pair/check   poll the provider once
 *  DELETE /api/v1/watch-sync/:provider/pair         cancel the device flow
 *  POST   /api/v1/watch-sync/:provider/sync         start one explicit sync
 *  DELETE /api/v1/watch-sync/:provider              disconnect and revoke
 *
 * Security: session accounts only. API keys and named viewers are refused, so
 * every route acts for the signed-in account and nobody else. Tokens and
 * device codes stay in server memory and the SecretStore; responses, events
 * and errors never include them.
 */
import type { FastifyInstance } from "fastify";
import type { SecretStore } from "../secret-store.js";
import { localUnits, planSync, uploadFor, type LocalItem } from "./plan.js";
import {
  createProvider,
  PROVIDER_IDS,
  PROVIDER_NAMES,
  ProviderError,
  type ProviderId,
  type Tokens,
  type WatchProvider,
  type WatchSyncCredentials,
} from "./providers.js";

export const WATCH_SYNC_OWNER = "dev.tantalar.core.watch-sync";
const PRODUCER = "dev.tantalar.core.watch-sync";
/** Refresh a token that expires within this window before a sync. */
const REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SyncSummary {
  finishedAt: string;
  outcome: "complete" | "partial" | "failed";
  imported: number;
  exported: number;
  inSync: number;
  keptUnwatched: number;
  /** Local titles without reliable metadata IDs. */
  skipped: number;
  /** Uploads the provider could not match. */
  notFound: number;
  /** Provider completions with no matching title in the viewer's libraries. */
  notInLibrary: number;
  failed: number;
  message?: string;
}

interface Connection {
  tokens: Tokens;
  /** The application the account approved. Its tokens do not work for another client ID. */
  clientId?: string;
  account: string | null;
  connectedAt: string;
  needsReconnect?: boolean;
  lastSync?: SyncSummary;
}

interface Pairing {
  clientId: string;
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  verificationUrlComplete?: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
}

export interface WatchSyncOptions {
  secrets: Pick<SecretStore, "get" | "set" | "delete">;
  /** Server application IDs. A function lets tests and restarts read the current values. */
  credentials: WatchSyncCredentials | (() => WatchSyncCredentials);
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Event log append. Failures never break a sync. */
  publish?: (event: { type: string; producer: string; subject?: string; payload: Record<string, unknown> }) => Promise<unknown>;
}

export interface WatchSyncRouteDeps extends WatchSyncOptions {
  invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
  requireAuth: (request: unknown, reply: unknown, scope?: string) => Promise<{ kind: "session" | "apiKey"; userId?: string; role?: string } | null>;
  resolveLibraryAccess?: (userId: string, isAdmin: boolean) => Promise<readonly string[]>;
  enrichItems?: (items: Array<{ fileId: string; itemKey: string; kind: string }>) => Promise<unknown[]>;
}

const isProvider = (value: unknown): value is ProviderId => PROVIDER_IDS.includes(value as ProviderId);
const ref = (provider: ProviderId, userId: string) => `${provider}:${userId}`;
const safeMessage = (error: unknown, fallback: string) => error instanceof ProviderError ? error.message : fallback;

/* eslint-disable @typescript-eslint/no-explicit-any */
export function registerWatchSyncRoutes(app: FastifyInstance, deps: WatchSyncRouteDeps): void {
  const now = deps.now ?? Date.now;
  const pairings = new Map<string, Pairing>();
  const running = new Set<string>();
  const credentials = () => typeof deps.credentials === "function" ? deps.credentials() : deps.credentials;
  const provider = (id: ProviderId): WatchProvider | null => {
    const configured = credentials()[id];
    return configured ? createProvider(id, { credentials: configured, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), now }) : null;
  };

  /** True when the server's client ID changed after the account was linked. */
  const linkedToOtherClient = (id: ProviderId, connection: Connection) => {
    const configured = credentials()[id];
    return Boolean(configured && connection.clientId && connection.clientId !== configured.clientId);
  };

  const load = async (id: ProviderId, userId: string): Promise<Connection | null> => {
    const raw = await deps.secrets.get(WATCH_SYNC_OWNER, ref(id, userId));
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Connection;
      return value && typeof value.tokens?.accessToken === "string" ? value : null;
    } catch {
      return null;
    }
  };
  const save = (id: ProviderId, userId: string, connection: Connection) =>
    deps.secrets.set(WATCH_SYNC_OWNER, ref(id, userId), JSON.stringify(connection));
  const publish = (type: string, userId: string, payload: Record<string, unknown>) =>
    deps.publish?.({ type: `dev.tantalar.event.watch-sync.${type}`, producer: PRODUCER, subject: `user:${userId}`, payload }).catch(() => undefined);

  /** The signed-in session account. Returns null after a reply was sent. */
  const currentAccount = async (request: any, reply: any, scope: string): Promise<{ userId: string; isAdmin: boolean } | null> => {
    const auth = await deps.requireAuth(request, reply, scope);
    if (!auth) return null;
    if (auth.kind !== "session" || !auth.userId) {
      await reply.code(403).send({ error: "Watch history sync is available only to a signed-in account" });
      return null;
    }
    const body = request.body && typeof request.body === "object" ? request.body as Record<string, unknown> : {};
    if (request.query?.viewerId !== undefined || body.userId !== undefined) {
      await reply.code(400).send({ error: "Watch history sync acts only for the signed-in account" });
      return null;
    }
    return { userId: auth.userId, isAdmin: auth.role === "admin" };
  };

  const providerParam = (request: any, reply: any): ProviderId | null => {
    const id = request.params?.provider;
    if (isProvider(id)) return id;
    void reply.code(404).send({ error: "Unknown watch history service" });
    return null;
  };

  const status = async (userId: string) => ({
    providers: await Promise.all(PROVIDER_IDS.map(async (id) => {
      // Read this before the connection. A sync that ends in between must not look finished with its old result.
      const syncing = running.has(ref(id, userId));
      const connection = await load(id, userId);
      const pairing = pairings.get(ref(id, userId));
      const livePairing = pairing && pairing.expiresAt > now() ? pairing : null;
      if (pairing && !livePairing) pairings.delete(ref(id, userId));
      return {
        id,
        name: PROVIDER_NAMES[id],
        configured: Boolean(credentials()[id]),
        connected: connection !== null,
        account: connection?.account ?? null,
        connectedAt: connection?.connectedAt ?? null,
        needsReconnect: connection !== null && (connection.needsReconnect === true || linkedToOtherClient(id, connection)),
        syncing,
        pairing: livePairing ? {
          userCode: livePairing.userCode,
          verificationUrl: livePairing.verificationUrl,
          ...(livePairing.verificationUrlComplete ? { verificationUrlComplete: livePairing.verificationUrlComplete } : {}),
          expiresAt: new Date(livePairing.expiresAt).toISOString(),
          intervalSeconds: Math.ceil(livePairing.intervalMs / 1000),
        } : null,
        lastSync: connection?.lastSync ?? null,
      };
    })),
  });

  app.get("/api/v1/watch-sync", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.read");
    if (!account) return;
    reply.header("cache-control", "private, no-store");
    return status(account.userId);
  });

  app.post("/api/v1/watch-sync/:provider/pair", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.write");
    if (!account) return;
    const id = providerParam(request, reply);
    if (!id) return;
    const client = provider(id);
    const clientId = credentials()[id]?.clientId;
    if (!client || !clientId) return reply.code(409).send({ error: `${PROVIDER_NAMES[id]} is not available on this server` });
    try {
      const started = await client.startDevice();
      pairings.set(ref(id, account.userId), {
        clientId,
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUrl: started.verificationUrl,
        ...(started.verificationUrlComplete ? { verificationUrlComplete: started.verificationUrlComplete } : {}),
        expiresAt: now() + started.expiresIn * 1000,
        intervalMs: started.interval * 1000,
        nextPollAt: now() + started.interval * 1000,
      });
    } catch (error) {
      return reply.code(502).send({ error: safeMessage(error, `Could not start the ${PROVIDER_NAMES[id]} connection`) });
    }
    return status(account.userId);
  });

  app.delete("/api/v1/watch-sync/:provider/pair", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.write");
    if (!account) return;
    const id = providerParam(request, reply);
    if (!id) return;
    pairings.delete(ref(id, account.userId));
    return status(account.userId);
  });

  app.post("/api/v1/watch-sync/:provider/pair/check", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.write");
    if (!account) return;
    const id = providerParam(request, reply);
    if (!id) return;
    const key = ref(id, account.userId);
    const pairing = pairings.get(key);
    const client = provider(id);
    if (!pairing || !client) return reply.code(409).send({ error: "Link your account again" });
    if (pairing.expiresAt <= now()) {
      pairings.delete(key);
      return { state: "expired", ...(await status(account.userId)) };
    }
    // Poll the provider no faster than its interval, whatever the browser does.
    if (now() < pairing.nextPollAt) return { state: "pending", ...(await status(account.userId)) };
    pairing.nextPollAt = now() + pairing.intervalMs;
    let result;
    try {
      result = await client.pollDevice(pairing.deviceCode);
    } catch (error) {
      // A refused application never recovers by polling. End the request instead.
      if (error instanceof ProviderError && error.kind === "client" && pairings.get(key) === pairing) pairings.delete(key);
      return reply.code(502).send({ error: safeMessage(error, `Could not reach ${PROVIDER_NAMES[id]}`) });
    }
    if (pairings.get(key) !== pairing) return reply.code(409).send({ error: "This connection request is no longer active" });
    if (result.state === "slow_down") {
      pairing.intervalMs += 5_000;
      pairing.nextPollAt = now() + pairing.intervalMs;
      return { state: "pending", ...(await status(account.userId)) };
    }
    if (result.state === "expired" || result.state === "denied") {
      pairings.delete(key);
      return { state: result.state, ...(await status(account.userId)) };
    }
    if (result.state === "pending") return { state: "pending", ...(await status(account.userId)) };
    const name = await client.account(result.tokens).catch(() => null);
    // Cancel can run during either provider request. Commit only the current
    // pairing, and do not replace credentials while a sync is refreshing them.
    if (pairings.get(key) !== pairing || pairing.expiresAt <= now()) return reply.code(409).send({ error: "This connection request is no longer active" });
    if (running.has(key)) return reply.code(409).send({ error: "Wait for the sync to finish, then link again" });
    running.add(key);
    pairings.delete(key);
    try {
      await save(id, account.userId, { tokens: result.tokens, clientId: pairing.clientId, account: name, connectedAt: new Date(now()).toISOString() });
      await publish("connected", account.userId, { provider: id });
    } catch {
      return reply.code(503).send({ error: "Could not save this connection. Check the server secret store and link your account again." });
    } finally {
      running.delete(key);
    }
    return { state: "connected", ...(await status(account.userId)) };
  });

  app.delete("/api/v1/watch-sync/:provider", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.write");
    if (!account) return;
    const id = providerParam(request, reply);
    if (!id) return;
    const key = ref(id, account.userId);
    if (running.has(key)) return reply.code(409).send({ error: "Wait for the sync to finish, then unlink" });
    // Hold the key, so a sync cannot start and refresh tokens while they are removed.
    running.add(key);
    try {
      const connection = await load(id, account.userId);
      pairings.delete(key);
      if (connection) {
        // Revoking is a courtesy to the provider. Local tokens go away even when it fails.
        await provider(id)?.revoke(connection.tokens).catch(() => undefined);
        await deps.secrets.delete(WATCH_SYNC_OWNER, key);
        await publish("disconnected", account.userId, { provider: id });
      }
    } finally {
      running.delete(key);
    }
    return status(account.userId);
  });

  app.post("/api/v1/watch-sync/:provider/sync", async (request: any, reply: any) => {
    const account = await currentAccount(request, reply, "serving.write");
    if (!account) return;
    const id = providerParam(request, reply);
    if (!id) return;
    const key = ref(id, account.userId);
    const client = provider(id);
    if (!client) return reply.code(409).send({ error: `${PROVIDER_NAMES[id]} is not available on this server` });
    // Claim the key before any await, so a disconnect or a second sync cannot interleave.
    if (running.has(key)) return reply.code(409).send({ error: "A sync or an unlink is already running" });
    running.add(key);
    let connection: Connection | null;
    try {
      connection = await load(id, account.userId);
    } catch (error) {
      running.delete(key);
      throw error;
    }
    if (!connection) {
      running.delete(key);
      return reply.code(409).send({ error: `Link your ${PROVIDER_NAMES[id]} account first` });
    }
    if (linkedToOtherClient(id, connection)) {
      running.delete(key);
      return reply.code(409).send({ error: `Link your ${PROVIDER_NAMES[id]} account again` });
    }
    // A failure while recording the result must never become an unhandled rejection.
    void runSync(id, client, account, connection).catch(() => undefined).finally(() => running.delete(key));
    reply.code(202);
    return status(account.userId);
  });

  /** Read both sides, import, then export. Every step reports partial results. */
  async function runSync(id: ProviderId, client: WatchProvider, account: { userId: string; isAdmin: boolean }, initial: Connection): Promise<void> {
    const summary: SyncSummary = {
      finishedAt: "", outcome: "complete", imported: 0, exported: 0, inSync: 0, keptUnwatched: 0, skipped: 0, notFound: 0, notInLibrary: 0, failed: 0,
    };
    let connection = initial;
    const finish = async (outcome?: SyncSummary["outcome"], message?: string) => {
      summary.finishedAt = new Date(now()).toISOString();
      if (outcome) summary.outcome = outcome;
      else if (summary.failed > 0) summary.outcome = "partial";
      if (message) summary.message = message.slice(0, 300);
      try {
        const latest = await load(id, account.userId);
        // A removed connection stays removed. A new connection keeps its own tokens.
        const base = latest?.connectedAt === connection.connectedAt ? connection : latest;
        if (base) await save(id, account.userId, { ...base, lastSync: summary });
      } catch {
        // The summary is lost, but the sync itself has finished.
      }
      const { message: _message, finishedAt: _finished, ...counts } = summary;
      await publish("synced", account.userId, { provider: id, ...counts });
    };
    const markReconnect = (error: unknown) => {
      if (error instanceof ProviderError && (error.kind === "auth" || error.kind === "scope")) connection = { ...connection, needsReconnect: true };
    };
    const refresh = async () => {
      connection = { ...connection, tokens: await client.refresh(connection.tokens), needsReconnect: false };
      // Trakt refresh tokens are single-use. Store the new pair before any other request,
      // but never bring back a connection that was removed meanwhile.
      const latest = await load(id, account.userId);
      if (latest?.connectedAt !== connection.connectedAt) throw new ProviderError(`${PROVIDER_NAMES[id]} was unlinked during the sync.`, "auth");
      await save(id, account.userId, connection);
    };
    /** Run a provider call. On a 401, refresh once and try again. */
    const authed = async <T>(call: (tokens: Tokens) => Promise<T>): Promise<T> => {
      try {
        return await call(connection.tokens);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.kind !== "auth" || !connection.tokens.refreshToken) throw error;
        await refresh();
        return call(connection.tokens);
      }
    };

    try {
      if (connection.tokens.expiresAt !== undefined && connection.tokens.expiresAt - now() < REFRESH_WINDOW_MS) await refresh();
    } catch (error) {
      markReconnect(error);
      return finish("failed", safeMessage(error, `Could not renew the ${PROVIDER_NAMES[id]} connection`));
    }

    let items: LocalItem[];
    try {
      if (deps.resolveLibraryAccess) {
        const libraries = await deps.resolveLibraryAccess(account.userId, account.isAdmin);
        await deps.invoke("set-viewer", { userId: account.userId, libraries: [...libraries] });
      }
      const browse = await deps.invoke("browse", { userId: account.userId }) as { items?: Array<{ fileId: string; itemKey: string; kind: string }> };
      const visible = Array.isArray(browse?.items) ? browse.items : [];
      items = (deps.enrichItems ? await deps.enrichItems(visible) : visible) as LocalItem[];
    } catch {
      return finish("failed", "Could not read your libraries");
    }
    const { units, skipped } = localUnits(items);
    summary.skipped = skipped;

    let plan;
    try {
      plan = planSync(units, await authed((tokens) => client.readHistory(tokens)));
    } catch (error) {
      markReconnect(error);
      return finish("failed", safeMessage(error, `Could not read your ${PROVIDER_NAMES[id]} history`));
    }
    summary.inSync = plan.inSync;
    summary.keptUnwatched = plan.keptUnwatched;
    summary.notInLibrary = plan.notInLibrary;

    let importError = false;
    for (const unit of plan.imports) {
      try {
        const result = await deps.invoke("set-watched", { userId: account.userId, fileId: unit.fileId, watched: true, importedWatchTime: unit.importedWatchTime }) as { watched?: unknown; keptUnwatched?: boolean };
        if (result?.keptUnwatched) summary.keptUnwatched++;
        else if (result?.watched === true) summary.imported++;
        else summary.failed++;
      } catch {
        summary.failed++;
        importError = true;
      }
    }

    let uploadMessage: string | undefined;
    if (plan.exports.length > 0) {
      const uploads = plan.exports.map(uploadFor);
      // Batches the provider accepted are never sent again, also after a refresh.
      let sent = 0;
      let notFound = 0;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await client.addHistory(connection.tokens, uploads.slice(sent));
            sent += result.sent;
            notFound += result.notFound;
            break;
          } catch (error) {
            if (error instanceof ProviderError) {
              sent += error.sentBeforeFailure;
              notFound += error.notFoundBeforeFailure;
            }
            if (attempt > 0 || !(error instanceof ProviderError) || error.kind !== "auth" || !connection.tokens.refreshToken) throw error;
            await refresh();
          }
        }
      } catch (error) {
        markReconnect(error);
        summary.failed += uploads.length - sent;
        uploadMessage = safeMessage(error, `Could not add to your ${PROVIDER_NAMES[id]} history`);
      }
      summary.notFound = notFound;
      summary.exported = Math.max(0, sent - notFound);
    }
    const message = uploadMessage ?? (importError ? "Some titles could not be marked as watched in Tantalar" : undefined);
    const nothingDone = summary.imported === 0 && summary.exported === 0 && plan.imports.length + plan.exports.length > 0;
    return finish(nothingDone && summary.failed > 0 ? "failed" : undefined, message);
  }
}
