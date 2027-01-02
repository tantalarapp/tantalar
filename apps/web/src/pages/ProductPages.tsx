import { episodeDate } from "../date";
import { codecColumn, codecFilter, titleCodecs } from "../components/CodecTag";
import { remuxColumn, remuxFilter } from "../components/RemuxTag";
import { VersionBadge } from "../components/VersionBadge";
/**
 * Media pages: Home (a featured title, continue watching and poster
 * shelves), the Movies / Series explorer and the Upcoming
 * calendar. Every view has loading, empty and error states. Styling reads
 * `--tantalar-*` tokens and the Media glass level from media/media.css.
 */
import type { ColumnDef } from "@tanstack/react-table";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Skeleton, Stack, Text, Title } from "@mantine/core";
import { IconChevronRight, IconFilm, IconInfoCircle, IconPauseFill, IconPlayFill, IconTv } from "symbols-react";
import { api, type ApiError, type BrowseResult, type ContinueWatchingEntry, type DiscoveryShelf, type LibraryItem, type UpcomingRelease } from "../api";
import { MediaArtwork, movieSummary, mediaLabelColumns, mediaLabelFilters } from "../components/MovieMetadata";
import { MediaCardMenu } from "../media/MediaCardMenu";
import { PosterActions } from "../media/PosterActions";
import { useCardHighlight } from "../media/card-highlight";
import { openTitle, titleHref, useTitleReturnFocus } from "../media/title-link";
import { kindLabel, landscapeArt, pickFeaturedSlides, progressOf, type FeaturedSlide } from "../media/items";
import { AlphabetIndex, initialPhrase } from "../media/AlphabetIndex";
import { firstVisibleRow, PAGE_SIZE, useSentinel, useWindowedPages } from "../media/continuous";
import { chunks, useLookups } from "../media/lookups";
import { WATCHED_FILTER } from "../media/watched";
import "../media/media.css";
import "../media/media-home.css";

export function LoadState({ label = "Loading…" }: { label?: string }) {
  return (
    <div aria-busy="true" role="status" className="tantalar-media-loading">
      {label}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Alert role="alert" color="red" title="Something went wrong" className="tantalar-media-error">
      <Group>
        <Text size="sm" c="var(--tantalar-color-text-dimmed)">{message}</Text>
        <Button variant="light" onClick={onRetry}>Retry</Button>
      </Group>
    </Alert>
  );
}

function subtitleFor(item?: LibraryItem): string {
  if (!item) return "Series episode";
  if (item.episode) return `${item.episode.episodeKey} · ${item.episode.title}`;
  return item.kind === "movie" ? movieSummary(item) : "Series";
}

/** Open a title page from a card, a hero or a row, and seed its data. */
function useOpenTitle() {
  const client = useQueryClient();
  return useCallback((event: MouseEvent, item: LibraryItem, trigger: string) => openTitle(client, item, trigger, event), [client]);
}

/** One quiet line under a poster. Unknown year or runtime is left out, not spelled out. */
function cardMeta(item: LibraryItem): string {
  if (item.kind === "movie") {
    const year = item.year ?? item.metadataSnapshot?.year;
    const runtime = item.metadataSnapshot?.runtimeMinutes;
    return [year, runtime ? `${runtime} min` : null].filter(Boolean).join(" · ") || "Film";
  }
  if (item.episode) return [item.episode.episodeKey, episodeDate(item.episode.airDate)].filter(Boolean).join(" · ");
  if (item.episodeCount) return item.episodeCount === 1 ? "Series · 1 episode" : `Series · ${item.episodeCount.toLocaleString()} episodes`;
  return "Series";
}

export function PosterCard({ item, testId, onPlay }: {
  item: LibraryItem; testId: string; onPlay: () => void;
}) {
  const open = useOpenTitle();
  const trigger = `card:${item.fileId}`;
  const highlight = useCardHighlight();
  return (
    <article className="tantalar-media-card" data-shape="poster" {...highlight}>
      <a href={titleHref(item.fileId)} data-testid={testId} data-title-trigger={trigger} onClick={(event) => open(event, item, trigger)}
        aria-label={`Details for ${item.title}`} className="tantalar-media-card__open">
        <span className="tantalar-media-card__art">
          <MediaArtwork src={item.artworkUrl} title={item.title} />
        </span>
        <span className="tantalar-media-card__title">{item.title}</span>
        <span className="tantalar-media-card__meta">{cardMeta(item)}</span>
      </a>
      <PosterActions item={item} onPlay={onPlay} />
      <MediaCardMenu item={item} className="tantalar-media-card__menu" />
    </article>
  );
}

