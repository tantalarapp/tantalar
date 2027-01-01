/**
 * The way back from the page of a managed title to its place in the Managed
 * titles list. The history entry of the title holds the place, so a reload,
 * the Back button of the browser and a visit to another page all keep it.
 *
 * The place holds the whole query of the list. A new filter needs no change
 * here. The list keeps its sort and its layout as preferences of the account.
 *
 * An entry without a place (a direct link) leads to the start of the list.
 */
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CollectionUserContext } from "../admin/collection-user-context";
import type { ExplorerQuery } from "../admin/DenseGrid";
import { patchHistoryState } from "../player/return";

export const MANAGED_LIST_HREF = "#/admin/media/managed";
const isList = (hash: string) => /^#\/?admin\/media\/managed\/?(\?|$)/.test(hash);
/** The kind and the encoded ID of the title that a title page or its release search shows. */
const titleOf = (hash: string) => /^#\/?admin\/media\/(?:managed|releases)\/((?:movie|series)\/[^/?]+)/.exec(hash)?.[1];

interface ListPlace {
  readonly user: string | null;
  readonly query: ExplorerQuery;
  /** The title that the person opened, as in its address. */
  readonly title: string;
  readonly scroll: number;
  /** The distance of the title from the top of the window. The space above the rows can change, for example with the filters. */
  readonly top?: number;
}

/** The row or card of a title in the list. */
const rowOf = (title: string) => document
  .querySelector(`[data-testid="managed-titles-grid"] a[href="${CSS.escape(`${MANAGED_LIST_HREF}/${title}`)}"]`)?.closest<HTMLElement>("[tabindex='0']");

/** The list on screen, as it is now. */
let list: Pick<ListPlace, "user" | "query"> | null = null;
/** The title in the quick panel, with its distance from the top of the window before the panel opened. */
let panel: Pick<ListPlace, "title" | "top"> | null = null;
/** The place that the open title page leads back to. */
let kept: ListPlace | undefined = window.history.state?.managedList;
/** The place that the list opens at. */
let arriving: ListPlace | undefined;

const topOf = (title: string) => rowOf(title)?.getBoundingClientRect().top;

/** The person opens a title in the quick panel, or closes the panel. The open panel makes the list narrower, which moves the title. */
export function trackQuickPanel(item: { readonly kind: string; readonly id: string } | null) {
  const title = item && `${item.kind}/${encodeURIComponent(item.id)}`;
  panel = title ? { title, top: topOf(title) } : null;
}

/** Follow one navigation, before the next page renders. */
export function trackManagedList(oldURL: string) {
  const from = oldURL.includes("#") ? oldURL.slice(oldURL.indexOf("#")) : "";
  const title = titleOf(window.location.hash);
  const left = titleOf(from) ? kept : undefined;
  arriving = isList(window.location.hash) ? left : undefined;
  if (!title) {
    kept = undefined;
    if (titleOf(from) && isList(window.location.hash) && !arriving) window.scrollTo({ top: 0, behavior: "instant" });
    return;
  }
  if (isList(from) && list) {
    kept = { ...list, title, scroll: window.scrollY, top: panel?.title === title ? panel.top : topOf(title) };
    // A title that is already loaded renders at once, and would start in its middle.
    window.scrollTo({ top: 0, behavior: "instant" });
  } else {
    // The release search of a title belongs to the same visit. Another title does not.
    kept = window.history.state?.managedList ?? (titleOf(from) === title ? left : undefined);
  }
  if (kept) patchHistoryState({ managedList: kept });
}

/** The place that the list opens at, or nothing when the person did not come from a title. */
export function useManagedListPlace(): ListPlace | undefined {
  const user = useContext(CollectionUserContext);
  return useState(() => arriving?.user === user ? arriving : undefined)[0];
}

/** Remember the query of the list. When its rows are `ready`, go to the scroll position and the title of `place` once. */
export function useManagedListReturn(place: ListPlace | undefined, query: ExplorerQuery, active: boolean, ready: boolean) {
  const user = useContext(CollectionUserContext);
  const restored = useRef(!place);

  useEffect(() => {
    if (active) list = { user, query };
  }, [active, user, query]);

  useLayoutEffect(() => {
    if (restored.current || !place || !active || !ready) return;
    restored.current = true;
    // The person already uses the page.
    if (document.activeElement && document.activeElement !== document.body) return;
    const row = rowOf(place.title);
    const top = row && place.top !== undefined ? window.scrollY + row.getBoundingClientRect().top - place.top : place.scroll;
    window.scrollTo({ top, behavior: "instant" });
    if (row) {
      row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: "nearest" });
      return;
    }
    // The title is gone, or it no longer matches the filters.
    const heading = document.querySelector<HTMLElement>("#main-content h1");
    if (heading) heading.tabIndex = -1;
    heading?.focus({ preventScroll: true });
  }, [place, active, ready]);
}
