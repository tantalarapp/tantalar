/**
 * Links to the Media title page (`#/title/<fileId>`). Opening a title from a
 * card seeds its data, so the page renders without a full library request,
 * and records the trigger, so Back can return focus to it.
 *
 * The record belongs to one title and one history entry. A direct link, a
 * different title or a new account never reuses it: Back then opens
 * Home instead of leaving Media through browser history.
 */
import { useEffect, type MouseEvent } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { LibraryItem } from "../api";

export const titleHref = (fileId: string) => `#/title/${encodeURIComponent(fileId)}`;
export const titleQueryKey = (fileId: string) => ["library", "title", fileId] as const;

let opened: { fileId: string; trigger: string; entry: number } | null = null;
let sequence = 0;
let focusTarget: string | null = null;

/** Keep modified clicks native. Only a same-tab visit owns a return target. */
export function openTitle(client: QueryClient, item: LibraryItem, trigger: string, event?: MouseEvent) {
  if (event && (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
  event?.preventDefault();
  client.setQueryData(titleQueryKey(item.fileId), item);
  visitTitle(item.fileId, titleHref(item.fileId), trigger);
}

export function visitTitle(fileId: string, href: string, trigger: string) {
  opened = { fileId, trigger, entry: ++sequence };
  // History length includes forward entries, so it cannot identify this visit.
  const oldURL = window.location.href;
  window.history.pushState({ mediaTitleEntry: opened.entry }, "", href);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: window.location.href }));
}

export function titleReturn(fileId: string): string | null {
  return opened?.fileId === fileId && window.history.state?.mediaTitleEntry === opened.entry ? opened.trigger : null;
}

/** Leave the title page; the next Media page focuses `trigger` when it renders it. */
export function leaveTitle(trigger: string) {
  opened = null;
  focusTarget = trigger;
}

/** Forget every return record, for example when the account changes. */
export function clearTitleReturn() {
  opened = null;
  focusTarget = null;
}

/** After Back, focus the control that opened the title, or the page heading. */
export function useTitleReturnFocus(ready: boolean) {
  useEffect(() => {
    if (!ready || !focusTarget) return;
    const target = document.querySelector<HTMLElement>(`[data-title-trigger="${CSS.escape(focusTarget)}"]`)
      ?? document.querySelector<HTMLElement>("#main-content h1");
    focusTarget = null;
    if (!target) return;
    if (!target.matches("a[href],button,[tabindex]")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  });
}