function ContinueCard({ entry, item, onOpen }: {
  entry: ContinueWatchingEntry; item?: LibraryItem; onOpen: () => void;
}) {
  const title = item?.title ?? entry.fileId;
  const art = landscapeArt(item);
  const next = entry.nextEpisode;
  const airDate = episodeDate(item?.episode?.airDate);
  const { pct, minutesLeft } = progressOf(entry);
  const highlight = useCardHighlight();
  const open = useOpenTitle();
  const trigger = `continue:${entry.fileId}`;
  const copy = <>
    <span className="tantalar-media-card__title">{title}</span>
    <span className="tantalar-media-card__meta">{next && !item?.episode ? next : subtitleFor(item)}</span>
    {airDate ? <span className="tantalar-media-card__meta">{airDate}</span> : null}
    <span className="tantalar-media-card__meta tantalar-tabular">
      {next ? "Next episode" : `${Math.round(pct)}% watched${minutesLeft ? ` · ${minutesLeft} min left` : ""}`}
    </span>
  </>;
  return (
    <article className="tantalar-media-card" data-shape="landscape" {...highlight}>
      <button type="button" data-testid={`continue-${entry.fileId}`} data-watch={entry.fileId} onClick={onOpen}
        aria-label={next ? `Play next episode of ${title}, ${next}` : `Play ${title}`} className="tantalar-media-card__open">
        <span className="tantalar-media-card__art" data-from-poster={art.fromPoster || undefined}>
          <MediaArtwork src={art.src} title={title} variant="backdrop" />
          <span className="tantalar-media-card__play" aria-hidden="true"><IconPlayFill /><span>Play</span></span>
          {next ? null : <span className="tantalar-media-card__progress" aria-hidden="true"><span style={{ width: `${pct}%` }} /></span>}
        </span>
      </button>
      {item ? <a className="tantalar-media-card__open tantalar-media-card__details" href={titleHref(item.fileId)}
        data-title-trigger={trigger} onClick={event => open(event, item, trigger)}>{copy}</a> : <div className="tantalar-media-card__open tantalar-media-card__details">{copy}</div>}
      {item ? <PosterActions item={item} shape="landscape" /> : null}
      {item ? <MediaCardMenu item={item} continueWatching={entry} className="tantalar-media-card__menu" /> : null}
    </article>
  );
}

/** The way out of a shelf to its full page. */
function ShelfLink({ href, children }: { href: string; children: string }) {
  return (
    <Button component="a" href={href} variant="default" size="sm" className="tantalar-media-button--glass tantalar-media-shelf-link"
      rightSection={<IconChevronRight aria-hidden="true" width={14} height={14} />}>
      {children}
    </Button>
  );
}

function Shelf({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section className="tantalar-media-shelf" aria-labelledby={id}>
      <header className="tantalar-media-shelf__header">
        <Title order={2} id={id} className="tantalar-media-shelf__title">{title}</Title>
        {action}
      </header>
      {children}
    </section>
  );
}

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
function reveal(element: HTMLElement, keyframes: Keyframe[], duration: number) {
  if (typeof element.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  element.animate(keyframes, { duration, easing: EASE_OUT });
}

/** Time on each featured slide while the carousel advances by itself. */
export const FEATURED_INTERVAL_MS = 8000;

const prefersReducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/**
 * Calls `onAdvance` after `ms` of running time on one slide. A hold (hover,
 * focus, a hidden tab) keeps the time already spent, so the slide does not
 * restart its full interval when the hold ends. A new slide starts again.
 */
function useAutoAdvance({ running, slide, ms, onAdvance }: {
  running: boolean; slide: number; ms: number; onAdvance: () => void;
}) {
  const remaining = useRef(ms);
  const shown = useRef(slide);
  const advance = useRef(onAdvance);
  advance.current = onAdvance;
  useEffect(() => {
    if (shown.current !== slide) { shown.current = slide; remaining.current = ms; }
    if (!running) return;
    const started = Date.now();
    const timer = window.setTimeout(() => { remaining.current = ms; advance.current(); }, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - started));
    };
  }, [running, slide, ms]);
}

