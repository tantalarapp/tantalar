/**
 * In-process API-key dispatch for trusted core bridges (such as MCP).
 *
 * Uses a single-use random ticket scoped to one Fastify instance and only
 * accepts requests whose underlying socket is NOT a real `net.Socket` (i.e.
 * in-process `app.inject` calls). Raw API keys never cross plugin IPC or
 * internal headers.
 */
import { randomBytes } from "node:crypto";
import { Socket } from "node:net";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type { ApiKeyRecord } from "./auth.js";

const INTERNAL_TICKET_HEADER = "x-tantalar-internal-ticket";

interface BridgeState {
  readonly tickets: Map<string, ApiKeyRecord>;
  readonly remoteAddress: string;
}

const bridges = new WeakMap<FastifyInstance, BridgeState>();
const internalKeyByRaw = new WeakMap<object, ApiKeyRecord>();

function pickLoopbackAddress(blocked: ReadonlySet<string>): string {
  for (let octet = 254; octet >= 2; octet--) {
    const candidate = `127.0.0.${octet}`;
    if (!blocked.has(candidate)) return candidate;
  }
  return "127.0.0.254";
}

export function installInternalApiKeyBridge(
  app: FastifyInstance,
  blockedAddresses: ReadonlySet<string> = new Set(),
): void {
  const tickets = new Map<string, ApiKeyRecord>();
  bridges.set(app, { tickets, remoteAddress: pickLoopbackAddress(blockedAddresses) });
  app.addHook("onRequest", async (request) => {
    const raw = request.headers[INTERNAL_TICKET_HEADER];
    if (typeof raw !== "string" || !raw) return;
    // Never accept an internal ticket from a real network socket.
    if (request.raw.socket instanceof Socket) return;
    const key = tickets.get(raw);
    if (!key) return;
    tickets.delete(raw);
    internalKeyByRaw.set(request.raw, key);
  });
}

export function getInternalApiKey(request: { raw?: object }): ApiKeyRecord | null {
  return request.raw ? (internalKeyByRaw.get(request.raw) ?? null) : null;
}

export async function invokeServerAsApiKey(
  app: FastifyInstance,
  key: ApiKeyRecord,
  options: InjectOptions,
): Promise<LightMyRequestResponse> {
  const state = bridges.get(app);
  if (!state) throw new Error("internal API key bridge is not installed");
  const ticket = randomBytes(32).toString("hex");
  state.tickets.set(ticket, key);
  try {
    return await app.inject({
      ...options,
      remoteAddress: state.remoteAddress,
      headers: {
        ...(options.headers ?? {}),
        host: "localhost",
        [INTERNAL_TICKET_HEADER]: ticket,
      },
    });
  } finally {
    state.tickets.delete(ticket);
  }
}
