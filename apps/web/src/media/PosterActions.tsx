/**
 * Play and Favourite controls over a Media poster, and the Watched mark. Pointer devices show them
 * on hover, keyboard focus shows them on focus, and touch devices show them
 * at all times. A saved favourite keeps its heart on the poster.
 *
 * Favourite uses the account lists from MediaLists, so a change saves to the
 * signed-in account. Outside the lists provider, or when the lists fail to
 * load, only Play shows. The Edit menu stays a separate control.
 */
import { IconHeart, IconHeartFill, IconPlayFill } from "symbols-react";
import type { LibraryItem } from "../api";
import { useMediaLists } from "./MediaLists";
import { WatchedMark } from "./watched";
import "./poster-actions.css";

export function PosterActions({ item, onPlay, shape = "poster", playFocusable = true }: {
  item: LibraryItem;
  /** Omit when the card itself plays, as on Continue watching. */
  onPlay?: () => void;
  /** Poster cards cover a 2:3 area and landscape cards a 16:9 area. Fill covers a positioned parent. */
  shape?: "poster" | "landscape" | "fill";
  /**
   * False where the same tile already has a labelled Play button for keyboard
   * and screen reader users. The poster button then serves pointers only.
   */
  playFocusable?: boolean;
}) {
  const lists = useMediaLists();
  const showFavourite = lists !== null && lists.status !== "error";
  const favourite = showFavourite && lists.isFavourite(item);
  return (
    <div className="tantalar-poster-actions" data-shape={shape} data-secondary-play={playFocusable ? undefined : true}>
      {onPlay ? (
        <button type="button" className="tantalar-poster-actions__play" aria-label={`Play ${item.title}`} onClick={onPlay}
          {...(playFocusable ? { "data-watch": item.fileId } : { tabIndex: -1, "aria-hidden": true })}>
          <IconPlayFill aria-hidden="true" />
          <span className="tantalar-poster-actions__label">Play</span>
        </button>
      ) : null}
      {showFavourite ? (
        <button type="button" className="tantalar-poster-actions__favourite" aria-label={`Favourite ${item.title}`}
          aria-pressed={favourite} title={favourite ? "Remove from Favourites" : "Add to Favourites"}
          disabled={lists.status !== "ready"} onClick={() => lists.toggleFavourite(item)}>
          <span className="tantalar-poster-actions__heart" aria-hidden="true">
            <IconHeart />
            <IconHeartFill />
          </span>
        </button>
      ) : null}
      <WatchedMark item={item} />
    </div>
  );
}