/** True while the page is in a background tab. */
function usePageHidden() {
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.visibilityState === "hidden");
  useEffect(() => {
    const update = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return hidden;
}

/**
 * One dash per slide, then a pause control. The carousel advances every
 * eight seconds. It holds while the pointer is over it, while it has focus and
 * while the tab is hidden. Pause stops it until the viewer starts it again.
 * Reduced motion starts paused. The dashes take one tab stop; arrow keys,
 * Home and End move the selection and the focus together. The current dash
 * fills while the slide waits, and pauses with it.
 */
function CarouselControls({ slides, active, onSelect, playing, holding, onTogglePlaying }: {
  slides: readonly FeaturedSlide[]; active: number; onSelect: (index: number) => void;
  playing: boolean; holding: boolean; onTogglePlaying: () => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = slides.length - 1;
    const next = { ArrowLeft: active === 0 ? last : active - 1, ArrowRight: active === last ? 0 : active + 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onSelect(next);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };
  return (
    <div className="tantalar-featured__controls" data-playing={playing || undefined} data-holding={holding || undefined}>
      <div className="tantalar-featured__dots" role="group" aria-label="Featured titles" onKeyDown={onKeyDown}>
        {slides.map((slide, index) => (
          <button key={slide.item.fileId} type="button" className="tantalar-featured__dot" tabIndex={index === active ? 0 : -1}
            aria-label={`Show ${slide.item.title}`} aria-current={index === active ? "true" : undefined} onClick={() => onSelect(index)}>
            <span aria-hidden="true">
              {playing && index === active ? <span key={active} className="tantalar-featured__fill"
                style={{ animationDuration: `${FEATURED_INTERVAL_MS}ms` }} /> : null}
            </span>
          </button>
        ))}
      </div>
      <button type="button" className="tantalar-featured__toggle" onClick={onTogglePlaying}
        aria-label={playing ? "Pause featured titles" : "Play featured titles"} title={playing ? "Pause" : "Play"}>
        {playing ? <IconPauseFill aria-hidden="true" /> : <IconPlayFill aria-hidden="true" />}
      </button>
    </div>
  );
}

function FeaturedHero({ item, resume, onWatch, slides, active = 0, onSelect }: {
  item: LibraryItem; resume?: ContinueWatchingEntry; onWatch: (fileId: string, anyVersion?: boolean) => void;
  /** Two or more slides turn the hero into a carousel. */
  slides?: readonly FeaturedSlide[]; active?: number; onSelect?: (index: number) => void;
}) {
  const open = useOpenTitle();
  const titleId = useId();
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const carousel = slides && slides.length > 1 && onSelect ? { slides, onSelect } : null;
  // Pause is the viewer's choice. Hover and focus are short holds.
  const [playing, setPlaying] = useState(() => !prefersReducedMotion());
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const hidden = usePageHidden();
  // Focus that follows a press (a click on a dash) does not hold the carousel. Keyboard focus does.
  const pressed = useRef(false);
  const holding = hovered || focused || hidden;
  useAutoAdvance({
    running: carousel !== null && playing && !holding, slide: active, ms: FEATURED_INTERVAL_MS,
    onAdvance: () => carousel?.onSelect((active + 1) % carousel.slides.length),
  });
  // Fade the new slide in. The first render and reduced motion stay still.
  const slideRef = useRef<HTMLDivElement>(null);
  const shown = useRef(item.fileId);
  const changed = useRef(false);
  useEffect(() => {
    if (shown.current === item.fileId) return;
    shown.current = item.fileId;
    changed.current = true;
    if (slideRef.current) reveal(slideRef.current, [{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], 240);
  }, [item.fileId]);
  const [failedBackdrop, setFailedBackdrop] = useState<string>();
  const [failedPoster, setFailedPoster] = useState<string>();
  const backdrop = item.backdropUrl !== failedBackdrop ? item.backdropUrl : undefined;
  const poster = item.artworkUrl !== failedPoster ? item.artworkUrl : undefined;
  const art = backdrop ? "backdrop" : poster ? "poster" : "none";
  const progress = resume && !resume.nextEpisode ? progressOf(resume) : null;
  const overview = item.episode?.overview ?? item.overview ?? item.metadataSnapshot?.overview;
  const meta = [kindLabel(item), item.kind === "movie" ? movieSummary(item) : item.episode?.episodeKey ?? resume?.nextEpisode, episodeDate(item.episode?.airDate), item.metadataSnapshot?.certification]
    .filter(Boolean).join(" · ");
  // Touch swipes move the carousel. Mouse, pen and keyboard use the dashes.
  const onPointerDown = (event: PointerEvent) => {
    pressed.current = true;
    swipe.current = event.pointerType === "touch" ? { x: event.clientX, y: event.clientY } : null;
  };
  const onPointerUp = (event: PointerEvent) => {
    pressed.current = false;
    const start = swipe.current;
    swipe.current = null;
    if (!carousel || !start) return;
    const dx = event.clientX - start.x;
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(event.clientY - start.y)) return;
    carousel.onSelect((active + (dx < 0 ? 1 : -1) + carousel.slides.length) % carousel.slides.length);
  };
  const slideLabel = carousel ? `${active + 1} of ${carousel.slides.length}` : undefined;
  return (
    <section className="tantalar-media-hero" data-art={art} data-carousel={carousel ? "true" : undefined}
      {...(carousel ? { "aria-roledescription": "carousel", "aria-label": "Featured" } : { "aria-labelledby": titleId })}
      onPointerDown={carousel ? onPointerDown : undefined} onPointerUp={carousel ? onPointerUp : undefined}
      onPointerCancel={carousel ? () => { swipe.current = null; } : undefined}
      onPointerEnter={carousel ? (event) => { if (event.pointerType === "mouse") setHovered(true); } : undefined}
      onPointerLeave={carousel ? () => setHovered(false) : undefined}
      onFocus={carousel ? () => { if (!pressed.current) setFocused(true); pressed.current = false; } : undefined}
      onBlur={carousel ? (event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); } : undefined}>
      {art !== "none" ? (
        <img className="tantalar-media-hero__image" src={backdrop ?? poster} alt="" decoding="async"
          onLoad={(event) => { if (changed.current) reveal(event.currentTarget, [{ opacity: 0.5 }, { opacity: 1 }], 320); }}
          onError={() => backdrop ? setFailedBackdrop(backdrop) : setFailedPoster(poster)} />
      ) : null}
      <div className="tantalar-media-hero__content">
        {/* A moving carousel stays quiet; a held or paused one announces changes. */}
        <div ref={slideRef} className="tantalar-featured__slide" aria-live={carousel ? (playing && !holding ? "off" : "polite") : undefined}
          {...(carousel ? { role: "group", "aria-roledescription": "slide", "aria-label": slideLabel } : {})}>
          <p className="tantalar-media-hero__meta tantalar-tabular">{meta}</p>
          <h2 id={titleId} className="tantalar-media-hero__title">{item.title}</h2>
          {item.episode ? <p className="tantalar-media-hero__episode">{item.episode.title}</p> : null}
          {overview ? <p className="tantalar-media-hero__overview">{overview}</p> : null}
          <div className="tantalar-media-hero__actions">
            <Button size="md" className="tantalar-media-button--light" leftSection={<IconPlayFill fill="currentColor" width={14} height={14} aria-hidden="true" />}
              data-watch={item.fileId} aria-label={`${progress ? "Resume" : "Play"} ${item.title}`} onClick={() => resume ? onWatch(item.fileId) : onWatch(item.fileId, true)}>
              {progress ? "Resume" : "Play"}
            </Button>
            <Button size="md" variant="default" className="tantalar-media-button--glass" leftSection={<IconInfoCircle fill="currentColor" width={16} height={16} aria-hidden="true" />}
              component="a" href={titleHref(item.fileId)} data-title-trigger={`hero:${item.fileId}`}
              aria-label={`More about ${item.title}`} onClick={(event) => open(event, item, `hero:${item.fileId}`)}>
              Details
            </Button>
            {progress?.minutesLeft ? (
              <span className="tantalar-media-hero__progress tantalar-tabular">
                <span className="tantalar-media-hero__bar" aria-hidden="true"><span style={{ width: `${progress.pct}%` }} /></span>
                {progress.minutesLeft} min left
              </span>
            ) : null}
          </div>
        </div>
        {carousel ? <CarouselControls slides={carousel.slides} active={active} onSelect={carousel.onSelect}
          playing={playing} holding={holding} onTogglePlaying={() => setPlaying((value) => !value)} /> : null}
      </div>
      {art === "poster" ? (
        <div className="tantalar-media-hero__poster" aria-hidden="true"><img src={poster} alt="" onError={() => setFailedPoster(poster)} /></div>
      ) : null}
    </section>
  );
}

/** A stalled library read can hit either the plugin deadline or the browser deadline. */
function homeTimedOut(error: ApiError) {
  return (error.status === 500 && error.message === "request call timed out for dev.tantalar.plugin.serving")
    || (error.status === 408 && error.code === "timeout");
}

// Retry only the Home read that timed out. The longer browser timeout gets one retry.
const homeRetry = {
  retry: (failures: number, error: ApiError) => homeTimedOut(error) && failures < (error.status === 408 ? 1 : 2),
  retryDelay: (attempt: number) => 500 * 2 ** attempt,
};

/** Bounded Home query. Library invalidations (prefix ["library"]) refresh it. */
function useHomeLibrary() {
  return useQuery({
    queryKey: ["library", "home"],
    queryFn: ({ signal }) => api.home(signal),
    ...homeRetry,
  });
}

// ---- Home -------------------------------------------------------------------

function HomeSkeleton() {
  return (
    <div className="tantalar-media-home" role="status" aria-busy="true" aria-label="Loading home…">
      <Skeleton className="tantalar-media-hero tantalar-media-hero--skeleton" radius={0} />
      <div className="tantalar-media-row">
        {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} radius="md" className="tantalar-media-skeleton-card" />)}
      </div>
    </div>
  );
}

