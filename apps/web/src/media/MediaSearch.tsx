/**
 * Media header search: the films and shows of the signed-in viewer by title,
 * and the people whom they credit. The server searches only the libraries
 * that the viewer may see, and the text never leaves it.
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { IconMagnifyingglass, IconXmarkCircleFill } from "symbols-react";
import { api, type LibraryItem, type LibrarySearchResult } from "../api";
import { kindLabel } from "./items";
import { PersonAvatar, cancelOnRemove, personHref } from "./people";
import { openTitle } from "./title-link";
import "../shell/global-search.css";
import "./media-search.css";

const DELAY_MS = 150;
/** An old list stays for this time. After it, "Searching…" says that the answer is still on its way. */
const STALE_MS = 400;
const LABEL = "Search movies, series and people";

type Option =
  | { readonly id: string; readonly type: "title"; readonly item: LibraryItem }
  | { readonly id: string; readonly type: "person"; readonly person: LibrarySearchResult["people"][number] };

/** "Movie · 2016 · 115 min" or "Series · 24 episodes". Missing facts are left out. */
function titleMeta(item: LibraryItem): string {
  const year = item.year ?? item.metadataSnapshot?.year;
  const runtime = item.kind === "movie" ? item.metadataSnapshot?.runtimeMinutes : undefined;
  const episodes = item.kind === "series" ? item.episodeCount : undefined;
  return [kindLabel(item), year, runtime ? `${runtime} min` : null, episodes ? `${episodes} ${episodes === 1 ? "episode" : "episodes"}` : null].filter(Boolean).join(" · ");
}

function Poster({ src, paused }: { readonly src?: string; readonly paused: boolean }) {
  const [failed, setFailed] = useState<string>();
  const [loaded, setLoaded] = useState<string>();
  return (
    <span className="tantalar-global-search__thumb" aria-hidden="true">
      {src && src !== failed && !(paused && src !== loaded) ? <img ref={cancelOnRemove} src={src} alt="" loading="lazy" decoding="async" onLoad={() => setLoaded(src)} onError={() => setFailed(src)} /> : null}
    </span>
  );
}

/** One text continues the other, so the results of one can stand in for the other. */
const continues = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

const keepFocus = (event: MouseEvent) => event.preventDefault();

