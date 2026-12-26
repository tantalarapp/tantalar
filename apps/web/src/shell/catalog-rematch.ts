import { useEffect, useState } from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api, type CatalogRematchStatus } from "../api";
import { show } from "../notifications";

export const REMATCH_KEY = ["admin", "catalog", "rematch"] as const;

export function rematchEnded(client: QueryClient, status: CatalogRematchStatus) {
  void client.invalidateQueries({ queryKey: ["admin"], predicate: query => query.queryKey[2] !== "rematch" });
  void client.invalidateQueries({ queryKey: ["library"] });
  const completed = status.state === "completed";
  show({
    key: "catalog-rematch",
    severity: !completed ? "error" : status.errors || status.message ? "warning" : "success",
    title: completed ? "Automatic matching finished" : "Automatic matching stopped",
    message: status.state === "idle" ? "The server no longer has the result. Check Media > Matching."
      : [`${status.matched.toLocaleString()} of ${status.total.toLocaleString()} ${status.total === 1 ? "file" : "files"} matched.`,
        status.errors ? `${status.errors} ${status.errors === 1 ? "error" : "errors"}.` : "", status.message].filter(Boolean).join(" "),
  });
}

/** Only the header polls. Matching and navigation observe the same cache. */
export function useCatalogRematch(enabled = true) {
  return useQuery({
    queryKey: REMATCH_KEY,
    enabled,
    queryFn: async ({ client, signal }) => {
      const result = await api.catalogRematch(signal);
      // Run once per response, even with both views open. A cancelled request
      // (e.g. the GET before a POST) cannot announce a stale result.
      if (!signal.aborted && result.state !== "running" && client.getQueryData<CatalogRematchStatus>(REMATCH_KEY)?.state === "running") {
        rematchEnded(client, result);
      }
      return result;
    },
    retry: false,
    staleTime: 1000,
    refetchInterval: query => query.state.data?.state === "running" ? 2000 : 10_000,
  });
}

/** The reason a metadata wait shows. A server without `waitReason` gets the old generic text. */
const WAIT_REASON: Record<NonNullable<CatalogRematchStatus["waitReason"]>, string> = {
  budget: "Tantalar request budget",
  gateway: "Metadata gateway limit",
  tmdb: "TMDB rate limit",
  unknown: "Provider limit, source unknown",
};

/** Keep the countdown moving while successive polls return the same file. */
export function useRematchStage(status: CatalogRematchStatus, updatedAt: number, failed: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick(n => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const age = Math.max(0, Date.now() - updatedAt);
  if (failed || age > 12_000) return null;
  const now = (status.serverNow ?? updatedAt) + age;
  if (status.stage === "finishing") return "Updating the playback catalog";
  if (status.stage === "metadata" && status.retryAt) {
    const seconds = Math.ceil((status.retryAt - now) / 1000);
    const reason = (status.waitReason ? WAIT_REASON[status.waitReason] : undefined) ?? "Metadata limit";
    return seconds > 0 ? `${reason} · Retrying in ${seconds} s` : "Retrying metadata lookup";
  }
  const elapsed = status.fileStartedAt ? Math.max(0, Math.floor((now - status.fileStartedAt) / 1000)) : 0;
  const phase = status.stage === "library" ? "Waiting for the library" : status.fileName ? "Checking file" : "Preparing files";
  return elapsed ? `${phase} · ${elapsed} s` : phase;
}

/** A saved file no longer belongs to the unmatched group endpoint. Requesting it again gives a 404. */
export async function refreshMatches(client: QueryClient, matched: readonly string[]) {
  const saved = new Set(matched);
  await client.invalidateQueries({
    queryKey: ["admin"],
    predicate: ({ queryKey: key }) => !(key[1] === "series-group" && key[3] === "unmatched" && saved.has(String(key[2]))),
  });
  await client.invalidateQueries({ queryKey: ["library"] });
}