export function HomePage({ onWatch }: { onWatch: (fileId: string, anyVersion?: boolean) => void }) {
  const q = useHomeLibrary();
  const [slideIndex, setSlideIndex] = useState(0);
  useTitleReturnFocus(q.isSuccess);

  if (q.isPending) return <HomeSkeleton />;
  if (q.isError) {
    const message = homeTimedOut(q.error) ? "The library took too long to respond. Try again in a moment." : q.error.message;
    return <ErrorState message={message} onRetry={() => void q.refetch()} />;
  }

  const items = q.data.items;
  const byId = new Map(items.map((i) => [i.fileId, i]));
  const slides = pickFeaturedSlides(items, q.data.continueWatching);
  const active = Math.min(slideIndex, Math.max(0, slides.length - 1));
  const featured = slides[active];
  const ambientArt = featured?.item.backdropUrl ?? featured?.item.artworkUrl;
  const empty = (q.data.total ?? items.length) === 0;

  return (
    <div className="tantalar-media-home" data-testid="home-page" data-featured={featured ? "true" : undefined}>
      <h1 className="tantalar-visually-hidden">Home</h1>
      {ambientArt ? (
        <div className="tantalar-media-ambient" aria-hidden="true"
          style={{ backgroundImage: `url(${JSON.stringify(ambientArt)})` }} />
      ) : null}
      {featured ? (
        <FeaturedHero item={featured.item} resume={featured.resume} onWatch={onWatch}
          slides={slides} active={active} onSelect={setSlideIndex} />
      ) : null}

      <div className="tantalar-media-home__shelves">
        {q.data.continueWatching.length > 0 ? (
          <Shelf title="Continue watching">
            <div className="tantalar-media-row" data-shape="landscape">
              {q.data.continueWatching.map((cw) => {
                const item = byId.get(cw.fileId);
                return (
                  <ContinueCard key={cw.fileId} entry={cw} item={item} onOpen={() => onWatch(cw.fileId)} />
                );
              })}
            </div>
          </Shelf>
        ) : null}

        {empty ? (
          <Shelf title="Your library">
            <div className="tantalar-media-empty">
              <IconFilm aria-hidden="true" />
              <Text size="sm">{q.data.noAccess ? "You do not have access to a library yet. Ask an administrator to give you access."
                : "Your library is empty. An administrator can add libraries in Control."}</Text>
            </div>
          </Shelf>
        ) : <DiscoveryShelves onWatch={onWatch} />}
      </div>
    </div>
  );
}

