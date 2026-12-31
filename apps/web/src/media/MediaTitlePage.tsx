/**
 * The Media title page (`#/title/<fileId>`): the backdrop, Play or Resume
 * with progress, Favourite, the Edit menu, provider facts, cast and crew,
 * seasons and episodes for series, and close matches from the library.
 * Cards seed the title; a direct link loads it from the library.
 */
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionIcon, Button, Menu } from "@mantine/core";
import { IconChevronDown, IconChevronLeft, IconHeart, IconHeartFill, IconPlayFill } from "symbols-react";
import { api, type LibraryItem, type RelatedItem } from "../api";
import { CodecTag, distinctCodecs, titleCodecs, versionDetail } from "../components/CodecTag";
import { RemuxTag } from "../components/RemuxTag";
import { MediaArtwork, movieSummary } from "../components/MovieMetadata";
import { VersionBadge } from "../components/VersionBadge";
import { codecLabel, metadataLabel } from "../state-label";
import { EpisodeList, useSeriesEpisodes } from "./EpisodeList";
import { kindLabel } from "./items";
import { MediaCardMenu } from "./MediaCardMenu";
import { favouriteKey } from "./lists";
import { useMediaLists } from "./MediaLists";
import { WatchedToggle } from "./watched";
import { namesCodec, playbackCapabilities, remuxVersion } from "../player/versions";
import { leaveTitle, openTitle, titleHref, titleQueryKey, titleReturn } from "./title-link";
import { CastRail, personHref } from "./people";
import "./title-page.css";

function useTitle(fileId: string) {
  return useQuery({
    queryKey: titleQueryKey(fileId),
    queryFn: async ({ signal }) => (await api.lookupLibrary({ files: [fileId] }, signal)).items.find((item) => item.fileId === fileId) ?? null,
    staleTime: 60_000,
  });
}

