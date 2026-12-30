/**
 * The Edit menu on Media cards and the title page. Everyone can open details
 * and play. Administrators also get the metadata tools, in place: manual
 * metadata edits, a match correction for the card's file, and a refresh that
 * keeps manual fields and asks before it changes reviewed fields. They use the
 * Control endpoints, and the server checks the role again.
 *
 * Callers can add their own `Menu.Item` children, for example list actions.
 *
 * A page shows one button for each card, and most of them are never pressed. So a card
 * draws only the button. The first press mounts the menu and its dialogs, and they stay.
 */
import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ActionIcon, Button, Group, Menu, Modal, Stack, Text } from "@mantine/core";
import { IconArrowClockwise, IconArrowLeftArrowRight, IconInfoCircle, IconPencil, IconPhoto, IconPlayFill, IconTextAlignleft, IconWrenchAndScrewdriver } from "symbols-react";
import { api, type LibraryItem, type MetadataReview } from "../api";
import { show } from "../notifications";
import { MediaListActions } from "./MediaListActions";
import { MediaMetadataDialog, managedIdOf, type MetadataMode } from "./MediaMetadataDialog";
import { openTitle, titleHref } from "./title-link";
import { managedTitleHref, matchingHref } from "../shell/control-routes";
import { ContinueWatchingMenuItems, useContinueWatchingActions, WatchedMenuItem } from "./watched";
import "./title-page.css";

/** True when the signed-in account may use administrator metadata tools. */
export const MediaAccessContext = createContext(false);

const icon = (Icon: typeof IconPencil) => <Icon width={14} height={14} fill="currentColor" aria-hidden="true" />;

interface CardMenuProps {
  item: LibraryItem;
  /** On a Continue watching card: progress actions replace the movie watched toggle. */
  continueWatching?: { durationMs: number; nextEpisode?: string };
  /** Correct match changes every file of the show, also when `item` is one file. */
  seriesGroup?: boolean;
  /** Extra `Menu.Item` actions shown after Play and Details. */
  children?: ReactNode;
  /** Hide the Details action on the title page itself. */
  details?: boolean;
}

export function MediaCardMenu({ className, ...props }: CardMenuProps & { className?: string }) {
  const id = useId();
  const [used, setUsed] = useState(false);
  const [opened, setOpened] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <ActionIcon ref={button} variant="default" radius="xl" size="md" className={`tantalar-media-card-menu${className ? ` ${className}` : ""}`}
        id={`${id}-target`} aria-haspopup="menu" aria-expanded={opened} aria-controls={opened ? `${id}-dropdown` : undefined} data-expanded={opened || undefined}
        aria-label={`Edit ${props.item.title}`} title="Edit" data-title-trigger={triggerOf(props.item)} loading={refreshing}
        onClick={() => { if (used) setOpened(!opened); else setUsed(true); }}>
        <IconPencil aria-hidden="true" />
      </ActionIcon>
      {used ? <CardMenu {...props} id={id} button={button} opened={opened} setOpened={setOpened} refreshing={refreshing} setRefreshing={setRefreshing} /> : null}
    </>
  );
}

const triggerOf = (item: LibraryItem) => `menu:${item.fileId}`;

/** Gives the menu a button that is already on the page. */
function ButtonOnPage({ button, ref }: { button: RefObject<HTMLButtonElement | null>; ref?: Ref<HTMLButtonElement> }) {
  useLayoutEffect(() => {
    if (typeof ref === "function") ref(button.current);
  }, [button, ref]);
  return null;
}

