/** Prefill from `#/admin/media/discover?q=<title>&type=movie|series`, the link the header search opens. */
export function discoverPrefill(hash = window.location.hash): { query: string; kind: "movie" | "series" | "all" } | null {
  const params = new URLSearchParams(hash.split("?")[1] ?? "");
  const query = params.get("q")?.trim() ?? "";
  const type = params.get("type");
  return query.length >= 2 ? { query: query.slice(0, 200), kind: type === "movie" || type === "series" ? type : "all" } : null;
}
