/**
 * Continuous scrolling for Media collections.
 *
 * Every request is one bounded page. The DOM holds a window of at most
 * MAX_PAGES consecutive pages: near either end, the next page in that
 * direction loads and the page furthest away leaves. A jump moves the window
 * to the page that holds an offset of the full result and scrolls that row to
 * the top. Rows above it load when the reader scrolls up.
 *
 * A page joins the window only after it has arrived, so rows on screen never
 * turn into placeholders. When rows change above the viewport, the first
 * visible row keeps its place on screen.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useQueries, useQueryClient, type QueryKey } from "@tanstack/react-query";

export const PAGE_SIZE = 60;
export const MAX_PAGES = 6;
/** Start the next fetch this far before the reader reaches the end of the rows. */
const PREFETCH_MARGIN = "1200px 0px";

export interface WindowPage<T> {
  readonly items: readonly T[];
  readonly total?: number;
}

interface WindowState {
  readonly key: string;
  readonly first: number;
  readonly last: number;
  /** A row offset to scroll to after the next render, or "top" for the start of the list. */
  readonly target: number | "top" | null;
}

/** The element that scrolls the page: the nearest scrolling ancestor, else the document. */
export function scroller(element: Element): Element {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * The bottom edge of the fixed app header, so "visible" means below it. The
 * header is measured: its offset variable is not set on the document root.
 */
export function headerOffset(): number {
  const header = document.querySelector(".mantine-AppShell-header");
  if (header) return Math.max(0, header.getBoundingClientRect().bottom);
  const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--app-shell-header-offset"));
  return Number.isFinite(value) ? value : 0;
}

/**
 * A row that shows this much or less below the header does not count as
 * visible. A jump leaves 16px (the rows' scroll-margin) between the header and
 * its row; in the list layout the row above fills that space.
 */
const VISIBLE_SLACK = 20;

/**
 * The first row whose bottom edge is more than VISIBLE_SLACK below `top`. In a
 * grid, the rows of one line share a bottom edge, so this is the first tile of
 * the top line. Rows are in document order, so a binary search finds it.
 */
export function firstVisibleRow(root: HTMLElement | null, top = headerOffset(), preferred?: number): HTMLElement | null {
  const list = root ? root.querySelectorAll<HTMLElement>("[data-index]") : [];
  let low = 0;
  let high = list.length - 1;
  let found: HTMLElement | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const row = list[middle]!;
    if (row.getBoundingClientRect().bottom > top + VISIBLE_SLACK) { found = row; high = middle - 1; } else low = middle + 1;
  }
  // A jump may land partway across a line, or too near the end to align
  // with the header. In either case keep the requested tile as the anchor.
  if (found && preferred !== undefined && preferred > Number(found.dataset.index)) {
    const target = root?.querySelector<HTMLElement>(`[data-index="${preferred}"]`);
    if (target) {
      if (target.getBoundingClientRect().bottom === found.getBoundingClientRect().bottom) return target;
      const scroll = scroller(target);
      if (scroll.clientHeight && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1) return target;
    }
  }
  return found;
}

/**
 * Call `onReach` while the returned ref's element is within the prefetch
 * margin of the viewport. The observer attaches when the element mounts, and
 * again after each `revision`, so a short page keeps loading.
 */
export function useSentinel(onReach: () => void, enabled: boolean, revision: unknown): (node: Element | null) => void {
  const reach = useRef(onReach);
  reach.current = onReach;
  const [node, setNode] = useState<Element | null>(null);
  useEffect(() => {
    if (!enabled || !node || typeof IntersectionObserver === "undefined") return;
    // A new observer reports the current state at once.
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) reach.current();
    }, { rootMargin: PREFETCH_MARGIN });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, enabled, revision]);
  return setNode;
}

export interface WindowedPages<T, P> {
  /** Rows of the loaded window, in result order. */
  readonly items: readonly T[];
  /** The result offset of items[0]. */
  readonly firstIndex: number;
  readonly total: number | undefined;
  /** The newest page response on screen, for its facets and index. During a new search it still describes the rows on screen. */
  readonly latest: P | undefined;
  /** True until the first page of the current result has arrived. */
  readonly loading: boolean;
  /** True while a page is on its way. */
  readonly fetching: boolean;
  readonly error: Error | null;
  readonly retry: () => void;
  readonly hasBefore: boolean;
  readonly hasAfter: boolean;
  readonly loadBefore: () => void;
  readonly loadAfter: () => void;
  /** Bring the row at `offset` of the full result to the top of the viewport. */
  readonly jumpTo: (offset: number) => void;
  /** Wraps the rows; each row carries data-index with its result offset. */
  readonly rootRef: RefObject<HTMLDivElement | null>;
}

/**
 * Bounded pages of one sorted, filtered result. `baseKey` names the result
 * without the page. A new key starts again at `startOffset`.
 */