/**
 * Shelves after the hero: New in your library, Because you watched, Highly
 * rated, genres and themes. The server picks one card per title, so a show
 * never repeats once per episode. They load after the hero and Continue watching.
 */
function DiscoveryShelves({ onWatch }: { onWatch: (fileId: string, anyVersion?: boolean) => void }) {
  const q = useQuery({
    queryKey: ["library", "home", "discovery"],
    queryFn: ({ signal }) => api.homeDiscovery(signal),
    staleTime: 5 * 60_000,
    ...homeRetry,
  });
  if (q.isPending) {
    return (
      <div className="tantalar-media-shelf" role="status" aria-busy="true" aria-label="Loading shelves…">
        <Skeleton height={20} width="12rem" radius="sm" />
        <div className="tantalar-media-row">
          {Array.from({ length: 7 }, (_, index) => <Skeleton key={index} radius="md" className="tantalar-media-skeleton-card" />)}
        </div>
      </div>
    );
  }
  if (q.isError || !Array.isArray(q.data.shelves)) {
    return (
      <p className="tantalar-media-home__note" role="status">
        Shelves could not load. <Button variant="subtle" size="compact-sm" onClick={() => void q.refetch()}>Try again</Button>
      </p>
    );
  }
  const byId = new Map(q.data.items.map((item) => [item.fileId, item]));
  const shelves = q.data.shelves.map((shelf: DiscoveryShelf) => ({ ...shelf, items: shelf.fileIds.flatMap((id) => byId.get(id) ?? []) }))
    .filter((shelf) => shelf.items.length > 0);
  // Grouped counts from the discovery response. Without them the links carry no number.
  const totals = q.data.totals;
  const allLabel = (count: number | undefined, one: string, many: string) =>
    count === undefined ? `All ${many}` : `All ${count.toLocaleString()} ${count === 1 ? one : many}`;
  // The first shelf keeps the way out to the full Movies and Series pages.
  const browse = (
    <Group gap="xs" className="tantalar-media-shelf__links">
      {totals?.movie !== 0 ? <ShelfLink href="#/movies">{allLabel(totals?.movie, "movie", "movies")}</ShelfLink> : null}
      {totals?.series !== 0 ? <ShelfLink href="#/series">{allLabel(totals?.series, "series", "series")}</ShelfLink> : null}
    </Group>
  );
  return (
    <>
      {shelves.map((shelf, index) => (
        <Shelf key={shelf.id} title={shelf.title} action={index === 0 ? browse : undefined}>
          <div className="tantalar-media-row" data-shape="poster" data-testid={`home-shelf-${shelf.id}`}>
            {shelf.items.map((item) => (
              <PosterCard key={item.fileId} item={item} testId={`home-${shelf.id}-${item.fileId}`} onPlay={() => onWatch(item.fileId, true)} />
            ))}
          </div>
        </Shelf>
      ))}
    </>
  );
}

