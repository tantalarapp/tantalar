/**
 * Control header search. Library matches come from this server; provider
 * matches come from the metadata provider and can arrive later or fail on
 * their own. Typing only reads data: it never adds a title or grabs a release.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDebouncedValue, useMediaQuery } from "@mantine/hooks";
import { IconMagnifyingglass, IconXmarkCircleFill } from "symbols-react";
import { api, type CatalogItem, type ManagedMediaItem, type MediaSearchCandidate, type MetadataProviderStatus } from "../api";
import { StatusIndicator } from "../components/StatusIndicator";
import { initialExplorerQuery } from "../admin/DenseGrid";
import { matchingPages, matchingSettings, revealSetting, type ControlDestination } from "./control-search";
import "./global-search.css";

/** Library search starts at two characters. Provider search waits for three to save provider quota. */
export const LOCAL_MIN_CHARS = 2;
export const PROVIDER_MIN_CHARS = 3;
const LOCAL_DELAY_MS = 150;
const PROVIDER_DELAY_MS = 400;
const LOCAL_LIMIT = 6;
const MANAGED_PAGE_SIZE = 20;
const CATALOG_PAGE_SIZE = 40;
const PROVIDER_LIMIT = 8;

export type SearchStatus = "in-library" | "managed-no-file" | "managed" | "available";

export const STATUS_LABEL: Record<SearchStatus, string> = {
  "in-library": "In library",
  "managed-no-file": "Managed, no file",
  managed: "Managed",
  available: "Available to add",
};

type Identity = Pick<MediaSearchCandidate, "kind" | "provider" | "externalId"> & { readonly id?: string };

/** One title on this server: a managed title, a scanned title, or both. */
export interface LocalTitle {
  readonly key: string;
  readonly title: string;
  readonly kind?: "movie" | "series";
  readonly year?: number | null;
  readonly artworkUrl?: string;
  readonly provider?: string;
  readonly externalId?: string;
  readonly status: SearchStatus;
  /** Present when Tantalar manages the title. Absent for a scanned file without a managed record. */
  readonly managed?: ManagedMediaItem;
  readonly fileId?: string;
  readonly identified: boolean;
}

export type SearchOption =
  | ReturnType<typeof matchingPages>[number]
  | ReturnType<typeof matchingSettings>[number]
  | { readonly id: string; readonly type: "library"; readonly item: LocalTitle; readonly status: SearchStatus }
  | { readonly id: string; readonly type: "provider"; readonly candidate: MediaSearchCandidate; readonly status: SearchStatus }
  | { readonly id: string; readonly type: "discover"; readonly query: string };

export function identityKey(item: { kind?: string; provider?: string; externalId?: string }): string | null {
  return item.kind && item.provider && item.externalId ? `${item.kind}:${item.provider}:${item.externalId}` : null;
}

/** Catalog rows are files. Episodes and versions of one title share this key, which is also the managed ID. */
export function catalogTitleKey(itemKey: string): string {
  return itemKey.startsWith("series-") ? itemKey.split(":")[0]! : itemKey;
}

function fileTitle(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.[A-Za-z0-9]{2,4}$/, "") || name;
}

/** Title matches lead. The server also matches other fields, such as cast or path; those rank after title matches. */
function titleRank(title: string, query: string): number {
  const text = title.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  if (text === needle) return 0;
  if (text.startsWith(needle)) return 1;
  if (text.includes(needle)) return 2;
  return 3;
}

function foldSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['`\u2019]/g, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** True when text directly matches the query without typo fallback. */
function directMatch(value: string | number | null | undefined, query: string): boolean {
  if (value == null) return false;
  const wanted = query.toLocaleLowerCase().trim();
  if (!wanted) return true;
  const text = String(value).toLocaleLowerCase();
  if (text.includes(wanted)) return true;
  const folded = foldSearchText(wanted);
  if (!folded) return false;
  const end = foldSearchText(`${wanted}x`).endsWith(" x") ? " " : "";
  return ` ${foldSearchText(text)} `.includes(` ${folded}${end}`);
}

function managedMatchesDirectly(item: ManagedMediaItem, query: string): boolean {
  return directMatch(item.title, query)
    || directMatch(item.year, query)
    || (item.tags?.some(tag => directMatch(tag, query)) ?? false);
}

function catalogMatchesDirectly(file: CatalogItem, query: string): boolean {
  return directMatch(file.title, query)
    || directMatch(fileTitle(file.path), query)
    || directMatch(file.path, query)
    || directMatch(file.itemKey, query);
}

/**
 * Join managed titles and scanned catalog files into one list of local titles.
 * A file of a managed title marks that title as in the library.
 * When managed titles already have a direct match for `query`, scanned-file typo
 * fallback matches are excluded so an exact managed match is not diluted.
 */
export function localTitles(managed: readonly ManagedMediaItem[], catalog: readonly CatalogItem[], query = ""): LocalTitle[] {
  const byKey = new Map<string, LocalTitle>();
  for (const item of managed) {
    byKey.set(item.id, {
      key: item.id,
      title: item.title,
      kind: item.kind,
      year: item.year ?? null,
      artworkUrl: item.artworkUrl,
      provider: item.provider,
      externalId: item.externalId,
      status: (item.localFileCount ?? 0) > 0 ? "in-library" : "managed-no-file",
      managed: item,
      identified: true,
    });
  }
  const hasDirectManagedMatch = query.trim().length > 0 && managed.some(item => managedMatchesDirectly(item, query));
  for (const file of catalog) {
    const key = catalogTitleKey(file.itemKey);
    const current = byKey.get(key);
    if (current) {
      if (current.status !== "in-library") byKey.set(key, { ...current, status: "in-library" });
      continue;
    }
    if (hasDirectManagedMatch && !catalogMatchesDirectly(file, query)) continue;
    const identified = !file.itemKey.startsWith("existing:") && !!file.title;
    const kind = (file as CatalogItem & { kind?: "movie" | "series" }).kind;
    byKey.set(key, {
      key,
      fileId: file.fileId,
      title: identified ? file.title! : fileTitle(file.path),
      ...(kind ? { kind } : {}),
      year: file.year ?? null,
      artworkUrl: file.artworkUrl,
      status: "in-library",
      identified,
    });
  }
  return [...byKey.values()];
}

/**
 * Combine both sources into one ordered option list. A provider match with the
 * same media type, provider and provider ID as a library match appears once,
 * in the library group.
 */
export function mergeResults(
  query: string,
  library: readonly LocalTitle[],
  provider: readonly MediaSearchCandidate[],
  managedIdentities: readonly Identity[] = [],
): SearchOption[] {
  const local = [...library]
    .map((item, index) => ({ item, index, rank: titleRank(item.title, query) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, LOCAL_LIMIT)
    .map(({ item }) => item);
  // Every local title counts here, also one beyond the visible limit.
  const localKeys = new Set(library.map(identityKey).filter((key): key is string => key !== null));
  const catalogKeys = new Set(library.map(item => item.key));
  const managedKeys = new Set<string>();
  for (const identity of managedIdentities) {
    const key = identityKey(identity);
    if (!key) continue;
    managedKeys.add(key);
    if (identity.id && catalogKeys.has(identity.id)) localKeys.add(key);
  }
  const seen = new Set<string>();
  const remote: SearchOption[] = [];
  for (const candidate of provider) {
    const key = identityKey(candidate) ?? `${candidate.kind}:${candidate.title}:${candidate.year ?? ""}`;
    if (localKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    remote.push({ id: `provider:${key}`, type: "provider", candidate, status: managedKeys.has(key) ? "managed" : "available" });
    if (remote.length === PROVIDER_LIMIT) break;
  }
  return [
    ...local.map((item): SearchOption => ({ id: `library:${item.key}`, type: "library", item, status: item.status })),
    ...remote,
  ];
}

function privacyNote(status: MetadataProviderStatus | undefined): string {
  if (status?.mode === "direct") return "Provider search sends your text from this server to TMDB.";
  if (status?.mode === "fixture") return "Provider search uses test data on this server.";
  if (status?.mode === "hosted") return "Provider search sends your text to the Tantalar metadata gateway and TMDB.";
  return "Provider search sends your text outside this server.";
}

function providerError(error: unknown): string {
  const failure = error as (Error & { code?: string; source?: string; retryAfterSeconds?: number }) | null;
  if (failure?.code === "rate_limited") {
    const service = failure.source === "gateway" ? "Tantalar gateway" : failure.source === "tmdb" ? "TMDB" : "Metadata provider";
    const wait = failure.retryAfterSeconds;
    return `${service} request limit reached.${wait ? ` Try again in ${wait} ${wait === 1 ? "second" : "seconds"}.` : ""}`;
  }
  return "Provider search failed. Library results still work.";
}

function Thumb({ src }: { readonly src?: string }) {
  const [failed, setFailed] = useState<string>();
  return (
    <span className="tantalar-global-search__thumb" aria-hidden="true">
      {src && src !== failed ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(src)} /> : null}
    </span>
  );
}

const keepFocus = (event: MouseEvent) => event.preventDefault();

export function GlobalSearch({
  onOpenPage,
  onOpenTitle,
  onOpenDiscover,
}: {
  readonly onOpenPage: (destination: ControlDestination) => void;
  /** Opens a local title: a managed title, or a scanned file. */
  readonly onOpenTitle: (item: LocalTitle) => void;
  /** Opens Discover with the query filled in. Discover owns the add and search actions. */
  readonly onOpenDiscover: (query: string) => void;
}) {
  const listId = `tantalar-global-search-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const compact = useMediaQuery("(max-width: 47.99em)", false, { getInitialValueInEffect: false });
  const [expanded, setExpanded] = useState(false);
  const [input, setInput] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const query = input.trim();
  const [localQuery] = useDebouncedValue(query, LOCAL_DELAY_MS);
  const [providerQuery] = useDebouncedValue(query, PROVIDER_DELAY_MS);
  const localEnabled = open && localQuery.length >= LOCAL_MIN_CHARS;
  const pages = useMemo(() => matchingPages(query), [query]);
  const settings = useMemo(() => matchingSettings(query), [query]);
  const control = useMemo(() => [...pages, ...settings].sort((a, b) => a.rank - b.rank), [pages, settings]);
  // A setting that only matches by its other words, or a typo guess, is not strong enough to override Discover on Enter.
  const enterTarget = control[0]?.fuzzy || (control[0]?.type === "setting" && control[0].rank === 2) ? undefined : control[0];
  // An exact page search stays local. The explicit Discover option still supports
  // titles that happen to share a name with a page. A setting or typo page match
  // keeps title suggestions so movie searches are not blocked.
  const localOnly = pages.some(page => !page.fuzzy);
  const providerEnabled = open && !localOnly && providerQuery === query && query.length >= PROVIDER_MIN_CHARS;

  // Two bounded local reads: managed titles (with no file too) and scanned catalog files.
  const managed = useQuery({
    queryKey: ["admin", "media", "managed", "global-search", localQuery],
    queryFn: ({ signal }) => api.managedMediaPage({ ...initialExplorerQuery, search: localQuery, pageSize: MANAGED_PAGE_SIZE }, signal),
    enabled: localEnabled,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const catalog = useQuery({
    queryKey: ["admin", "catalog", "global-search", localQuery],
    queryFn: ({ signal }) => api.catalogPage({ search: localQuery, pageSize: CATALOG_PAGE_SIZE, sort: "title", dir: "asc", signal }),
    enabled: localEnabled,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  // Discover uses the same key, so Discover reuses this response for the same text.
  const provider = useQuery({
    queryKey: ["media", "discover", providerQuery, "all"],
    queryFn: ({ signal }) => api.searchMedia(providerQuery, "all", signal),
    enabled: providerEnabled,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  // One small list, shared with Discover and reused for a minute, not read again on each key press.
  const identities = useQuery({
    queryKey: ["admin", "media", "managed", "identities"],
    queryFn: ({ signal }) => api.managedIdentities(signal),
    enabled: providerEnabled && !!provider.data?.candidates.length,
    staleTime: 60_000,
    retry: false,
  });
  const metadata = useQuery({
    queryKey: ["admin", "media", "metadata"],
    queryFn: api.metadataStatus,
    enabled: providerEnabled,
    staleTime: 5 * 60_000,
    retry: false,
  });

  // Show only the results that belong to the text in the field.
  const localCurrent = localQuery === query;
  const providerCurrent = providerQuery === query;
  const managedItems = managed.data?.items;
  const catalogItems = catalog.data?.items;
  const libraryItems = useMemo(
    () => localCurrent && query.length >= LOCAL_MIN_CHARS ? localTitles(managedItems ?? [], catalogItems ?? [], query) : [],
    [localCurrent, query, managedItems, catalogItems],
  );
  const libraryFailed = managed.isError || catalog.isError;
  const libraryFetching = managed.isFetching || catalog.isFetching;
  const providerItems = !localOnly && providerCurrent && query.length >= PROVIDER_MIN_CHARS ? provider.data?.candidates : undefined;
  const identityItems = identities.data?.items;
  const options = useMemo<SearchOption[]>(() => query.length < LOCAL_MIN_CHARS ? [] : [
    ...control,
    ...mergeResults(query, libraryItems, providerItems ?? [], identityItems),
    { id: "discover", type: "discover", query },
  ], [query, control, libraryItems, providerItems, identityItems]);
  const libraryOptions = options.filter((option) => option.type === "library");
  const providerOptions = options.filter((option) => option.type === "provider");
  const libraryPending = query.length >= LOCAL_MIN_CHARS && !(managed.isError && catalog.isError) && (!localCurrent || libraryFetching);
  const providerPending = query.length >= PROVIDER_MIN_CHARS && (!providerCurrent || provider.isFetching);
  const showPanel = open && query.length > 0;

  useEffect(() => setActive(-1), [query]);
  useEffect(() => {
    if (active >= options.length) setActive(options.length - 1);
  }, [active, options.length]);

  // "/" (outside text fields) and Ctrl+K or Cmd+K move focus to the field.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = !!target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      const shortcut = event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      if (!shortcut && (event.key !== "/" || typing || event.altKey || event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      setExpanded(true);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!open && !expanded) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      setOpen(false);
      if (!inputRef.current?.value) setExpanded(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open, expanded]);

  const stopReveal = useRef<(() => void) | undefined>(undefined);
  const close = (clear: boolean) => {
    setOpen(false);
    setActive(-1);
    if (clear) setInput("");
    setExpanded(false);
  };

  const choose = (option: SearchOption) => {
    stopReveal.current?.();
    if (option.type === "page" || option.type === "setting") onOpenPage(option.destination);
    else if (option.type === "library") onOpenTitle(option.item);
    else onOpenDiscover(option.type === "discover" ? option.query : query);
    close(true);
    inputRef.current?.blur();
    stopReveal.current = option.type === "setting" ? revealSetting(option.setting) : undefined;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!options.length) return;
      event.preventDefault();
      setOpen(true);
      // -1 is the field itself, so the list wraps through the field.
      const size = options.length + 1;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => ((current + 1 + step + size) % size) - 1);
      return;
    }
    if (event.key === "Enter") {
      if (query.length < LOCAL_MIN_CHARS) return;
      event.preventDefault();
      choose(options[active] ?? enterTarget ?? { id: "discover", type: "discover", query });
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (open && query) setOpen(false);
      else close(true);
    }
  };

  const optionId = (option: SearchOption) => `${listId}-${option.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const activeOption = active >= 0 ? options[active] : undefined;
  useEffect(() => {
    if (activeOption && showPanel) document.getElementById(optionId(activeOption))?.scrollIntoView?.({ block: "nearest" });
  }, [activeOption?.id, showPanel]);
  const providerSummary = localOnly || query.length < PROVIDER_MIN_CHARS ? ""
    : providerPending ? ", provider search running"
      : provider.isError ? ", provider search failed"
        : `, ${providerOptions.length} new ${providerOptions.length === 1 ? "title" : "titles"}`;
  const settingSummary = control.length ? `${control.length} Control ${control.length === 1 ? "result" : "results"}, ` : "";
  const announcement = !showPanel || query.length < LOCAL_MIN_CHARS ? ""
    : localOnly ? `${control.length} Control results, ${libraryOptions.length} library titles`
    : libraryPending ? "Searching…"
      : libraryFailed && !libraryOptions.length ? `${settingSummary}Library search failed${providerSummary}`
        : `${settingSummary}${libraryOptions.length} library ${libraryOptions.length === 1 ? "title" : "titles"}${providerSummary}`;

  const renderOption = (option: SearchOption) => {
    const index = options.indexOf(option);
    const selected = index === active;
    const common = {
      id: optionId(option),
      role: "option" as const,
      "aria-selected": selected,
      "data-active": selected || undefined,
      onMouseDown: keepFocus,
      onMouseMove: () => { if (!selected) setActive(index); },
      onClick: () => choose(option),
    };
    if (option.type === "page" || option.type === "setting") {
      return <li {...common} key={option.id} className="tantalar-global-search__option tantalar-global-search__option--action">
        <span className="tantalar-global-search__copy">
          <span className="tantalar-global-search__title">{option.label}</span>
          <span className="tantalar-global-search__meta">{option.section}</span>
        </span>
        {option === enterTarget && active === -1 && !compact ? <span className="tantalar-global-search__hint" aria-hidden="true">Enter</span> : null}
      </li>;
    }
    if (option.type === "discover") {
      return (
        <li {...common} key={option.id} data-testid="global-search-discover" className="tantalar-global-search__option tantalar-global-search__option--action">
          <span className="tantalar-global-search__title">Search Discover for “{option.query}”</span>
          {!enterTarget && active === -1 && !compact ? <span className="tantalar-global-search__hint" aria-hidden="true">Enter</span> : null}
        </li>
      );
    }
    const source = option.type === "library" ? option.item : option.candidate;
    const kind = source.kind === "movie" ? "Movie" : source.kind === "series" ? "Series" : null;
    const unidentified = option.type === "library" && !option.item.identified;
    const meta = [source.year, kind, unidentified ? "Not identified" : null].filter(Boolean).join(" · ");
    return (
      <li {...common} key={option.id} className="tantalar-global-search__option" data-testid={`global-search-${option.type}`} data-status={option.status}>
        <Thumb src={source.artworkUrl} />
        <span className="tantalar-global-search__copy">
          <span className="tantalar-global-search__title">{source.title}</span>
          {meta ? <span className="tantalar-global-search__meta">{meta}</span> : null}
        </span>
        {option.status === "available"
          ? <span className="tantalar-global-search__status">{STATUS_LABEL[option.status]}</span>
          : <StatusIndicator tone={option.status === "in-library" ? "success" : "neutral"} className="tantalar-global-search__status">{STATUS_LABEL[option.status]}</StatusIndicator>}
      </li>
    );
  };

  const overlay = compact && expanded;

  return (
    <div className="tantalar-global-search" ref={rootRef} role="search" aria-label="Control" data-overlay={overlay || undefined}>
      {compact && !expanded ? (
        <button
          type="button"
          className="tantalar-global-search__open"
          aria-label="Search titles and settings"
          data-testid="global-search-open"
          onClick={() => {
            setExpanded(true);
            window.requestAnimationFrame(() => inputRef.current?.focus());
          }}
        >
          <IconMagnifyingglass aria-hidden="true" fill="currentColor" />
        </button>
      ) : (
        <div className="tantalar-global-search__field">
          <IconMagnifyingglass className="tantalar-global-search__icon" aria-hidden="true" fill="currentColor" />
          <input
            ref={inputRef}
            type="text"
            name="title-search"
            className="tantalar-global-search__input"
            placeholder="Search titles and settings"
            aria-label="Search titles and settings"
            data-testid="global-search-input"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={showPanel}
            aria-controls={listId}
            aria-activedescendant={showPanel && activeOption ? optionId(activeOption) : undefined}
            aria-describedby={`${listId}-hint`}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="search"
            value={input}
            onChange={(event) => { setInput(event.currentTarget.value); setOpen(true); }}
            onFocus={() => setOpen(true)}
            onKeyDown={onKeyDown}
          />
          {input ? (
            <button
              type="button"
              className="tantalar-global-search__clear"
              aria-label="Clear search"
              data-testid="global-search-clear"
              onMouseDown={keepFocus}
              onClick={() => { setInput(""); setOpen(true); inputRef.current?.focus(); }}
            >
              <IconXmarkCircleFill aria-hidden="true" fill="currentColor" />
            </button>
          ) : compact ? null : <kbd className="tantalar-global-search__key" aria-hidden="true">/</kbd>}
          {compact ? (
            <button type="button" className="tantalar-global-search__cancel" data-testid="global-search-cancel" onMouseDown={keepFocus} onClick={() => close(true)}>
              Cancel
            </button>
          ) : null}
        </div>
      )}
      <span id={`${listId}-hint`} className="tantalar-global-search__sr">
        Searches Control, your library and TMDB. Use the arrow keys to choose a result and Enter to open it.
      </span>
      <div className="tantalar-global-search__sr" role="status" aria-live="polite">{announcement}</div>
      {showPanel ? (
        <div className="tantalar-global-search__panel" data-testid="global-search-panel">
          {query.length < LOCAL_MIN_CHARS ? (
            <p className="tantalar-global-search__note">Type {LOCAL_MIN_CHARS} or more characters</p>
          ) : (
            <div id={listId} role="listbox" aria-label="Search results" className="tantalar-global-search__results">
              {control.length > 0 && <section className="tantalar-global-search__group" role="group" aria-labelledby={`${listId}-pages`}>
                <div className="tantalar-global-search__heading" id={`${listId}-pages`}>Pages and settings</div>
                <ul role="presentation" className="tantalar-global-search__list">{control.map(renderOption)}</ul>
              </section>}
              <section className="tantalar-global-search__group" role="group" aria-labelledby={`${listId}-library`}>
                <div className="tantalar-global-search__heading">
                  <span id={`${listId}-library`}>Library</span>
                  {libraryPending ? <span className="tantalar-global-search__state">Searching…</span> : null}
                </div>
                <ul role="presentation" className="tantalar-global-search__list">{libraryOptions.map(renderOption)}</ul>
                {libraryFailed && localCurrent && !libraryFetching ? (
                  <p className="tantalar-global-search__note" data-testid="global-search-library-error">
                    {libraryOptions.length ? "Some library results could not load" : "Library search failed"}{" "}
                    <button
                      type="button"
                      className="tantalar-global-search__retry"
                      onMouseDown={keepFocus}
                      onClick={() => { if (managed.isError) void managed.refetch(); if (catalog.isError) void catalog.refetch(); }}
                    >Try again</button>
                  </p>
                ) : !libraryPending && libraryOptions.length === 0 ? (
                  <p className="tantalar-global-search__note">No library titles match</p>
                ) : null}
              </section>
              {!localOnly && <section className="tantalar-global-search__group" role="group" aria-labelledby={`${listId}-provider`}>
                <div className="tantalar-global-search__heading">
                  <span id={`${listId}-provider`}>New movies and series</span>
                  {providerPending ? <span className="tantalar-global-search__state">Searching…</span> : null}
                </div>
                <ul role="presentation" className="tantalar-global-search__list">{providerOptions.map(renderOption)}</ul>
                {query.length < PROVIDER_MIN_CHARS ? (
                  <p className="tantalar-global-search__note">Type {PROVIDER_MIN_CHARS} or more characters to search TMDB</p>
                ) : provider.isError && providerCurrent && !provider.isFetching ? (
                  <p className="tantalar-global-search__note" data-testid="global-search-provider-error">
                    {providerError(provider.error)}{" "}
                    {(provider.error as { code?: string } | null)?.code === "rate_limited" ? null : (
                      <button type="button" className="tantalar-global-search__retry" onMouseDown={keepFocus} onClick={() => void provider.refetch()}>Try again</button>
                    )}
                  </p>
                ) : !providerPending && providerOptions.length === 0 ? (
                  <p className="tantalar-global-search__note">{providerItems?.length ? "All matches are already in your library" : "No new titles match"}</p>
                ) : null}
              </section>}
              <ul role="presentation" className="tantalar-global-search__list tantalar-global-search__list--footer">
                {options.filter((option) => option.type === "discover").map(renderOption)}
              </ul>
            </div>
          )}
          {query.length >= PROVIDER_MIN_CHARS ? (
            <p className="tantalar-global-search__privacy" data-testid="global-search-privacy">
              {localOnly ? "This search stays on your server unless you select Discover." : `${privacyNote(metadata.data)} Typing never adds or downloads a title.`}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
