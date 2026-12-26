/**
 * Favourite and playlist actions for one title. `MediaListActions` renders
 * only Mantine `Menu.Item` children, so any card menu can include it.
 */
import { Menu } from "@mantine/core";
import { IconArrowClockwise, IconCheckmark, IconHeart, IconHeartFill, IconPlus } from "symbols-react";
import type { LibraryItem } from "../api";
import { matchesEntry } from "./lists";
import { useMediaLists } from "./MediaLists";

const ICON = { width: 14, height: 14, fill: "currentColor", "aria-hidden": true } as const;

export function MediaListActions({ item }: { item: LibraryItem }) {
  const lists = useMediaLists();
  if (!lists) return null;
  if (lists.status === "error") {
    return (
      <>
        <Menu.Label>Could not load your favourites and playlists</Menu.Label>
        <Menu.Item leftSection={<IconArrowClockwise {...ICON} />} onClick={lists.retry}>Try again</Menu.Item>
      </>
    );
  }
  const favourite = lists.isFavourite(item);
  const unavailable = lists.status !== "ready";
  return (
    <>
      <Menu.Item leftSection={favourite ? <IconHeartFill {...ICON} /> : <IconHeart {...ICON} />} disabled={unavailable}
        data-testid="media-list-favourite" onClick={() => lists.toggleFavourite(item)}>
        {favourite ? "Remove from Favourites" : "Add to Favourites"}
      </Menu.Item>
      <Menu.Divider />
      <Menu.Label>Playlists</Menu.Label>
      {lists.playlists.playlists.map((playlist) => {
        const member = playlist.entries.find((entry) => matchesEntry(entry, item));
        return (
          <Menu.Item key={playlist.id} disabled={unavailable} className="tantalar-media-list-action"
            leftSection={member ? <IconCheckmark {...ICON} /> : <span className="tantalar-media-list-action__spacer" aria-hidden="true" />}
            aria-label={member ? `Remove ${item.title} from ${playlist.name}` : `Add ${item.title} to ${playlist.name}`}
            onClick={() => member ? lists.removeFromPlaylist(playlist, member.fileId, item.title) : lists.addToPlaylist(playlist, item)}>
            <span className="tantalar-media-list-action__name">{playlist.name}</span>
          </Menu.Item>
        );
      })}
      <Menu.Item leftSection={<IconPlus {...ICON} />} disabled={unavailable} onClick={() => lists.openCreate(item)}>
        New playlist…
      </Menu.Item>
    </>
  );
}