export function MediaSearch() {
  const client = useQueryClient();
  const listId = `tantalar-library-search-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const compact = useMediaQuery("(max-width: 47.99em)", false, { getInitialValueInEffect: false });
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const query = input.trim();
  const [settled] = useDebouncedValue(query, DELAY_MS);
  const results = useQuery({
    queryKey: ["library", "find", settled],
    queryFn: ({ signal }) => api.findInLibrary(settled, signal),
    enabled: open && settled.length > 0,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
    // The list stays in place between two key presses, but a new search never starts with an old list.
    placeholderData: (previous, query) => query && continues(String(query.queryKey[2]), settled) ? previous : undefined,
  });
  const showPanel = open && query.length > 0;
  const current = settled === query && results.isSuccess && !results.isPlaceholderData;
  const waiting = query.length > 0 && !current && !(settled === query && results.isError && !results.isFetching);
  const [late, setLate] = useState(false);
  useEffect(() => {
    setLate(false);
    if (!waiting) return;
    const timer = window.setTimeout(() => setLate(true), STALE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);
  const data = continues(settled, query) && !(waiting && late) ? results.data : undefined;
  const failed = settled === query && results.isError && !results.isFetching;
  const titles: Option[] = failed ? [] : (data?.items ?? []).map(item => ({ id: `title-${item.fileId}`, type: "title", item }));
  const people: Option[] = failed ? [] : (data?.people ?? []).map(person => ({ id: `person-${person.name}`, type: "person", person }));
  const peopleFirst = data?.peopleFirst ?? false;
  const options = peopleFirst ? [...people, ...titles] : [...titles, ...people];
  const selected = Math.min(active, options.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => setActive(0), [query]);

  // Enter pressed before the answer arrived opens the closest result of that answer.
  const [entered, setEntered] = useState<string | null>(null);

  // iOS shows the keyboard only when the field takes the focus inside the tap itself.
  const reveal = () => { flushSync(() => setExpanded(true)); inputRef.current?.focus(); };

  // "/" outside text fields and Ctrl+K or Cmd+K move focus to the field. A dialog keeps its own keys.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      const shortcut = event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      if (!shortcut && (event.key !== "/" || typing || event.altKey || event.metaKey || event.ctrlKey)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      reveal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = (clear: boolean) => {
    setOpen(false);
    setEntered(null);
    if (clear) setInput("");
    setExpanded(false);
  };

  useEffect(() => {
    if (!open && !expanded) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
      setEntered(null);
      if (!inputRef.current?.value) setExpanded(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open, expanded]);

  const choose = (option: Option) => {
    close(true);
    inputRef.current?.blur();
    if (option.type === "title") openTitle(client, option.item, `search:${option.item.fileId}`);
    else window.location.hash = personHref(option.person.name);
  };

  useEffect(() => {
    if (entered === null || (!current && !failed)) return;
    setEntered(null);
    if (current && entered === query && options[0]) choose(options[0]);
  });

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows can belong to an input method, for example for Japanese.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      if (!showPanel || !options.length) return;
      setActive((selected + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!query) return;
      if (showPanel && current && options[selected]) choose(options[selected]);
      else { setOpen(true); if (!current) setEntered(query); }
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (showPanel && !compact) { setOpen(false); setEntered(null); }
      else { close(true); inputRef.current?.blur(); }
    }
  };

  useEffect(() => {
    if (showPanel && selected >= 0) document.getElementById(optionId(selected))?.scrollIntoView?.({ block: "nearest" });
  }, [selected, showPanel]);

  const hidden = data ? data.total - titles.length : 0;
  const announcement = !showPanel || failed ? "" : waiting ? "Searching…"
    : `${data?.total ?? 0} ${data?.total === 1 ? "title" : "titles"}, ${people.length} ${people.length === 1 ? "person" : "people"}`;

  const renderOption = (option: Option, index: number) => {
    const common = {
      id: optionId(index),
      role: "option" as const,
      "aria-selected": index === selected,
      "data-active": index === selected || undefined,
      className: "tantalar-global-search__option",
      onMouseDown: keepFocus,
      onMouseMove: () => { if (index !== selected) setActive(index); },
      onClick: () => choose(option),
    };
    return option.type === "title" ? (
      <li {...common} key={option.id} data-testid="media-search-title">
        <Poster src={option.item.artworkUrl} paused={waiting} />
        <span className="tantalar-global-search__copy">
          <span className="tantalar-global-search__title">{option.item.title}</span>
          <span className="tantalar-global-search__meta">{titleMeta(option.item)}</span>
        </span>
      </li>
    ) : (
      <li {...common} key={option.id} data-testid="media-search-person">
        <PersonAvatar fileId={option.person.fileId} name={option.person.name} paused={waiting} />
        <span className="tantalar-global-search__copy">
          <span className="tantalar-global-search__title">{option.person.name}</span>
          <span className="tantalar-global-search__meta">{option.person.titles} {option.person.titles === 1 ? "title" : "titles"}</span>
        </span>
      </li>
    );
  };

  const titleGroup = titles.length ? (
    <section key="titles" className="tantalar-global-search__group" role="group" aria-labelledby={`${listId}-titles`}>
      <div className="tantalar-global-search__heading" id={`${listId}-titles`}>Movies and series</div>
      <ul role="presentation" className="tantalar-global-search__list">{titles.map((option, index) => renderOption(option, (peopleFirst ? people.length : 0) + index))}</ul>
      {hidden > 0 ? <p className="tantalar-global-search__note">{hidden.toLocaleString()} more. Type more letters to find them.</p> : null}
    </section>
  ) : null;
  const peopleGroup = people.length ? (
    <section key="people" className="tantalar-global-search__group" role="group" aria-labelledby={`${listId}-people`}>
      <div className="tantalar-global-search__heading" id={`${listId}-people`}>People</div>
      <ul role="presentation" className="tantalar-global-search__list">{people.map((option, index) => renderOption(option, (peopleFirst ? 0 : titles.length) + index))}</ul>
    </section>
  ) : null;

  return (
    <div className="tantalar-global-search tantalar-library-search" ref={rootRef} role="search" aria-label="Media" data-overlay={(compact && expanded) || undefined}
      onBlur={(event) => {
        // Tab moved on. A press on the page has its own handler, and a hidden window has no next target.
        if (event.relatedTarget && !rootRef.current?.contains(event.relatedTarget)) { setOpen(false); setEntered(null); }
      }}>
      {compact && !expanded ? (
        <button type="button" className="tantalar-global-search__open" aria-label={LABEL} data-testid="media-search-open"
          onClick={reveal}>
          <IconMagnifyingglass aria-hidden="true" fill="currentColor" />
        </button>
      ) : (
        <div className="tantalar-global-search__field">
          <IconMagnifyingglass className="tantalar-global-search__icon" aria-hidden="true" fill="currentColor" />
          <input ref={inputRef} type="text" name="media-search" className="tantalar-global-search__input"
            placeholder={compact ? "Titles and people" : LABEL} aria-label={LABEL} data-testid="media-search-input"
            role="combobox" aria-autocomplete="list" aria-expanded={showPanel} aria-controls={showPanel && options.length ? listId : undefined}
            aria-activedescendant={showPanel && selected >= 0 ? optionId(selected) : undefined}
            autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} enterKeyHint="search" maxLength={160}
            value={input}
            onChange={(event) => { setInput(event.currentTarget.value); setEntered(null); setOpen(true); }}
            onFocus={() => setOpen(true)} onKeyDown={onKeyDown} />
          {input ? (
            <button type="button" className="tantalar-global-search__clear" aria-label="Clear search" data-testid="media-search-clear"
              onMouseDown={keepFocus} onClick={() => { setInput(""); setEntered(null); inputRef.current?.focus(); }}>
              <IconXmarkCircleFill aria-hidden="true" fill="currentColor" />
            </button>
          ) : compact ? null : <kbd className="tantalar-global-search__key" aria-hidden="true">/</kbd>}
          {compact ? (
            <button type="button" className="tantalar-global-search__cancel" data-testid="media-search-cancel" onMouseDown={keepFocus} onClick={() => close(true)}>
              Cancel
            </button>
          ) : null}
        </div>
      )}
      <div className="tantalar-global-search__sr" role="status" aria-live="polite">{announcement}</div>
      {showPanel ? (
        <div className="tantalar-global-search__panel" data-testid="media-search-panel" aria-busy={waiting || undefined}>
          {failed ? (
            <p className="tantalar-global-search__note" role="alert">
              Search did not work.{" "}
              <button type="button" className="tantalar-global-search__retry" onMouseDown={keepFocus} onClick={() => void results.refetch()}>Try again</button>
            </p>
          ) : !options.length ? (
            <p className="tantalar-global-search__note">{waiting ? "Searching…" : `Nothing in your library matches “${query}”.`}</p>
          ) : (
            <div id={listId} role="listbox" aria-label="Search results" className="tantalar-global-search__results">
              {peopleFirst ? [peopleGroup, titleGroup] : [titleGroup, peopleGroup]}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
