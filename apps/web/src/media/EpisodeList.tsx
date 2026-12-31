/**
 * Every playable file of a series, grouped by season. The server groups the
 * viewer's visible files, including imported files without episode metadata,
 * and returns them in season and episode order. With more than one season, a
 * season picker shows one season at a time, starting with the open file's.
 */
import { useId, useMemo, useState } from "react";
import { Tabs } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { api, type LibraryItem, type SeriesEpisode } from "../api";
import { CodecTag } from "../components/CodecTag";
import { RemuxTag } from "../components/RemuxTag";
import { MediaArtwork } from "../components/MovieMetadata";
import { patchHistoryState } from "../player/return";
import { codecLabel } from "../state-label";
import { WatchedToggle } from "./watched";

const pad = (value: number) => String(value).padStart(2, "0");

function episodeKey(episode: SeriesEpisode): string | null {
  if (episode.episode?.episodeKey) return episode.episode.episodeKey;
  return episode.seasonNumber !== undefined && episode.episodeNumber !== undefined
    ? `S${pad(episode.seasonNumber)}E${pad(episode.episodeNumber)}` : null;
}

const RELEASE_DETAILS = /\b(?:\d{3,4}p|web[ -]?dl|webrip|blu-?ray|hdtv|dvdrip|x26[45]|h 26[45]|hevc|proper|repack)\b.*$/i;

/**
 * The episode title. Imported files have no metadata, so use the text after
 * the episode marker in the file name, without release details.
 */
function episodeTitle(episode: SeriesEpisode): string {
  if (episode.episode?.title) return episode.episode.title;
  const name = episode.fileName ?? episode.title;
  if (episode.episodeNumber === undefined) return name;
  const after = /S\d+E\d+(.*)$/i.exec(name)?.[1] ?? "";
  const title = after.replace(/[._]+/g, " ").replace(RELEASE_DETAILS, "").replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, "");
  return title || `Episode ${episode.episodeNumber}`;
}

function seasonLabel(season: number | undefined): string {
  if (season === undefined) return "Other files";
  return season === 0 ? "Specials" : `Season ${season}`;
}

function Season({ season, episodes, current, onWatch }: {
  season: number | undefined; episodes: readonly SeriesEpisode[]; current: string; onWatch: (fileId: string) => void;
}) {
  const headingId = useId();
  const watchedCount = episodes.filter((episode) => episode.watched).length;
  return (
    <section className="tantalar-media-season" aria-labelledby={headingId}>
      <div className="tantalar-media-season__header">
        <h3 id={headingId} className="tantalar-media-season__title">{seasonLabel(season)}</h3>
        <span className="tantalar-media-season__count">{episodes.length} {season === undefined ? (episodes.length === 1 ? "file" : "files") : episodes.length === 1 ? "episode" : "episodes"}{watchedCount ? ` · ${watchedCount} watched` : ""}</span>
      </div>
      <ol>
        {episodes.map((episode) => {
          const key = episodeKey(episode);
          const title = episodeTitle(episode);
          const selected = episode.fileId === current;
          const codec = codecLabel(episode.videoCodec);
          return (
            <li key={episode.fileId} aria-current={selected ? "true" : undefined} className="tantalar-media-episode-row">
              <button type="button" className="tantalar-media-episode" data-watch={episode.fileId} onClick={() => onWatch(episode.fileId)}
                aria-label={`Play ${key ? `${key} ` : ""}${title}`}>
                <span className="tantalar-media-episode__still">
                  <MediaArtwork src={episode.episode?.artworkUrl ?? episode.backdropUrl} title={title} variant="backdrop" />
                </span>
                <span className="tantalar-media-episode__copy">
                  {key || selected || episode.watched ? (
                    <span className="tantalar-media-episode__key">
                      {[key, selected ? "Selected" : null].filter(Boolean).join(" · ")}
                      {episode.watched ? <span className="tantalar-media-episode__watched">{key || selected ? " · " : ""}Watched</span> : null}
                    </span>
                  ) : null}
                  <span className="tantalar-media-episode__title">{title}</span>
                  {episode.episode?.runtimeMinutes || codec || episode.bluRayRemux ? <span className="tantalar-media-episode__meta">{episode.episode?.runtimeMinutes ? `${episode.episode.runtimeMinutes} min ` : ""}<CodecTag quiet value={episode.videoCodec} /> <RemuxTag quiet value={episode.bluRayRemux} /></span> : null}
                </span>
              </button>
              <WatchedToggle item={episode} label={`${key ? `${key} ` : ""}${title}`} size={16} />
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function useSeriesEpisodes(item: LibraryItem | null) {
  return useQuery({
    queryKey: ["library", "series-episodes", item?.fileId],
    queryFn: ({ signal }) => api.seriesEpisodes(item!.fileId, signal),
    enabled: item?.kind === "series",
  });
}

export function EpisodeList({ item, onWatch }: { item: LibraryItem; onWatch: (fileId: string) => void }) {
  const headingId = useId();
  const files = useSeriesEpisodes(item);
  const seasons = useMemo(() => {
    const bySeason = new Map<number | undefined, SeriesEpisode[]>();
    for (const episode of files.data?.items ?? []) {
      const list = bySeason.get(episode.seasonNumber) ?? [];
      list.push(episode);
      bySeason.set(episode.seasonNumber, list);
    }
    return [...bySeason.entries()];
  }, [files.data]);
  const currentSeason = seasons.find(([, episodes]) => episodes.some((episode) => episode.fileId === item.fileId))?.[0];
  // The season belongs to this visit of the page, so it is still open after the player closes.
  const [picked, setPicked] = useState<string | null>(() => window.history.state?.season ?? null);
  const pick = (season: string | null) => { setPicked(season); patchHistoryState({ season }); };
  if (item.kind !== "series") return null;
  if (files.isError) return <p role="alert">Could not load episodes. <button type="button" onClick={() => void files.refetch()}>Try again</button></p>;
  if (files.isPending) return <p role="status">Loading episodes…</p>;
  if (!files.data.items.length) return null;
  const valueOf = (season: number | undefined) => season === undefined ? "other" : String(season);
  const selected = seasons.some(([season]) => valueOf(season) === picked) ? picked : valueOf(currentSeason ?? seasons[0]![0]);
  return (
    <section className="tantalar-title__episodes" aria-labelledby={headingId}>
      <h2 id={headingId}>{seasons.length > 1 ? "Seasons and episodes" : "Episodes"}</h2>
      {seasons.length > 1 ? (
        <Tabs value={selected} onChange={pick} keepMounted={false} className="tantalar-media-seasons">
          <Tabs.List aria-label="Seasons">
            {seasons.map(([season]) => <Tabs.Tab key={valueOf(season)} value={valueOf(season)}>{seasonLabel(season)}</Tabs.Tab>)}
          </Tabs.List>
          {seasons.map(([season, episodes]) => (
            <Tabs.Panel key={valueOf(season)} value={valueOf(season)}>
              <Season season={season} episodes={episodes} current={item.fileId} onWatch={onWatch} />
            </Tabs.Panel>
          ))}
        </Tabs>
      ) : seasons.map(([season, episodes]) => (
        <Season key={valueOf(season)} season={season} episodes={episodes} current={item.fileId} onWatch={onWatch} />
      ))}
    </section>
  );
}
