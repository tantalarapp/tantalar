/** Bounded library lookups: rows for the files and titles that a page shows, never the full library. */
import { useMemo } from "react";
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { api, type BrowseResult } from "../api";
import { indexLibrary, type PlaylistEntry } from "./lists";

export interface Lookup { readonly files?: readonly string[]; readonly items?: readonly string[]; readonly keys?: readonly string[] }

function combineLookups(results: UseQueryResult<BrowseResult>[]) {
  return {
    items: results.flatMap((result) => result.data?.items ?? []),
    pending: results.map((result) => result.isPending),
    /** Every block has data. A failed refetch keeps the earlier data. */
    complete: results.every((result) => result.data !== undefined),
    error: results.find((result) => result.error)?.error ?? null,
    retry: () => { for (const result of results) if (result.error) void result.refetch(); },
  };
}

/** Library rows for list entries: one bounded lookup per block, cached per block. `retry` repeats a failed lookup by itself. */
export function useLookups(blocks: readonly Lookup[], retry?: number) {
  const combined = useQueries({
    queries: blocks.map((block) => ({
      queryKey: ["library", "lookup", block],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.lookupLibrary(block, signal),
      staleTime: 30_000,
      ...(retry === undefined ? {} : { retry }),
    })),
    combine: combineLookups,
  });
  const index = useMemo(() => indexLibrary(combined.items), [combined.items]);
  return { ...index, ...combined };
}

export function chunks<T>(list: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
}

export const playlistBlock = (entries: readonly PlaylistEntry[]): Lookup => ({
  files: entries.map((entry) => entry.fileId),
  items: [...new Set(entries.flatMap((entry) => entry.itemKey ? [entry.itemKey] : []))],
});