// ---- Catalog (Movies / Series) ------------------------------------

/** Search, filters, sort and the reading position survive a visit to a title page and back. */
const catalogQueries = new Map<string, ExplorerQuery>();
const catalogOffsets = new Map<string, { key: string; offset: number }>();
export function clearCatalogQueries() { catalogQueries.clear(); catalogOffsets.clear(); }

/** The initial whose first row is the last one at or before `offset`. */
function initialAt(initials: Readonly<Record<string, number>> | undefined, offset: number): string | null {
  let best: string | null = null;
  let bestOffset = -1;
  for (const [initial, first] of Object.entries(initials ?? {})) {
    if (first <= offset && first > bestOffset) { best = initial; bestOffset = first; }
  }
  return best;
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

export function CatalogPage({
  kindFilter,
  heading,
  onWatch,
}: {
  kindFilter: LibraryItem["kind"];
  heading: string;
  onWatch: (fileId: string) => void;
}) {
  const scope = kindFilter;
  const [query, setQueryState] = useState<ExplorerQuery>(() => catalogQueries.get(scope) ?? initialExplorerQuery);
  const setQuery = (next: ExplorerQuery) => { catalogQueries.set(scope, next); setQueryState(next); };
  const group = kindFilter === "series" ? "series" : undefined;
  const filters = useMemo(() => ({ ...query.filters, kind: kindFilter }), [query.filters, kindFilter]);
  const baseKey = ["library", "explorer", scope, query.search, query.sort, query.desc, filters];
  const resultKey = JSON.stringify(baseKey);
  const saved = catalogOffsets.get(scope);
  const pages = useWindowedPages<LibraryItem, BrowseResult>({
    baseKey,
    startOffset: saved?.key === resultKey ? saved.offset : 0,
    fetchPage: (page, signal) => api.browsePage({ ...query, filters, page, pageSize: PAGE_SIZE }, signal, group),
  });
  const open = useOpenTitle();
  useTitleReturnFocus(!pages.loading);

  // Letters mean something only in title order (the default).
  const titleOrder = query.sort === "" || query.sort === "title";
  const initials = pages.loading ? undefined : pages.latest?.index?.initials;
  const available = useMemo(() => titleOrder && initials ? new Set(Object.keys(initials)) : null, [titleOrder, initials]);
  const [current, setCurrent] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const { rootRef, firstIndex, items } = pages;
  /** The last letter jump. Until its row is at the top, the rows still on screen do not name the letter. */
  const selected = useRef<{ key: string; offset: number; landed: boolean } | null>(null);
  const failed = Boolean(pages.error);

  // A jump lands in the first render that holds its row: the pages hook has scrolled to it in the same commit.
  useLayoutEffect(() => {
    const target = selected.current;
    if (!target) return;
    if (target.key !== resultKey || failed) selected.current = null;
    else if (!target.landed && rootRef.current?.querySelector(`[data-index="${target.offset}"]`)) target.landed = true;
  });

  // Track the row at the top of the screen: it names the current letter and the place to return to.
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      if (pages.loading) return;
      const target = selected.current;
      // During a drag along the letters, a scroll can come before the render
      // that moves the rows. Until the jump lands, the jump names the letter.
      if (target && target.key === resultKey && !target.landed) return;
      const row = firstVisibleRow(rootRef.current, undefined, target?.key === resultKey ? target.offset : undefined);
      if (!row) return;
      const offset = Number(row.dataset.index);
      // Prefer a selected tile partway across a line only while it stays on top.
      // Scrolling back to the same line must follow its first visible title.
      if (target && target.offset !== offset) selected.current = null;
      catalogOffsets.set(scope, { key: resultKey, offset });
      setCurrent(titleOrder ? initialAt(initials, offset) : null);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => { window.removeEventListener("scroll", onScroll, { capture: true }); cancelAnimationFrame(frame); };
  }, [rootRef, scope, resultKey, titleOrder, initials, firstIndex, items.length, pages.loading, failed]);

  const jump = (initial: string) => {
    const offset = initials?.[initial];
    if (offset === undefined) return;
    selected.current = { key: resultKey, offset, landed: false };
    setCurrent(initial);
    setAnnouncement(`Showing titles starting with ${initialPhrase(initial)}`);
    pages.jumpTo(offset);
  };

  const revision = `${resultKey}:${firstIndex}:${items.length}`;
  const before = useSentinel(pages.loadBefore, pages.hasBefore && !pages.error, revision);
  const after = useSentinel(pages.loadAfter, pages.hasAfter && !pages.error, revision);

  const hasRemux = pages.latest?.facets?.bluRayRemux?.includes("true");
  const columns = useMemo<ColumnDef<LibraryItem, unknown>[]>(() => [
          { id: "title", header: "Title", accessorKey: "title", size: 320, cell: ({ row }) => <div>{row.original.title} <VersionBadge {...row.original} />{row.original.watched ? <Text span size="sm" c="dimmed" className="tantalar-media-watched-label"> · Watched</Text> : null}{row.original.episode ? <Text size="sm" c="dimmed" lineClamp={1}>{row.original.episode.episodeKey} · {row.original.episode.title}</Text> : row.original.episodeCount !== undefined ? <Text size="sm" c="dimmed" className="tantalar-tabular">{row.original.episodeCount} {row.original.episodeCount === 1 ? "episode" : "episodes"}</Text> : null}</div> },
          ...mediaLabelColumns<LibraryItem>(),
          codecColumn<LibraryItem>(titleCodecs),
          ...remuxColumn<LibraryItem>(hasRemux),
          { id: "kind", header: "Type", accessorKey: "kind", size: 110 },
          { id: "actions", header: "Actions", enableHiding: false, size: 220, cell: ({ row }) => <Group gap={4} className="tantalar-media-actions">
            <Button variant="default" className="tantalar-media-play" leftSection={<IconPlayFill fill="currentColor" width={12} height={12} aria-hidden="true" />} data-testid={`catalog-${row.original.fileId}`} data-watch={row.original.fileId} aria-label={`Play ${row.original.title}`} onClick={() => onWatch(row.original.fileId)}>Play</Button>
            <Button variant="subtle" component="a" href={titleHref(row.original.fileId)} data-title-trigger={`details:${row.original.fileId}`}
              aria-label={`Details for ${row.original.title}`} onClick={(event) => open(event, row.original, `details:${row.original.fileId}`)}>Details</Button>
            <MediaCardMenu item={row.original} />
          </Group> },
        ], [onWatch, open, hasRemux]);
  const artwork = useCallback((item: LibraryItem) => (
    // The Details and Play buttons are the keyboard and screen reader routes; the poster is a larger pointer target.
    <span className="tantalar-media-poster-frame">
      <a href={titleHref(item.fileId)} className="tantalar-media-poster-link" tabIndex={-1} aria-hidden="true"
        data-testid={`poster-${item.fileId}`} onClick={(event) => open(event, item, `details:${item.fileId}`)}>
        <MediaArtwork src={item.artworkUrl} title={item.title} />
      </a>
      <PosterActions item={item} shape="fill" playFocusable={false} onPlay={() => onWatch(item.fileId)} />
    </span>
  ), [onWatch, open]);
  const total = pages.total;
  return (
    <Stack gap="lg" className="tantalar-media-page" data-testid={`${heading.toLowerCase()}-page`}>
      <header className="tantalar-media-page__header">
        <div className="tantalar-media-page__heading">
          <Title order={1} className="tantalar-media-page__title">{heading}</Title>
          {total !== undefined ? <Text className="tantalar-media-page__count tantalar-tabular" data-testid="catalog-count">{kindFilter === "series" ? plural(total, "series", "series") : plural(total, "title", "titles")}</Text> : null}
        </div>
      </header>
      <span role="status" className="tantalar-visually-hidden">{announcement}</span>
      {pages.error ? <ErrorState message={pages.error.message} onRetry={pages.retry} /> : null}
      <div className="tantalar-media-catalog">
        <div className="tantalar-media-explorer">
          <DenseGrid<LibraryItem>
            key={scope} initialQuery={query} testId={`catalog-${kindFilter}-grid`} ariaLabel={heading}
            defaultView="medium" data={items} total={total ?? 0} loading={pages.loading || pages.fetching}
            continuous={{
              firstIndex, rootRef,
              before: <div ref={before} className="tantalar-media-more" data-edge="before" aria-hidden="true" />,
              after: <div ref={after} className="tantalar-media-more" data-edge="after">
                {pages.hasAfter ? <span role="status" className="tantalar-media-more__label">{pages.fetching ? "Loading more titles…" : ""}</span> : null}
              </div>,
            }}
            onQueryChange={setQuery} artwork={artwork}
            emptyMessage={`No matching ${heading.toLowerCase()}.`}
            filters={[WATCHED_FILTER, ...mediaLabelFilters(pages.latest?.facets), ...codecFilter(pages.latest?.facets?.videoCodec), ...remuxFilter(pages.latest?.facets?.bluRayRemux)]}
            columns={columns}
          />
        </div>
        <AlphabetIndex current={current} available={available} onJump={jump} label={`${heading} by first letter`}
          unavailableReason={titleOrder ? (pages.loading ? "Loading letters." : "Letter index unavailable.") : "Sort by title to jump to a letter."} />
      </div>
    </Stack>
  );
}

