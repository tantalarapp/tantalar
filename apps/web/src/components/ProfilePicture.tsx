import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Stack, Text } from "@mantine/core";
import { IconCheckmark, IconPhotoBadgePlus, IconSquareAndArrowDown, IconSquareAndArrowUp, IconTrash } from "symbols-react";
import { api, type UserAvatar } from "../api";
import { ActionNotice, useActionFeedback } from "./ActionNotice";
import { ConfirmDialog } from "./ConfirmDialog";
import "./profile-picture.css";

const ARTWORK = Object.entries(import.meta.glob<string>("../assets/profile-artwork/*.jpg", { eager: true, query: "?url", import: "default" }))
  .map(([path, url]) => ({ id: `default:${path.split("/").pop()!.replace(".jpg", "")}`, url, name: path.split("/").pop()!.replace(".jpg", "").replaceAll("-", " ") }));

/** A person without a picture gets one of the bundled pictures. The same name always gets the same one. */
function defaultPicture(name: string): string {
  const pictures = ARTWORK.filter(picture => picture.id !== "default:logo-cinematic");
  const hash = Array.from(name).reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)!) % 65521, 0);
  return pictures[hash % pictures.length]!.url;
}

export function ProfilePicture({ avatar, name, decorative = false }: { avatar?: UserAvatar; name: string; decorative?: boolean }) {
  return <span className="tantalar-profile-picture" data-preset={avatar?.url ? undefined : avatar?.preset ?? undefined}>
    <img src={avatar?.url ?? defaultPicture(name)} alt={decorative ? "" : `${name}'s profile picture`} />
  </span>;
}

const ACCEPT = "image/jpeg,image/png,image/webp";

function readPhoto(file: Blob): Promise<string> {
  if (file.size > 2 * 1024 * 1024 || !ACCEPT.split(",").includes(file.type)) {
    throw new Error("Choose a JPEG, PNG or WebP image up to 2 MB.");
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The image could not be read."));
    reader.readAsDataURL(file);
  });
}

async function albumPhoto(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not load this picture. Try again.");
  return response.blob();
}

/**
 * With `onPreview`, the page shows the picture itself (for example beside the
 * name), so the editor omits its own current-picture row.
 */
