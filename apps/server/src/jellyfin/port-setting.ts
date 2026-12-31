import { createServer } from "node:net";
import { Type } from "@sinclair/typebox";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import type { ClientProtocol } from "@tantalar/config";
import type { Kysely } from "kysely";

/**
 * Port that an administrator sets in Control. In Docker, the host port belongs
 * to Docker, so the value only corrects the address that Control shows. On
 * other installs it replaces `jellyfin.port` or `emby.port` at the next start.
 */
const owner = (protocol: ClientProtocol) => `dev.tantalar.core.${protocol}`;
const APP_PORT = "app-port";
const LISTENER_PORT = "listener-port";

export const ClientPortBody = Type.Object({ port: Type.Integer({ minimum: 1, maximum: 65535 }) }, { additionalProperties: false });

export class ClientPortError extends Error {
  readonly statusCode = 409;
}

export interface ClientPortSetting {
  /** `address`: only the shown address changes. `listener`: the listener moves at the next start. */
  readonly scope: "address" | "listener";
  /** Saved value, or the current port when nothing is saved. */
  readonly port: number;
  readonly restartRequired: boolean;
}

const validPort = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;

export async function getAppPort(db: Kysely<Db>, protocol: ClientProtocol): Promise<number | null> {
  const doc = (await new PluginDocumentStore(db).get(owner(protocol), APP_PORT))?.doc as { port?: unknown } | null | undefined;
  return validPort(doc?.port);
}

export async function setAppPort(db: Kysely<Db>, protocol: ClientProtocol, port: number): Promise<void> {
  await new PluginDocumentStore(db).put(owner(protocol), APP_PORT, { port });
}

/** Saved listener port. The latest change wins: a later edit of the port in the file clears the saved override. */
export async function getListenerPort(db: Kysely<Db>, protocol: ClientProtocol, configPort: number): Promise<number> {
  const store = new PluginDocumentStore(db);
  const doc = (await store.get(owner(protocol), LISTENER_PORT))?.doc as { port?: unknown; configPort?: unknown } | null | undefined;
  if (!doc) return configPort;
  if (doc.configPort !== configPort) {
    // The configuration file changed since Control saved this port, so remove the stale override
    // rather than letting it resurface if the file is later reverted.
    await store.delete(owner(protocol), LISTENER_PORT).catch(() => undefined);
    return configPort;
  }
  return validPort(doc.port) ?? configPort;
}

export async function setListenerPort(db: Kysely<Db>, protocol: ClientProtocol, port: number, configPort: number): Promise<void> {
  const store = new PluginDocumentStore(db);
  if (port === configPort) {
    await store.delete(owner(protocol), LISTENER_PORT);
    return;
  }
  await store.put(owner(protocol), LISTENER_PORT, { port, configPort });
}

export function clientListenProblem(error: unknown, address: { host: string; port: number }): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EADDRINUSE") return `Port ${address.port} is already in use on this server.`;
  if (code === "EADDRNOTAVAIL" || code === "ENOTFOUND") return `This server does not have the address ${address.host}.`;
  if (code === "EACCES") return `This server does not permit Tantalar to use port ${address.port}.`;
  return "The address did not start. The server log has the cause.";
}

/** Open and close the port once, so that a port that cannot work is not saved. */
export async function assertPortFree(address: { host: string; port: number }): Promise<void> {
  const probe = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(address.port, address.host, resolve);
    });
  } catch (error) {
    throw new ClientPortError(clientListenProblem(error, address));
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()));
}
