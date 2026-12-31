/** The answers that the server gives the title page, made from one full title. */
import { countEpisodeBacklog, nextFreeSpecial } from "@tantalar/contracts";
import type { ManagedMediaDetail, ManagedMediaSummary } from "../src/api";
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