export function PictureEditor({ userId, username, avatar, onSaved, onPreview }: {
  userId: string;
  username: string;
  avatar?: UserAvatar;
  onSaved: (avatar: UserAvatar) => void;
  onPreview?: (draft: UserAvatar | undefined) => void;
}) {
  const qc = useQueryClient();
  const album = useQuery({ queryKey: ["profile-album"], queryFn: api.profileAlbum });
  const artwork = album.data ? [...ARTWORK.filter(picture => !album.data.hiddenDefaults.includes(picture.id)), ...album.data.pictures] : [];
  const [draft, setDraft] = useState<{ url: string; id?: string } | null>(null);
  const selected = artwork.find(picture => picture.id === draft?.id);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice, severity, revision] = useActionFeedback();
  const uploadInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  useEffect(() => { onPreview?.(draft ? { preset: null, url: draft.url } : undefined); }, [onPreview, draft]);
  // Another administrator may remove the picture while the confirmation is open.
  useEffect(() => {
    if (!selected || !album.data?.canManage) setConfirming(false);
  }, [selected, album.data?.canManage]);
  const upload = async (file: File) => {
    setBusy(true); setError(null);
    try { setDraft({ url: await readPhoto(file) }); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const save = async () => {
    if (!draft || busy) return;
    setBusy(true); setError(null);
    try {
      // Preview album artwork directly. Read the file only when saving a copy.
      const photo = draft.url.startsWith("data:") ? draft.url : await readPhoto(await albumPhoto(draft.url));
      const result = await api.saveUserAvatar(userId, { image: photo.split(",")[1]! });
      onSaved(result.avatar);
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ["profile", userId] });
      setNotice("Profile picture saved.");
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const importPictures = async (files: File[]) => {
    setBusy(true); setError(null);
    let imported = 0;
    try {
      for (const file of files) {
        const image = (await readPhoto(file)).split(",")[1]!;
        await api.importAlbumPicture(file.name.replace(/\.[^.]+$/, "").slice(0, 100), image);
        imported++;
      }
      setNotice(`${imported} picture${imported === 1 ? "" : "s"} imported.`);
    } catch (error) { setError(`${imported ? `${imported} imported. ` : ""}${(error as Error).message}`); }
    finally { await qc.invalidateQueries({ queryKey: ["profile-album"] }); setBusy(false); }
  };
  const deletePicture = async () => {
    if (!selected) return;
    setBusy(true); setError(null);
    try {
      await api.deleteAlbumPicture(selected.id);
      setConfirming(false);
      setDraft(null);
      await qc.invalidateQueries({ queryKey: ["profile-album"] });
      setNotice("Picture removed from the album.");
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  const exportPicture = async () => {
    if (!selected) return;
    setBusy(true); setError(null);
    try {
      const blob = await albumPhoto(selected.url);
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = `${selected.name.replace(/[^a-z0-9 _-]/gi, "-")}.${blob.type === "image/png" ? "png" : "jpg"}`;
      document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  return <Stack gap="md" className="tantalar-picture-editor">
    <ActionNotice message={notice} title="Profile" severity={severity} revision={revision} />
    {onPreview ? null : <div className="tantalar-picture-editor__current">
      <div className="tantalar-picture-editor__preview">
        <ProfilePicture avatar={draft ? { preset: null, url: draft.url } : avatar} name={username} />
      </div>
      <div><Text size="sm" fw={600}>Profile picture</Text><Text size="xs" c="dimmed">{draft ? "Unsaved selection" : "Current picture"}</Text></div>
    </div>}
    <div className="tantalar-picture-editor__album">
      <Group justify="space-between" gap="xs">
        <Text size="sm" fw={600}>Shared album</Text>
        {album.data?.canManage ? <>
          <input ref={importInput} hidden type="file" aria-label="Import album pictures" multiple accept={ACCEPT} disabled={busy}
            onChange={event => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              if (files.length) void importPictures(files);
            }} />
          <Button size="xs" variant="subtle" disabled={busy} onClick={() => importInput.current?.click()}
            leftSection={<IconSquareAndArrowDown aria-hidden="true" />}>Import pictures</Button>
        </> : null}
      </Group>
      {artwork.length ? <div role="group" aria-label="Choose an avatar" className="tantalar-picture-editor__choices">
        {artwork.map(({ id, url, name }, index) => (
          <button type="button" key={id} title={name} aria-label={`${name} avatar`} aria-pressed={selected?.id === id} disabled={busy}
            onKeyDown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const step = event.key === "ArrowLeft" ? -1 : 1;
              const buttons = event.currentTarget.parentElement!.querySelectorAll("button");
              buttons[(index + step + buttons.length) % buttons.length]?.focus();
            }}
            onClick={() => { setError(null); setDraft({ id, url }); }}>
            <img src={url} alt="" width="80" height="80" loading="lazy" />
            {selected?.id === id ? <span><IconCheckmark aria-hidden="true" /></span> : null}
          </button>
        ))}
      </div> : album.isError ? null : <Text size="sm" c="dimmed">{album.isPending ? "Loading profile album…" : "The profile album is empty."}</Text>}
      {album.isError ? <Group gap="xs" role="alert">
        <Text size="sm">Could not load the shared album.</Text>
        <Button size="xs" variant="default" onClick={() => void album.refetch()}>Retry</Button>
      </Group> : null}
    </div>
    <div className="tantalar-picture-editor__upload">
      <div>
        <Text size="sm" fw={600}>Personal photo</Text>
        <Text size="xs" c="dimmed">JPEG, PNG or WebP · 2 MB max · Square crop</Text>
      </div>
      <input ref={uploadInput} hidden type="file" aria-label="Upload photo" accept={ACCEPT} disabled={busy}
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void upload(file);
        }} />
      <Button variant="default" disabled={busy} onClick={() => uploadInput.current?.click()}
        leftSection={<IconPhotoBadgePlus aria-hidden="true" />}>Upload photo</Button>
    </div>
    {error && !confirming ? <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{error}</Text> : null}
    {draft ? <div className="tantalar-picture-editor__footer">
      {selected ? <Group gap={4} role="group" aria-label="Album actions">
        <Button size="xs" variant="subtle" aria-label="Export picture" leftSection={<IconSquareAndArrowUp aria-hidden="true" />}
          disabled={busy} onClick={() => void exportPicture()}>Export</Button>
        {album.data?.canManage ? <Button size="xs" className="tantalar-picture-editor__delete" variant="subtle" aria-label="Delete picture"
          leftSection={<IconTrash aria-hidden="true" />} disabled={busy} onClick={() => { setError(null); setConfirming(true); }}>Delete</Button> : null}
      </Group> : null}
      <Group gap="xs" className="tantalar-picture-editor__save">
        <Button variant="default" disabled={busy} onClick={() => { setDraft(null); setError(null); }}>Revert</Button>
        <Button disabled={busy} onClick={() => void save()}>Save picture</Button>
      </Group>
    </div> : null}
    {selected && album.data?.canManage ? <ConfirmDialog opened={confirming} title="Remove from shared album?"
      confirmLabel="Remove from album" busy={busy} error={error}
      onCancel={() => { setConfirming(false); setError(null); }} onConfirm={() => void deletePicture()}>
      <Text size="sm" className="tantalar-picture-editor__removal">Remove “{selected.name}” for everyone? Existing profile pictures will stay unchanged.</Text>
    </ConfirmDialog> : null}
  </Stack>;
}