function CardMenu({ item, children, details = true, seriesGroup, continueWatching, id, button, opened, setOpened, refreshing, setRefreshing }: CardMenuProps & {
  /** The menu takes the ids of its button and its list from this. */
  id: string;
  button: RefObject<HTMLButtonElement | null>;
  opened: boolean;
  setOpened: (opened: boolean) => void;
  refreshing: boolean;
  setRefreshing: (refreshing: boolean) => void;
}) {
  // The list mounts one step after the menu, and the menu opens one time after both. Then it fades in, and it knows which control gets the focus back.
  const [step, setStep] = useState<"menu" | "list" | "ready">("menu");
  useLayoutEffect(() => {
    if (step === "menu") setStep("list");
    if (step === "list") { setStep("ready"); setOpened(true); }
  }, [step, setOpened]);
  const canManage = useContext(MediaAccessContext);
  const client = useQueryClient();
  const [review, setReview] = useState<MetadataReview | null>(null);
  const [metadata, setMetadata] = useState<MetadataMode | null>(null);
  // Held here, not in the dropdown, so a pending action survives a closed menu.
  const continueActions = useContinueWatchingActions(item, continueWatching?.durationMs ?? 0);
  const managedId = managedIdOf(item);
  // Files found on disk without a managed title have no management page.
  const managed = !item.itemKey.startsWith("existing:");

  const refresh = async (reviewToken?: string) => {
    setRefreshing(true);
    try {
      await api.refreshManagedMedia(item.kind, managedId, reviewToken);
      setReview(null);
      show({ key: `metadata:${item.fileId}`, severity: "success", title: "Metadata refreshed", message: `${item.title} metadata refreshed. Manual fields were kept.` });
      await client.invalidateQueries({ queryKey: ["library"] });
    } catch (error) {
      const pending = (error as { review?: MetadataReview }).review;
      if (pending) { setReview(pending); return; }
      setReview(null);
      show({
        key: `metadata:${item.fileId}`, severity: "error", title: "Metadata not refreshed",
        message: `${error instanceof Error ? error.message : "The refresh failed."} Correct the match in Control.`,
        // Matching opens the match pane of this file.
        route: { name: "admin", area: "media", child: "matching", matching: { fileId: item.fileId } }, actionLabel: "Correct match",
      });
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <>
      {/* Continue watching cards fit "Remove from Continue watching" on one line; media.css keeps the viewport limit. */}
      <Menu position="bottom-end" shadow="md" width={continueWatching ? 288 : 252} withinPortal id={id} opened={opened} onChange={setOpened}>
        <Menu.Target><ButtonOnPage button={button} /></Menu.Target>
        <Menu.Dropdown className="tantalar-media-menu" data-continue={continueWatching ? true : undefined} aria-label={`Actions for ${item.title}`}>
          <Menu.Item component="a" href={`#/watch/${encodeURIComponent(item.fileId)}`} leftSection={icon(IconPlayFill)}>Play</Menu.Item>
          {details ? (
            <Menu.Item component="a" href={titleHref(item.fileId)} leftSection={icon(IconInfoCircle)}
              onClick={(event) => openTitle(client, item, triggerOf(item), event)}>
              Details
            </Menu.Item>
          ) : null}
          <MediaListActions item={item} />
          {continueWatching ? <ContinueWatchingMenuItems actions={continueActions} next={Boolean(continueWatching.nextEpisode)} /> : <WatchedMenuItem item={item} />}
          {children}
          {canManage ? <>
            <Menu.Divider />
            <Menu.Label>Metadata</Menu.Label>
            <Menu.Item leftSection={icon(IconTextAlignleft)} onClick={() => setMetadata("edit")}>Edit metadata…</Menu.Item>
            <Menu.Item leftSection={icon(IconArrowLeftArrowRight)} onClick={() => setMetadata("match")}>Correct match…</Menu.Item>
            <Menu.Item leftSection={icon(IconArrowClockwise)} disabled={refreshing} onClick={() => void refresh()}>Refresh metadata</Menu.Item>
            {managed ? <Menu.Item component="a" href={managedTitleHref(item.kind, managedId, "artwork")} leftSection={icon(IconPhoto)}>Change artwork</Menu.Item> : null}
            <Menu.Item component="a" href={managed ? managedTitleHref(item.kind, managedId, "files") : matchingHref({ fileId: item.fileId })} leftSection={icon(IconWrenchAndScrewdriver)}>Manage files in Control</Menu.Item>
          </> : null}
        </Menu.Dropdown>
      </Menu>
      {canManage ? <MediaMetadataDialog item={item} {...(seriesGroup === undefined ? {} : { seriesGroup })} mode={metadata} onModeChange={setMetadata} onClose={() => setMetadata(null)} returnFocus={button} /> : null}
      <Modal opened={review !== null} onClose={() => setReview(null)} title="Review metadata changes" centered className="tantalar-media-review">
        <Stack gap="md">
          <Text size="sm" c="dimmed">The provider changed fields that were reviewed before. Manual fields stay as they are.</Text>
          <dl className="tantalar-media-review__changes">
            {review?.changes.map((change) => (
              <div key={change.label}>
                <dt>{change.label}</dt>
                <dd><span>Current</span> {change.before}</dd>
                <dd><span>Provider</span> {change.after}</dd>
              </div>
            ))}
          </dl>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setReview(null)}>Keep current metadata</Button>
            <Button loading={refreshing} onClick={() => review && void refresh(review.token)}>Apply changes</Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
