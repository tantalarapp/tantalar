/**
 * Watched state for the signed-in viewer. A movie counts with every version
 * and an episode with every file. Playback marks a title watched at the end;
 * these controls change it by hand. A show is watched when every episode is,
 * so the controls work on movies and episodes only, never on a whole show.
 * Continue watching cards also reset or remove saved progress.
 *
 * After a change the Media library, saved positions and My activity reload,
 * so cards, filters, Continue watching and Resume show the new state.
 */
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ActionIcon, Menu } from "@mantine/core";
import { IconArrowCounterclockwise, IconCheckmark, IconCheckmarkCircle, IconCheckmarkCircleFill, IconXmarkCircle } from "symbols-react";
import { api, type LibraryItem } from "../api";
import { show } from "../notifications";
import "./watched.css";

/** True for a card that stands for one movie or for one whole show (a Series page row). */
export function showsWatchedMark(item: Pick<LibraryItem, "kind" | "episodeCount">): boolean {
  return item.kind === "movie" || item.episodeCount !== undefined;
}

export function useWatchedToggle(item: Pick<LibraryItem, "fileId" | "title" | "watched">) {
  const client = useQueryClient();
  // Show the requested state at once; the reloaded library confirms it.
  const [requested, setRequested] = useState<boolean | null>(null);
  const watched = requested ?? item.watched === true;
  const toggle = async () => {
    if (requested !== null) return;
    const next = !watched;
    setRequested(next);
    try {
      await api.setWatched(item.fileId, next);
      await Promise.all([
        client.invalidateQueries({ queryKey: ["library"] }),
        client.invalidateQueries({ queryKey: ["resume"] }),
        client.invalidateQueries({ queryKey: ["watch-history"] }),
      ]);
    } catch (error) {
      show({
        key: `watched:${item.fileId}`, severity: "error", title: "Watched state not saved",
        message: `${item.title} is still ${next ? "unwatched" : "watched"}. ${error instanceof Error ? error.message : "Try again."}`,
      });
    } finally {
      setRequested(null);
    }
  };
  return { watched, pending: requested !== null, toggle };
}

/** A small check on the poster of a watched movie or a fully watched show. */
export function WatchedMark({ item }: { item: LibraryItem }) {
  if (item.watched !== true || !showsWatchedMark(item)) return null;
  return (
    <span className="tantalar-watched-mark" title="Watched">
      <IconCheckmark aria-hidden="true" />
      <span className="tantalar-visually-hidden">Watched</span>
    </span>
  );
}

/** Mark as watched or unwatched, in the Edit menu of a movie. Shows and episodes have their own controls. */
export function WatchedMenuItem({ item }: { item: LibraryItem }) {
  const { watched, pending, toggle } = useWatchedToggle(item);
  if (item.kind !== "movie") return null;
  return (
    <Menu.Item leftSection={<IconCheckmarkCircle width={14} height={14} fill="currentColor" aria-hidden="true" />}
      disabled={pending} onClick={() => void toggle()}>
      {watched ? "Mark as unwatched" : "Mark as watched"}
    </Menu.Item>
  );
}

type ContinueAction = "watched" | "unwatched" | "remove";
const MENU_ICON = { width: 14, height: 14, fill: "currentColor", "aria-hidden": true } as const;

/**
 * The actions of one Continue watching card: a movie or one episode.
 * Mark as watched leaves the row (the server clears the saved position).
 * Mark as unwatched clears the watched state, when set, and then the position.
 * Remove clears the position only and keeps the watched state.
 *
 * Unwatch runs before the reset: if the reset fails, the card stays and offers
 * the action again. The queries reload also after a failure, so the cards show
 * the saved state. The card menu holds this state, so a closed and reopened
 * menu still shows the action in progress.
 */
export function useContinueWatchingActions(item: Pick<LibraryItem, "fileId" | "title" | "watched">, durationMs: number) {
  const client = useQueryClient();
  const [pending, setPending] = useState<ContinueAction | null>(null);
  const watched = item.watched === true;
  const run = async (action: ContinueAction) => {
    if (pending !== null) return;
    setPending(action);
    let unwatched = false;
    try {
      if (action === "watched") {
        await api.setWatched(item.fileId, true);
      } else {
        if (action === "unwatched") {
          // Another device may have changed the mark since Home loaded.
          await api.setWatched(item.fileId, false);
          unwatched = true;
        }
        await api.setResume(item.fileId, 0, durationMs, true);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Try again.";
      show({
        key: `continue:${item.fileId}`, severity: "error",
        title: unwatched ? "Progress not reset" : action === "remove" ? "Not removed from Continue watching" : "Watched state not saved",
        message: action === "watched" ? `${item.title} is still unwatched. ${reason}`
          : action === "remove" ? `${item.title} is still in Continue watching. ${reason}`
          : unwatched ? `${item.title} is unwatched, but its progress was not reset. ${reason}`
          : `${item.title} keeps its ${watched ? "watched state and " : ""}progress. ${reason}`,
      });
    } finally {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["library"] }),
        client.invalidateQueries({ queryKey: ["resume"] }),
        client.invalidateQueries({ queryKey: ["watch-history"] }),
      ]);
      setPending(null);
    }
  };
  return { watched, pending, run };
}

/** The Continue watching group of a card's Edit menu. */
export function ContinueWatchingMenuItems({ actions: { watched, pending, run }, next }: { actions: ReturnType<typeof useContinueWatchingActions>; next: boolean }) {
  return (
    <>
      <Menu.Divider />
      <Menu.Label>Continue watching</Menu.Label>
      {watched ? null : (
        <Menu.Item leftSection={<IconCheckmarkCircle {...MENU_ICON} />} disabled={pending !== null} onClick={() => void run("watched")}>
          Mark as watched
        </Menu.Item>
      )}
      {next ? null : (
        <Menu.Item leftSection={<IconArrowCounterclockwise {...MENU_ICON} />} disabled={pending !== null} onClick={() => void run("unwatched")}>
          Mark as unwatched
        </Menu.Item>
      )}
      <Menu.Item leftSection={<IconXmarkCircle {...MENU_ICON} />} disabled={pending !== null} onClick={() => void run("remove")}>
        Remove from Continue watching
      </Menu.Item>
    </>
  );
}

/**
 * A round toggle for the title page and episode rows. The label names the
 * title and `aria-pressed` gives the state, as Favourite does.
 */
export function WatchedToggle({ item, label, className, size = 18 }: {
  item: Pick<LibraryItem, "fileId" | "title" | "watched">;
  /** The accessible name, for example the episode number and title. */
  label: string;
  className?: string;
  size?: number;
}) {
  const { watched, pending, toggle } = useWatchedToggle(item);
  return (
    <ActionIcon variant="default" radius="xl" className={`tantalar-watched-toggle${className ? ` ${className}` : ""}`}
      aria-label={`Watched: ${label}`} aria-pressed={watched} title={watched ? "Mark as unwatched" : "Mark as watched"}
      data-pending={pending || undefined} onClick={() => void toggle()}>
      <span className="tantalar-watched-toggle__swap" aria-hidden="true">
        <IconCheckmarkCircle data-on={!watched} width={size} height={size} fill="currentColor" />
        <IconCheckmarkCircleFill data-on={watched} width={size} height={size} fill="currentColor" />
      </span>
    </ActionIcon>
  );
}

/** The Movies and Series filter. The server reads `filter_watched`; a show is watched when every episode is. */
export const WATCHED_FILTER = {
  id: "watched", label: "Watch status",
  options: [{ value: "Unwatched", label: "Unwatched" }, { value: "Watched", label: "Watched" }],
} as const;
