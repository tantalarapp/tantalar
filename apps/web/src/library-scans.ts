import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { api, type LibraryScanStatus } from "./api";

/** Shared React Query key for GET /api/v1/libraries/scans. */
export const LIBRARY_SCANS_QUERY_KEY = ["library-scans"] as const;

/** Poll interval while at least one scan runs. No polling while all scans are idle or finished. */
export const LIBRARY_SCAN_POLL_MS = 1500;

export const isScanRunning = (scans: ReadonlyArray<LibraryScanStatus> | undefined): boolean =>
  scans?.some((scan) => scan.state === "running") ?? false;

/**
 * Latest scan of each library (admin only). Every caller shares one cache
 * entry and one poll, which runs only while a scan is running.
 */
export function useLibraryScans({ enabled = true, activeJob = false }: { enabled?: boolean; activeJob?: boolean } = {}) {
  return useQuery({
    queryKey: LIBRARY_SCANS_QUERY_KEY,
    queryFn: async ({ signal }) => (await api.libraryScans({ signal })).scans,
    enabled,
    retry: false,
    refetchInterval: (query) => enabled && (activeJob || isScanRunning(query.state.data)) ? LIBRARY_SCAN_POLL_MS : false,
  });
}

/** Put one scan status into the shared cache, for example after a start or a create. */
export function useMergeLibraryScan() {
  const client = useQueryClient();
  return useCallback((scan: LibraryScanStatus) => {
    // Refresh running work and clear the previous result when a scan starts.
    void client.invalidateQueries({ queryKey: ["jobs", "activity"] });
    void client.invalidateQueries({ queryKey: ["jobs", "attention"] });
    client.setQueryData<ReadonlyArray<LibraryScanStatus>>(LIBRARY_SCANS_QUERY_KEY, (current = []) =>
      current.some((row) => row.libraryId === scan.libraryId)
        ? current.map((row) => (row.libraryId === scan.libraryId ? scan : row))
        : [...current, scan]);
  }, [client]);
}
