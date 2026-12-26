/**
 * Database storage check, shared by the setup Review step and System health.
 * The check runs only on an explicit request: never on a timer, focus or reconnect.
 */
import { useQuery } from "@tanstack/react-query";
import { api, type StorageCheckResult } from "../api";
import { formatBytes } from "../format-bytes";
import "./database-storage.css";

/** Own top-level key: invalidating ["admin"] queries must not touch it. */
export const STORAGE_CHECK_KEY = ["storage-check"] as const;

export type StorageCheckView =
  | { readonly state: "idle" }
  | { readonly state: "checking" }
  | { readonly state: "unavailable" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "done"; readonly result: StorageCheckResult };

/**
 * `auto` runs one check when the caller mounts (the setup Review step).
 * Without it, only `check()` runs the check (System health).
 */
export function useStorageCheck({ auto }: { readonly auto: boolean }): { view: StorageCheckView; check: () => void } {
  const query = useQuery({
    queryKey: STORAGE_CHECK_KEY,
    queryFn: ({ signal }) => api.storageCheck({ signal }),
    enabled: auto,
    retry: false,
    staleTime: auto ? 0 : Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const check = () => { if (!query.isFetching) void query.refetch(); };
  if (query.isFetching) return { view: { state: "checking" }, check };
  if (query.isError) {
    const error = query.error as Error & { code?: string };
    return { view: error.code === "storage-check-unavailable" ? { state: "unavailable" } : { state: "failed", message: error.message }, check };
  }
  if (query.data) return { view: { state: "done", result: query.data }, check };
  return { view: { state: "idle" }, check };
}

export const STORAGE_STATUS_LABEL: Record<StorageCheckResult["status"], string> = {
  ok: "Ready",
  warning: "Warning",
  error: "Needs action",
};

/** Database engine and free space, in one line. PostgreSQL space is not measured here. */
export function storageSummary(result: StorageCheckResult): string {
  if (result.dialect === "postgres") return "PostgreSQL. The database server manages its own disk space.";
  return result.freeBytes === null ? "SQLite. Free space is unknown." : `SQLite. ${formatBytes(result.freeBytes)} free.`;
}

/** Each problem with its next step. */
export function StorageIssues({ issues }: { readonly issues: StorageCheckResult["issues"] }) {
  if (!issues.length) return null;
  return (
    <ul className="tantalar-storage-issues" aria-label="Database storage problems">
      {issues.map((issue, index) => (
        <li key={`${issue.code}:${index}`} data-code={issue.code}>
          <span className="tantalar-storage-issues__message">{issue.message}</span>
          {issue.remedy ? <span className="tantalar-storage-issues__remedy">{issue.remedy}</span> : null}
        </li>
      ))}
    </ul>
  );
}