/** Provider dates are `YYYY-MM-DD`; show them in the reader's locale without a time zone shift. */
function formatDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(undefined, { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function externalLinks(item: LibraryItem): { label: string; href: string }[] {
  const ids = item.metadataSnapshot?.externalIds ?? {};
  const links: { label: string; href: string }[] = [];
  if (ids.imdb && /^tt\d+$/.test(ids.imdb)) links.push({ label: "IMDb", href: `https://www.imdb.com/title/${ids.imdb}/` });
  if (ids.tmdb && /^\d+$/.test(ids.tmdb)) links.push({ label: "TMDB", href: `https://www.themoviedb.org/${item.kind === "series" ? "tv" : "movie"}/${ids.tmdb}` });
  return links;
}

function Section({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className={`tantalar-title__section${className ? ` ${className}` : ""}`} aria-labelledby={id}>
      <h2 id={id} className="tantalar-title__section-title">{title}</h2>
      {children}
    </section>
  );
}

function FavouriteButton({ item }: { item: LibraryItem }) {
  const lists = useMediaLists();
  if (!lists || lists.status === "error") return null;
  const favourite = lists.isFavourite(item);
  return (
    <ActionIcon variant="default" radius="xl" className="tantalar-title__icon-button tantalar-title__favourite"
      aria-label={`Favourite ${item.title}`} title={favourite ? "Remove from Favourites" : "Add to Favourites"}
      aria-pressed={favourite} disabled={lists.status !== "ready"} onClick={() => lists.toggleFavourite(item)}>
      <span className="tantalar-title__swap" aria-hidden="true">
        <IconHeart data-on={!favourite} width={18} height={18} fill="currentColor" />
        <IconHeartFill data-on={favourite} width={18} height={18} fill="currentColor" />
      </span>
    </ActionIcon>
  );
}

function useVersions(item: LibraryItem) {
  return useQuery({
    queryKey: ["library", "versions", item.fileId],
    queryFn: ({ signal }) => api.versions(item.fileId, signal),
    staleTime: 60_000,
  });
}

/** The video codecs of this film or episode, Blu-ray Remux when a file has that label, and HDR when one of its files has an HDR picture. */
function PictureTags({ item }: { item: LibraryItem }) {
  const { data } = useVersions(item);
  const codecs = distinctCodecs([...titleCodecs(item), ...data?.versions.map((version) => version.videoCodec) ?? []]);
  return <>
    {codecs.map((codec) => <Fragment key={codec}> <CodecTag value={codec} /></Fragment>)}
    {item.bluRayRemux || data?.versions.some(remuxVersion) ? <> <RemuxTag value /></> : null}
    {data?.versions.some((version) => version.hdr) ? <> <span className="tantalar-metadata-tag">HDR</span></> : null}
  </>;
}

/** The files of a film that has more than one. Each entry starts its own file, and the player's address keeps that choice. */
function VersionsMenu({ item }: { item: LibraryItem }) {
  const { data } = useVersions(item);
  if (!data || data.versions.length < 2) return null;
  return (
    <Menu position="bottom-start" shadow="md" width={288} withinPortal>
      <Menu.Target>
        <Button variant="default" size="md" className="tantalar-title__versions" aria-label={`Versions of ${item.title}`}
          rightSection={<IconChevronDown width={12} height={12} fill="currentColor" aria-hidden="true" />}>
          Versions
        </Button>
      </Menu.Target>
      <Menu.Dropdown className="tantalar-media-menu" aria-label={`Versions of ${item.title}`}>
        <Menu.Label>Play version</Menu.Label>
        {data.versions.map((version) => (
          <Menu.Item key={version.id} component="a" href={`#/watch/${encodeURIComponent(item.fileId)}?version=${encodeURIComponent(version.id)}`}
            leftSection={<IconPlayFill width={14} height={14} fill="currentColor" aria-hidden="true" />}>
            {version.profileName} · {version.quality}{codecLabel(version.videoCodec) && !namesCodec(version) ? <> <CodecTag value={version.videoCodec} /></> : null}{remuxVersion(version) ? <> <RemuxTag value /></> : null}{version.hdr && !version.detail ? <> <span className="tantalar-metadata-tag">HDR</span></> : null}
            {version.detail ? <> <span className="tantalar-title__version-detail">{versionDetail(version.detail)}</span></> : null}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

function Facts({ item }: { item: LibraryItem }) {
  const snapshot = item.metadataSnapshot;
  const series = item.kind === "series";
  const rows: [string, ReactNode][] = [];
  if (snapshot?.genres.length) rows.push(["Genres", snapshot.genres.join(", ")]);
  if (snapshot?.releaseDate) rows.push([series ? "First aired" : "Release date", <time dateTime={snapshot.releaseDate}>{formatDate(snapshot.releaseDate)}</time>]);
  if (series && snapshot?.lastAirDate) rows.push(["Last aired", <time dateTime={snapshot.lastAirDate}>{formatDate(snapshot.lastAirDate)}</time>]);
  if (snapshot?.status) rows.push(["Status", metadataLabel("state", snapshot.status)]);
  if (snapshot?.rating != null && snapshot.voteCount > 0) rows.push(["Rating", `${snapshot.rating.toFixed(1)}/10 (${snapshot.voteCount.toLocaleString()} votes)`]);
  if (snapshot?.originalLanguage) rows.push(["Language", languageName(snapshot.originalLanguage)]);
  if (snapshot?.originalTitle && snapshot.originalTitle !== item.title) rows.push(["Original title", snapshot.originalTitle]);
  if (item.qualityProfile) rows.push(["Quality", metadataLabel("quality", item.qualityProfile)]);
  const links = externalLinks(item);
  if (!rows.length && !links.length) return null;
  return (
    <Section title="About" className="tantalar-title__facts">
      {rows.length ? (
        <dl>
          {rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      ) : null}
      {links.length ? (
        <p className="tantalar-title__links">
          {links.map((link) => (
            <a key={link.label} href={link.href} target="_blank" rel="noopener noreferrer" aria-label={`${link.label} page for ${item.title} (opens in a new tab)`}>{link.label}</a>
          ))}
        </p>
      ) : null}
    </Section>
  );
}

function CastAndCrew({ item }: { item: LibraryItem }) {
  // A direct link can open an imported episode without metadata. Reuse the
  // authorized episode list to find the same credits as the series card.
  const episodes = useSeriesEpisodes(item);
  const source = item.metadataSnapshot ? item : episodes.data?.items.find(entry => entry.metadataSnapshot) ?? item;
  const actors = source.metadataSnapshot?.actors ?? [];
  const directors = source.metadataSnapshot?.directors ?? [];
  if (!actors.length && !directors.length) return null;
  return (
    <Section title="Cast and crew" className="tantalar-title__people">
      {directors.length ? (
        <p className="tantalar-title__crew">
          <span>{directors.length === 1 ? "Director" : "Directors"}</span>{" "}
          {directors.map((name, index) => (
            <Fragment key={name}>{index ? ", " : null}<a href={personHref(name)}>{name}</a></Fragment>
          ))}
        </p>
      ) : null}
      {actors.length ? <CastRail fileId={source.metadataFileId ?? source.fileId} names={actors} label="Cast" /> : null}
    </Section>
  );
}

const listNames = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** What a suggestion has in common with the open title, for example "Shares Thriller and Horror". */
function relatedReason({ genres, directors, cast }: RelatedItem["relatedBy"]): string {
  const directed = directors.length ? [`${directors.length === 1 ? "director" : "directors"} ${listNames.format(directors)}`] : [];
  return `Shares ${listNames.format([...genres, ...directed, ...cast])}`;
}

/** Close matches from this account's library. The server ranks them and names the reason for each one. */
function Related({ item }: { item: LibraryItem }) {
  const client = useQueryClient();
  const related = useQuery({
    queryKey: ["library", "related", item.fileId],
    queryFn: ({ signal }) => api.related(item.fileId, signal),
    staleTime: 60_000,
  });
  if (related.isPending) return null;
  if (related.isError) {
    return (
      <Section title="More like this" className="tantalar-title__related">
        <p className="tantalar-title__note" role="status">
          Related titles could not load. <Button variant="subtle" size="compact-sm" onClick={() => void related.refetch()}>Try again</Button>
        </p>
      </Section>
    );
  }
  // Older servers can ignore relatedTo and return an ordinary library page.
  const titles = related.data.items.filter(entry => entry.relatedBy);
  if (!titles.length) return null;
  return (
    <Section title="More like this" className="tantalar-title__related">
      <ul className="tantalar-title__rail">
        {titles.map((entry) => {
          const trigger = `related:${entry.fileId}`;
          const year = entry.year ?? entry.metadataSnapshot?.year;
          return (
            <li key={entry.fileId}>
              <a className="tantalar-title__related-card" href={titleHref(entry.fileId)} data-title-trigger={trigger}
                onClick={(event) => openTitle(client, entry, trigger, event)}>
                <MediaArtwork src={entry.artworkUrl} title={entry.title} />
                <span className="tantalar-title__related-name">{entry.title}</span>
                {year ? <span className="tantalar-title__related-meta tantalar-tabular">{year}</span> : null}
                <span className="tantalar-title__related-meta">{relatedReason(entry.relatedBy)}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

export function MediaTitlePage({ fileId, onWatch, onBack }: {
  fileId: string;
  onWatch: (fileId: string) => void;
  /** Used when no Media page opened this title, for example after a direct link. */
  onBack: () => void;
}) {
  const title = useTitle(fileId);
  const resume = useQuery({ queryKey: ["resume", fileId], queryFn: () => api.resumePoint(fileId), retry: false });
  const headingRef = useRef<HTMLHeadingElement>(null);
  const item = title.data ?? null;
  const episodes = useSeriesEpisodes(item).data?.items;
  useEffect(() => { if (item) headingRef.current?.focus({ preventScroll: true }); }, [item?.fileId]);

  // Once for each visit, so not a query: a refetch must not wake the disk again. Without an answer, Play waits for the disk itself.
  useEffect(() => {
    let left = false;
    void playbackCapabilities().then((capabilities) => left ? undefined : api.wakeTitle(fileId, capabilities)).catch(() => undefined);
    return () => { left = true; };
  }, [fileId]);

  // Read once: later history entries must not turn a direct link into a history Back.
  const [returnTo] = useState(() => titleReturn(fileId));
  const back = () => {
    leaveTitle(returnTo ?? `details:${fileId}`);
    if (returnTo) window.history.back();
    else onBack();
  };
  const backButton = (
    <Button variant="subtle" size="compact-md" className="tantalar-media-back" leftSection={<IconChevronLeft aria-hidden="true" />} onClick={back}>
      Back
    </Button>
  );

  if (title.isPending) {
    return <div className="tantalar-title" data-testid="title-page">{backButton}<div className="tantalar-media-loading" role="status" aria-busy="true">Loading title…</div></div>;
  }
  if (title.isError || !item) {
    return (
      <div className="tantalar-title" data-testid="title-page">
        {backButton}
        <div className="tantalar-media-empty" role={title.isError ? "alert" : "status"}>
          <p>{title.isError ? `This title could not load. ${(title.error as Error).message}` : "This title is no longer in your library."}</p>
          {title.isError ? <Button variant="default" onClick={() => void title.refetch()}>Retry</Button> : null}
        </div>
      </div>
    );
  }

  const snapshot = item.metadataSnapshot;
  const point = resume.data?.resumePoint;
  const resumable = point && point.positionMs > 1000 && point.durationMs > 0 && point.positionMs < point.durationMs * 0.95;
  const minutesLeft = resumable ? Math.max(1, Math.round((point.durationMs - point.positionMs) / 60_000)) : null;
  const progress = resumable ? Math.round((point.positionMs / point.durationMs) * 100) : 0;
  const action = resumable ? "Resume" : "Play";
  const overview = (item.episode?.overview ?? item.overview ?? snapshot?.overview) || null;
  // A show can be saved in Favourites under any of its episodes.
  const saved = episodes ? { ...item, savedAs: episodes.flatMap((episode) => [episode.fileId, favouriteKey(episode)]) } : item;
  return (
    <article className="tantalar-title" data-testid="title-page" data-kind={item.kind} aria-labelledby={`title-${item.fileId}`}>
      <div className="tantalar-title__hero">
        <MediaArtwork src={item.episode?.artworkUrl ?? item.backdropUrl} title={item.title} variant="backdrop" />
        <div className="tantalar-title__bar">{backButton}</div>
        <div className="tantalar-title__heading">
          <div className="tantalar-title__poster">
            <MediaArtwork src={item.artworkUrl} title={item.title} />
          </div>
          <div className="tantalar-title__titles">
            <span className="tantalar-title__kind">{kindLabel(item)}</span>
            <h1 id={`title-${item.fileId}`} ref={headingRef} tabIndex={-1} className="tantalar-title__name">{item.title}</h1>
            {item.episode ? <p className="tantalar-title__episode">{item.episode.episodeKey} · {item.episode.title}</p> : null}
            <p className="tantalar-title__meta tantalar-tabular">{movieSummary(item)}{snapshot?.certification ? ` · ${snapshot.certification}` : ""}{item.kind === "movie" && item.watched ? " · Watched" : ""}{item.kind === "movie" || item.episode ? <PictureTags item={item} /> : null}</p>
            <div className="tantalar-title__actions">
              <Button size="md" className="tantalar-media-button--light" leftSection={<IconPlayFill fill="currentColor" width={14} height={14} aria-hidden="true" />}
                data-watch={item.fileId} aria-label={`${action} ${item.title}`} onClick={() => onWatch(item.fileId)}>
                {action}
              </Button>
              <FavouriteButton item={saved} />
              {item.kind === "movie" ? <WatchedToggle item={item} label={item.title} className="tantalar-title__icon-button" /> : null}
              <MediaCardMenu item={saved} details={false} seriesGroup={item.kind === "series"} className="tantalar-title__icon-button tantalar-title__menu" />
              <VersionBadge {...item} />
              {item.kind === "movie" ? <VersionsMenu item={item} /> : null}
            </div>
            {minutesLeft ? (
              <div className="tantalar-title__progress">
                <span className="tantalar-title__progress-track" role="progressbar" aria-label="Watched" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
                  <span style={{ inlineSize: `${progress}%` }} />
                </span>
                <span className="tantalar-title__left tantalar-tabular">{minutesLeft} min left</span>
              </div>
            ) : null}
            {snapshot?.tagline ? <p className="tantalar-title__tagline">{snapshot.tagline}</p> : null}
            <p className="tantalar-title__overview">{overview ?? "No overview yet."}</p>
          </div>
        </div>
      </div>
      <div className="tantalar-title__body">
        <div className="tantalar-title__main">
          <EpisodeList item={item} onWatch={onWatch} />
          <CastAndCrew item={item} />
        </div>
        <Facts item={item} />
      </div>
      <Related item={item} />
    </article>
  );
}
