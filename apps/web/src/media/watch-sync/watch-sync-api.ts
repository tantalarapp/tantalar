/**
 * Client for the signed-in account's Trakt and Simkl connections. It is kept
 * apart from api.ts so the profile page needs no shared API change.
 */
export type WatchSyncProviderId = "trakt" | "simkl";

export interface WatchSyncSummary {
  finishedAt: string;
  outcome: "complete" | "partial" | "failed";
  imported: number;
  exported: number;
  inSync: number;
  keptUnwatched: number;
  skipped: number;
  notFound: number;
  notInLibrary: number;
  failed: number;
  message?: string;
}

export interface WatchSyncProvider {
  id: WatchSyncProviderId;
  name: string;
  configured: boolean;
  connected: boolean;
  account: string | null;
  connectedAt: string | null;
  needsReconnect: boolean;
  syncing: boolean;
  pairing: {
    userCode: string;
    verificationUrl: string;
    verificationUrlComplete?: string;
    expiresAt: string;
    intervalSeconds: number;
  } | null;
  lastSync: WatchSyncSummary | null;
}

export interface WatchSyncStatus { providers: WatchSyncProvider[] }
export type PairCheck = WatchSyncStatus & { state: "pending" | "connected" | "expired" | "denied" };

function csrfHeader(): Record<string, string> {
  const match = /(?:^|;\s*)tantalar_csrf=([^;]+)/.exec(document.cookie);
  return match?.[1] ? { "x-csrf-token": decodeURIComponent(match[1]) } : {};
}

async function call<T>(method: "GET" | "POST" | "DELETE", path: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method, headers: method === "GET" ? {} : csrfHeader(), signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error("Could not reach Tantalar. Try again.");
  }
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body as T;
}

export const watchSyncApi = {
  status: () => call<WatchSyncStatus>("GET", "/api/v1/watch-sync"),
  pair: (id: WatchSyncProviderId) => call<WatchSyncStatus>("POST", `/api/v1/watch-sync/${id}/pair`),
  check: (id: WatchSyncProviderId) => call<PairCheck>("POST", `/api/v1/watch-sync/${id}/pair/check`),
  cancel: (id: WatchSyncProviderId) => call<WatchSyncStatus>("DELETE", `/api/v1/watch-sync/${id}/pair`),
  sync: (id: WatchSyncProviderId) => call<WatchSyncStatus>("POST", `/api/v1/watch-sync/${id}/sync`),
  disconnect: (id: WatchSyncProviderId) => call<WatchSyncStatus>("DELETE", `/api/v1/watch-sync/${id}`),
};
