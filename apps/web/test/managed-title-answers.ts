/** The answers that the server gives the title page, made from one full title. */
import { countEpisodeBacklog, episodeKeysOf, nextFreeSpecial } from "@tantalar/contracts";
import type { EpisodeWithFiles, ManagedMediaDetail, ManagedMediaSummary } from "../src/api";
import type { ExplorerQuery } from "../src/admin/DenseGrid";

type Detail = Pick<ManagedMediaDetail, "item" | "files">;

export function summaryOf(detail: Detail, today = "2026-12-31"): ManagedMediaSummary {
  const { episodes = [], wantedEpisodeKey: _wanted, ...item } = detail.item;
  const count: Record<string, number> = {};
  for (const file of detail.files) count[file.versionId ?? "default"] = (count[file.versionId ?? "default"] ?? 0) + 1;
  const codecs = [...new Set(detail.files.flatMap(file => file.videoCodec ?? []))].sort();
  return {
    item: { ...item, localFileCount: detail.files.length, fileQualities: [...new Set(detail.files.map(file => file.quality || "unknown"))].sort(),
      ...(codecs.length ? { videoCodecs: codecs } : {}), ...(detail.files.some(file => file.bluRayRemux) ? { bluRayRemux: true } : {}),
      ...(item.kind === "series" ? { episodeCount: episodes.length } : {}) },
    fileVersions: count,
    ...(item.kind === "series" ? { episodeBacklog: countEpisodeBacklog(episodes, detail.files.map(file => file.itemKey), today), nextSpecial: nextFreeSpecial([...episodes.map(episode => episode.episodeKey), ...detail.files.map(file => file.itemKey.split(":")[1] ?? "")]) } : {}),
  };
}

const page = <T,>(rows: readonly T[], query: ExplorerQuery) => ({ items: rows.slice((query.page - 1) * query.pageSize, query.page * query.pageSize), total: rows.length });

const seasonOf = (key: string) => String(Number(/S(\d+)/.exec(key)?.[1] ?? 0));
const distinct = (values: readonly (string | undefined)[]) => [...new Set(values.filter(value => value !== undefined))];

export function filesOf(detail: Detail, query: ExplorerQuery) {
  const facts = detail.files.map(file => ({ file, values: { quality: file.quality, videoCodec: file.videoCodec, libraryId: file.libraryId,
    ...(detail.item.kind === "series" ? { season: seasonOf(file.itemKey.split(":")[1] ?? "") } : {}), ...(file.bluRayRemux ? { bluRayRemux: "true" } : {}) } as Record<string, string | undefined> }));
  const found = facts.filter(({ file, values }) => file.path.toLowerCase().includes(query.search.toLowerCase())
    && Object.entries(query.filters).every(([field, value]) => values[field] === value));
  return { ...page(found.map(({ file }) => file), query),
    facets: Object.fromEntries(["quality", "videoCodec", "libraryId", "season", "bluRayRemux"].map(field => [field, distinct(facts.map(({ values }) => values[field]))])) };
}

export const episodesOf = (detail: Detail, query: ExplorerQuery) => ({
  ...page(detail.item.episodes.filter(episode => (!query.filters.episodeKey || episode.episodeKey === query.filters.episodeKey)
    && (!query.filters.season || seasonOf(episode.episodeKey) === query.filters.season)
    && `${episode.episodeKey} ${episode.title}`.toLowerCase().includes(query.search.toLowerCase())), query),
  facets: { season: distinct(detail.item.episodes.map(episode => seasonOf(episode.episodeKey))) },
});

/** The episodes with their files. The server has more rules for the status, and its own tests. */
export function episodeFilesOf(detail: Detail, query: ExplorerQuery, today = "2026-12-31") {
  const keyOf = (file: { itemKey: string }) => file.itemKey.split(":")[1] ?? "";
  const listed = new Set(detail.item.episodes.map(episode => episode.episodeKey));
  const rows: EpisodeWithFiles[] = [
    ...detail.item.episodes.map(episode => {
      const files = detail.files.filter(file => episodeKeysOf(keyOf(file)).includes(episode.episodeKey));
      return { ...episode, files, fileStatus: files.length ? "available" as const : !episode.airDate ? "none" as const : episode.airDate > today ? "upcoming" as const : "missing" as const };
    }),
    ...detail.files.filter(file => !episodeKeysOf(keyOf(file)).some(key => listed.has(key)))
      .map(file => ({ episodeKey: keyOf(file), title: keyOf(file), files: [file], fileStatus: "available" as const, notListed: true as const })),
  ];
  const { season, fileStatus, ...fileFilters } = query.filters;
  const found = rows.filter(row => (!season || seasonOf(row.episodeKey) === season) && (!fileStatus || row.fileStatus === fileStatus)
    && (!Object.keys(fileFilters).length || row.files.some(file => Object.entries(fileFilters).every(([field, value]) => String((file as Record<string, unknown>)[field]) === value)))
    && `${row.episodeKey} ${row.title} ${row.files.map(file => file.path).join(" ")}`.toLowerCase().includes(query.search.toLowerCase()));
  const { facets } = filesOf(detail, { ...query, search: "", filters: {} });
  return { ...page(found, query), facets: { ...facets, season: distinct(rows.map(row => seasonOf(row.episodeKey))), fileStatus: distinct(rows.map(row => row.fileStatus)) } };
}