// ---- Calendar -----------------------------------------------------------------

/** Titles in one library lookup of the calendar. */
const CALENDAR_LOOKUP = 48;
const releaseKey = (entry: UpcomingRelease) => `${entry.kind}:${entry.itemKey}`;

/** Calendar dates are days, not instants. Parse them as local days. */
function calendarDay(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function CalendarPoster({ entry, item }: { entry: UpcomingRelease; item?: LibraryItem }) {
  const Icon = entry.kind === "series" ? IconTv : IconFilm;
  const [failedSource, setFailedSource] = useState<string>();
  const src = item?.artworkUrl;
  return src && src !== failedSource
    ? <img className="tantalar-media-calendar__poster" src={src} alt="" loading="lazy" onError={() => setFailedSource(src)} />
    : <span className="tantalar-media-calendar__poster" data-fallback><Icon aria-hidden="true" /></span>;
}

/**
 * Calendar of upcoming releases: the saved dates of the monitored series and
 * movies in this account's libraries.
 */
export function CalendarPage() {
  const now = new Date();
  // The day where the person is, not the UTC day.
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, "0")).join("-");
  const q = useQuery({
    queryKey: ["calendar", today],
    queryFn: async ({ signal }) => (await api.upcoming(today, signal)).upcoming,
    retry: false,
  });
  // Only the titles on this page, never the full library.
  const library = useLookups(useMemo(() => chunks([...new Set((q.data ?? []).map(releaseKey))], CALENDAR_LOOKUP).map(keys => ({ keys })), [q.data]));
  const header = (
    <header className="tantalar-media-page__header">
      <Title order={1} className="tantalar-media-page__title">Upcoming</Title>
      <Text className="tantalar-media-page__count">Release dates for the series and movies you follow</Text>
    </header>
  );

  if (q.isPending) return <LoadState label="Loading calendar…" />;
  if (q.isError && !q.data) {
    return (
      <Stack gap="lg" className="tantalar-media-page" data-testid="calendar-page">
        {header}
        <ErrorState message="Could not load upcoming releases." onRetry={() => void q.refetch()} />
      </Stack>
    );
  }

  const upcoming = q.data ?? [];
  const groups: { date: string; entries: UpcomingRelease[] }[] = [];
  for (const entry of upcoming) {
    const group = groups.find((candidate) => candidate.date === entry.date);
    if (group) group.entries.push(entry);
    else groups.push({ date: entry.date, entries: [entry] });
  }
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  const month = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" });
  return (
    <Stack gap="lg" className="tantalar-media-page" data-testid="calendar-page">
      {header}
      {upcoming.length === 0 ? (
        <div className="tantalar-media-empty">
          <IconFilm aria-hidden="true" />
          <Text size="sm">No upcoming releases. Dates of monitored titles in your libraries appear here.</Text>
        </div>
      ) : (
        <ol className="tantalar-media-calendar">
          {groups.map((group) => {
            const day = calendarDay(group.date);
            return (
              <li key={group.date} className="tantalar-media-calendar__day">
                <time dateTime={group.date} className="tantalar-media-calendar__date tantalar-tabular">
                  {day ? <>
                    <span className="tantalar-media-calendar__weekday">{weekday.format(day)}</span>
                    <span className="tantalar-media-calendar__number">{day.getDate()}</span>
                    <span className="tantalar-media-calendar__month">{month.format(day)}</span>
                  </> : <span className="tantalar-media-calendar__month">{group.date}</span>}
                </time>
                <ul className="tantalar-media-calendar__entries">
                  {group.entries.map((entry) => (
                    <li key={`${entry.itemKey}:${entry.episodeKey ?? ""}`} className="tantalar-media-calendar__entry">
                      <CalendarPoster entry={entry} item={library.title(releaseKey(entry))} />
                      <div>
                        <Text size="sm" fw={600}>{entry.title}</Text>
                        <Text size="xs" c="var(--tantalar-color-text-dimmed)">
                          {entry.kind === "movie" ? "Movie" : [entry.episodeKey, entry.episodeTitle].filter(Boolean).join(" · ") || "Series episode"}
                        </Text>
                      </div>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ol>
      )}
    </Stack>
  );
}