export function useWindowedPages<T, P extends WindowPage<T>>({ baseKey, fetchPage, startOffset = 0, pageSize = PAGE_SIZE }: {
  baseKey: QueryKey;
  fetchPage: (page: number, signal: AbortSignal) => Promise<P>;
  startOffset?: number;
  pageSize?: number;
}): WindowedPages<T, P> {
  const client = useQueryClient();
  const key = JSON.stringify(baseKey);
  const [state, setState] = useState<WindowState | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [error, setError] = useState<Error | null>(null);
  const [inFlight, setInFlight] = useState(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const startRef = useRef(startOffset);
  startRef.current = startOffset;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const anchor = useRef<{ index: string; top: number } | null>(null);
  // Only the latest search or jump can move the window, even if an older
  // request finishes last. Queries for adjacent pages share this number.
  const navigation = useRef(0);
  const busy = useRef(new Set<string>());
  const failed = useRef<() => void>(() => undefined);
  const pageOf = useCallback((offset: number) => Math.floor(Math.max(0, offset) / pageSize) + 1, [pageSize]);

  const pageQuery = useCallback((resultKey: string, page: number) => ({
    queryKey: [...(JSON.parse(resultKey) as unknown[]), "page", page, pageSize],
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchRef.current(page, signal),
    staleTime: 30_000,
    // Pages outside the window leave the cache soon, so long sessions stay bounded.
    gcTime: 60_000,
  }), [pageSize]);

  /** Remember the first visible row before rows change above it. */
  const keepAnchor = () => {
    const row = firstVisibleRow(rootRef.current);
    anchor.current = row ? { index: row.dataset.index!, top: row.getBoundingClientRect().top } : null;
  };

  /**
   * Fetch one page of the current result, then apply `next` to the window.
   * The rows on screen stay until the page arrives. A page of an older result is dropped.
   */
  const load = useCallback((page: number, tag: string, next: (current: WindowState | null) => WindowState | null, keep = false) => {
    const request = navigation.current;
    const job = `${request}:${key}\u0000${tag}\u0000${page}`;
    if (busy.current.has(job)) return;
    busy.current.add(job);
    setError(null);
    setInFlight((count) => count + 1);
    client.fetchQuery(pageQuery(key, page)).then(() => {
      if (request !== navigation.current) return;
      const current = stateRef.current;
      if (tag !== "reset" && current?.key !== key) return;
      const updated = next(current);
      if (!updated || updated === current) return;
      if (keep) keepAnchor();
      stateRef.current = updated;
      setState(updated);
    }, (reason: unknown) => {
      if (request !== navigation.current) return;
      failed.current = () => load(page, tag, next, keep);
      setError(reason instanceof Error ? reason : new Error(String(reason)));
    }).finally(() => {
      busy.current.delete(job);
      setInFlight((count) => count - 1);
    });
  }, [client, key, pageQuery]);

  // A new result (search, sort or filter) starts again at the start offset.
  useEffect(() => {
    navigation.current++;
    const start = startRef.current;
    const page = pageOf(start);
    load(page, "reset", (current) => ({ key, first: page, last: page, target: start > 0 ? start : current ? "top" : null }));
  }, [key, load, pageOf]);

  const pages = state ? Array.from({ length: state.last - state.first + 1 }, (_, i) => state.first + i) : [];
  const results = useQueries({ queries: pages.map((page) => pageQuery(state!.key, page)) });
  const loaded = results.map((result) => result.data as P | undefined);
  const items = loaded.flatMap((page) => page?.items ?? []);
  const latest = [...loaded].reverse().find(Boolean);
  const total = latest?.total;
  const lastPage = total === undefined ? 1 : Math.max(1, Math.ceil(total / pageSize));
  const current = state?.key === key ? state : null;

  const loadAfter = useCallback(() => {
    if (!current || current.last >= lastPage) return;
    const page = current.last + 1;
    load(page, "after", (now) => !now || now.last + 1 !== page ? now
      : { ...now, last: page, first: Math.max(now.first, page - MAX_PAGES + 1), target: null }, true);
  }, [current, lastPage, load]);

  const loadBefore = useCallback(() => {
    if (!current || current.first <= 1) return;
    const page = current.first - 1;
    load(page, "before", (now) => !now || now.first - 1 !== page ? now
      : { ...now, first: page, last: Math.min(now.last, page + MAX_PAGES - 1), target: null }, true);
  }, [current, load]);

  const jumpTo = useCallback((offset: number) => {
    if (!current) return;
    navigation.current++;
    setError(null);
    const target = Math.max(0, Math.min(offset, (total ?? 1) - 1));
    const page = pageOf(target);
    if (page >= current.first && page <= current.last) {
      const updated = { ...current, target };
      stateRef.current = updated;
      setState(updated);
      return;
    }
    load(page, "jump", (now) => now && { ...now, first: page, last: page, target });
  }, [current, total, load, pageOf]);

  // Scroll to a jump target, or keep the first visible row where it was.
  useLayoutEffect(() => {
    if (!state) return;
    const root = rootRef.current;
    if (state.target !== null) {
      const target = state.target;
      anchor.current = null;
      const settled = { ...state, target: null };
      stateRef.current = settled;
      setState(settled);
      if (!root) return;
      if (target === "top") {
        if (root.getBoundingClientRect().top < headerOffset()) root.scrollIntoView({ block: "start" });
      } else {
        root.querySelector<HTMLElement>(`[data-index="${target}"]`)?.scrollIntoView({ block: "start" });
      }
      return;
    }
    const kept = anchor.current;
    anchor.current = null;
    if (!kept || !root) return;
    const row = root.querySelector<HTMLElement>(`[data-index="${kept.index}"]`);
    if (!row) return;
    const delta = row.getBoundingClientRect().top - kept.top;
    if (Math.abs(delta) >= 1) scroller(root).scrollBy({ top: delta, behavior: "instant" as ScrollBehavior });
  }, [state]);

  return {
    items,
    firstIndex: state ? (state.first - 1) * pageSize : 0,
    total,
    latest,
    loading: !current,
    fetching: inFlight > 0,
    error,
    retry: () => failed.current(),
    hasBefore: Boolean(current && current.first > 1),
    hasAfter: Boolean(current && current.last < lastPage),
    loadBefore,
    loadAfter,
    jumpTo,
    rootRef,
  };
}
