/**
 * Compare a suspected duplicate with the file that stays, then move the one
 * chosen extra to the recycle bin after a confirmation. Either card can be
 * chosen as the file to keep; a choice only asks the server for a new preview. One file at a time:
 * nothing here removes a file without that confirmation, and nothing removes
 * more than one file.
 *
 * The server decides what is safe. It refuses, with a 409, a pair that would
 * remove the primary file of a title; the message shows next to the buttons.
 */
import { CodecTag } from "../components/CodecTag";
import { codecLabel, REMUX_LABEL } from "../state-label";
import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, Stack, Text } from "@mantine/core";
import { api, type DuplicateFile, type DuplicatePreview, type DuplicateReason, type MovieCopyConflict } from "../api";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { formatBytes } from "../format-bytes";
import "./media-management.css";

const REASONS: Record<DuplicateReason, string> = {
  item: "Both files are matched to the same title and version.",
  content: "Both files were imported from the same content.",
  name: "Both files have the same title and version in their names.",
};

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const isTopLevelLibraryFile = (path: string) => !path.includes("/") && !path.includes("\\");
const folderOf = (path: string) => isTopLevelLibraryFile(path) ? "" : (path.split(/[\\/]/).slice(0, -1).join("/") || "/");
const folderText = (path: string) => {
  const folder = folderOf(path);
  return folder === "" ? "Top folder of library" : folder;
};
const folderSentence = (path: string) => {
  const folder = folderOf(path);
  return folder === "" ? "the top folder of the library" : <span translate="no">{folder}</span>;
};
const retention = (days: number) => days === 0 ? "Automatic cleanup is off."
  : `The recycle bin keeps the file for ${days} day${days === 1 ? "" : "s"}.`;
/** Two sizes that differ never read the same: "18.42 GB" and "18.83 GB", not "18 GB" twice. */
function sizeLabel(value: number, other: number) {
  const label = formatBytes(value);
  if (value === other || label !== formatBytes(other)) return label;
  const units = ["KB", "MB", "GB", "TB"];
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024)) - 1));
  const precise = (bytes: number) => (bytes / 1024 ** (unit + 1)).toFixed(2);
  return precise(value) === precise(other) ? `${value.toLocaleString()} B` : `${precise(value)} ${units[unit]}`;
}

/** What the caller gets after the server moved the file. */
export interface DuplicateRecycled {
  readonly removed: DuplicateFile;
  readonly kept: DuplicateFile;
  readonly warnings: readonly string[];
  /** One sentence for a notice, for example "Moved a.mkv to the recycle bin. b.mkv stays." */
  readonly message: string;
}

/** Scrolls feedback into view when it appears below the fold, for example on a phone. */
export function useRevealed<T extends HTMLElement>(signature: string) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (signature) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [signature]);
  return ref;
}

export function DuplicateCompare({ fileId, keepFileId, onRecycled, onCancel }: {
  /** The selected row. The server keeps this file if it is protected. */
  readonly fileId: string;
  /** An explicit pair fixes which file stays. */
  readonly keepFileId?: string;
  readonly onRecycled: (result: DuplicateRecycled) => void;
  /** Shows a Cancel button next to the actions. */
  readonly onCancel?: () => void;
}) {
  const client = useQueryClient();
  const group = useId();
  const [pair, setPair] = useState<{ fileId: string; keepFileId?: string }>(() => ({ fileId, ...(keepFileId ? { keepFileId } : {}) }));
  // A preview gives a one-time token, so it stays out of the admin caches that a removal refreshes.
  const preview = useQuery({
    queryKey: ["duplicate-preview", pair.fileId, pair.keepFileId ?? null],
    queryFn: () => api.previewDuplicateRemoval(pair),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  /** The last comparison the server confirmed. The cards keep showing it while another choice loads. */
  const [shown, setShown] = useState<DuplicatePreview | null>(null);
  /** The card order of the first comparison. A choice changes labels, never positions. */
  const [order, setOrder] = useState<readonly [string, string] | null>(null);
  /** The comparison to return to when the server refuses a new choice. */
  const [revert, setRevert] = useState<DuplicatePreview | null>(null);
  const [refusal, setRefusal] = useState<{ message: string; at: number } | null>(null);
  useEffect(() => {
    if (preview.data) {
      const data = preview.data;
      setShown(data);
      setRevert(null);
      setOrder(current => current && [data.keep.fileId, data.remove.fileId].every(id => current.includes(id)) ? current : [data.keep.fileId, data.remove.fileId]);
    }
  }, [preview.data]);
  useEffect(() => {
    // A refused choice returns to the previous one, which the server checks again with a new preview.
    if (!preview.isError || !revert) return;
    setRefusal({ message: preview.error.message, at: preview.errorUpdatedAt });
    setPair({ fileId: revert.remove.fileId, keepFileId: revert.keep.fileId });
    setRevert(null);
  }, [preview.isError, preview.error, preview.errorUpdatedAt, revert]);
  const [confirming, setConfirming] = useState(false);
  /** Counts failed attempts, so a repeated failure is announced again. */
  const [attempt, setAttempt] = useState(0);
  const [done, setDone] = useState<(DuplicateRecycled & { days: number }) | null>(null);
  const refresh = (removedId?: string) => Promise.all([
    client.invalidateQueries({ queryKey: ["admin"], predicate: ({ queryKey: key }) =>
      !(removedId && key[1] === "catalog" && key[2] === "item" && key[3] === removedId) }),
    client.invalidateQueries({ queryKey: ["library"] }),
  ]);
  const recycle = useMutation({
    mutationFn: (value: DuplicatePreview) => api.recycleDuplicate({ fileId: value.remove.fileId, keepFileId: value.keep.fileId, token: value.token,
      ...(value.transfer ? { transfer: true } : {}) }),
    // A refused choice is old news once a removal starts.
    onMutate: () => setRefusal(null),
    // The token is spent, so the dialog closes and the error shows next to Compare again.
    onError: () => { setConfirming(false); setAttempt(value => value + 1); void refresh(); },
    onSuccess: async (result, value) => {
      const label = folderOf(value.remove.path) === folderOf(value.keep.path) ? baseName : (path: string) => path;
      const message = `Moved ${label(value.remove.path)} to the recycle bin. ${label(value.keep.path)} stays${value.transfer ? " as the movie's file" : ""}.`;
      const next = { removed: value.remove, kept: value.keep, warnings: result.warnings ?? [], message };
      setConfirming(false);
      setDone({ ...next, days: value.recycleBinDays });
      await refresh(value.remove.fileId);
      onRecycled(next);
    },
  });
  const comparison = useRevealed<HTMLDivElement>(order ? order.join() : "");
  const previewFailed = preview.isError && !revert;
  const feedback = useRevealed<HTMLDivElement>(done ? `done:${done.removed.fileId}` : preview.isError && !shown ? `error:${preview.errorUpdatedAt}` : "");
  const failure = useRevealed<HTMLDivElement>(preview.isError && shown ? `preview:${preview.errorUpdatedAt}` : recycle.isError ? `recycle:${attempt}` : refusal ? `refusal:${refusal.at}` : "");
  const compareAgain = async () => {
    setRefusal(null);
    const next = await preview.refetch();
    if (next.isSuccess) recycle.reset();
  };

  if (done) {
    return <div ref={feedback} className="duplicate-compare__result" role="status" data-testid="duplicate-result">
      <Text size="sm" fw={600}>{done.message}</Text>
      <Text size="sm" c="dimmed">{retention(done.days)}</Text>
      {done.warnings.length ? <ul className="duplicate-compare__warnings" aria-label="Warnings">{done.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul> : null}
    </div>;
  }
  const current = preview.data ?? shown;
  if (!current && !preview.isError) return <Text size="sm" c="dimmed" role="status" aria-busy="true">Comparing the files…</Text>;
  if (!current) {
    return <div ref={feedback} className="duplicate-compare__error">
      <Text size="sm" role="alert" key={preview.errorUpdatedAt} className="local-file-identify__error">{preview.error?.message}</Text>
      <Group gap="xs">
        <Button size="xs" variant="default" loading={preview.isFetching} onClick={() => void compareAgain()}>Try again</Button>
        {onCancel ? <Button size="xs" variant="default" onClick={onCancel}>Cancel</Button> : null}
      </Group>
    </div>;
  }
  const value = preview.data;
  const files = [current.keep, current.remove];
  const byId = (id: string) => files.find(file => file.fileId === id) ?? current.keep;
  const cards = (order ?? [current.keep.fileId, current.remove.fileId]).map(byId);
  // The pending choice shows at once. The labels and the removal follow the server's answer.
  const kept = pair.keepFileId ?? current.keep.fileId;
  const keepFile = byId(kept);
  const removeFile = files.find(file => file.fileId !== kept) ?? current.remove;
  const removeName = baseName(removeFile.path);
  const keepName = baseName(keepFile.path);
  const sameFolder = folderOf(current.keep.path) === folderOf(current.remove.path);
  const sameName = baseName(current.keep.path) === baseName(current.remove.path);
  const busy = preview.isFetching || !value;
  const choose = (id: string) => {
    if (id === kept || !shown) return;
    recycle.reset();
    setRefusal(null);
    setRevert(value ?? shown);
    setPair({ fileId: files.find(file => file.fileId !== id)!.fileId, keepFileId: id });
  };
  return <Stack ref={comparison} gap="sm" className="duplicate-compare">
    <Text size="sm">{REASONS[current.reason] ?? "The server counts these files as copies."} Check which file to keep.</Text>
    {sameFolder ? <Text size="sm" c="dimmed" className="duplicate-compare__folder">Both files are in {folderSentence(current.keep.path)}</Text> : null}
    <div className="duplicate-compare__files" role="radiogroup" aria-label="File to keep" aria-busy={busy || undefined}>
      {cards.map(file => <CompareFile key={file.fileId} group={group} file={file} other={files.find(other => other.fileId !== file.fileId) ?? file}
        showFolder={!sameFolder} fullName={sameName} keep={file.fileId === kept} onChoose={() => choose(file.fileId)} />)}
    </div>
    <Text size="sm" c="dimmed">{retention(current.recycleBinDays)}</Text>
    {refusal || recycle.isError || previewFailed ? <div ref={failure} className="duplicate-compare__error">
      {/* The newest failure speaks: a failed new comparison, then a failed removal, then a refused choice. */}
      <Text size="sm" role="alert" key={previewFailed ? `p${preview.errorUpdatedAt}` : recycle.isError ? `r${attempt}` : `c${refusal?.at}`} className="local-file-identify__error">
        {previewFailed ? preview.error?.message
          : recycle.isError
            ? (recycle.error as { code?: string }).code === "timeout"
              ? "The server can still move the file. Check the recycle bin before you try again."
              : `${recycle.error.message} Compare the files again before you retry.`
            : refusal?.message}
      </Text>
    </div> : null}
    <Group gap="xs">
      {/* A failed removal spent the token, so only a new comparison can enable the removal again. */}
      {recycle.isError || previewFailed ? <Button size="xs" variant="default" loading={preview.isFetching} onClick={() => void compareAgain()}>Compare again</Button> : null}
      <Button size="xs" color="red.9" className="tantalar-confirm__danger" disabled={recycle.isError || busy} onClick={() => setConfirming(true)}>Move to recycle bin</Button>
      {onCancel ? <Button size="xs" variant="default" onClick={onCancel}>Cancel</Button> : null}
    </Group>
    {value ? <ConfirmDialog opened={confirming} title={`Move ${removeName} to the recycle bin?`} confirmLabel="Move to recycle bin"
      busy={recycle.isPending} onCancel={() => setConfirming(false)} onConfirm={() => recycle.mutate(value)}>
      <Stack gap="xs" className="duplicate-compare__confirm">
        <Text size="sm"><span translate="no">{keepName}</span> stays in {folderSentence(value.keep.path)}{value.transfer ? " and becomes the movie's file" : ""}.</Text>
        {!sameFolder ? <Text size="sm">Move <span translate="no">{removeName}</span> from {folderSentence(value.remove.path)}.</Text> : null}
        <Text size="sm">{retention(value.recycleBinDays)}</Text>
      </Stack>
    </ConfirmDialog> : null}
  </Stack>;
}

/**
 * One side of the comparison, and the choice of the file to keep: the whole card is a radio option.
 * A value that differs from the other file is marked, so the person sees what they keep.
 */
function CompareFile({ group, file, other, showFolder, fullName, keep, onChoose }: {
  group: string; file: DuplicateFile; other: DuplicateFile; showFolder: boolean; fullName: boolean; keep: boolean; onChoose: () => void;
}) {
  const folder = folderOf(file.path);
  const label = keep ? "Keep" : "Move to recycle bin";
  const codec = codecLabel(file.videoCodec);
  const otherCodec = codecLabel(other.videoCodec);
  return <label className="duplicate-compare__file" data-role={keep ? "keep" : "remove"}>
    <input type="radio" name={group} className="duplicate-compare__choice" checked={keep} onChange={onChoose}
      aria-label={`Keep ${fullName ? file.path : baseName(file.path)}`} />
    <Text component="span" size="xs" c="dimmed" aria-hidden>{label}</Text>
    <Text component="span" size="sm" fw={600} translate="no" className="duplicate-compare__name" title={file.path}>{baseName(file.path)}</Text>
    <span className="duplicate-compare__facts">
      <span data-changed={file.quality !== other.quality || undefined}><span>Quality</span><span>{file.quality && file.quality !== "unknown" ? file.quality : "Unknown"}</span></span>
      {/* Both cards keep the same rows, so a codec that only one file has shows on both. */}
      {codec || otherCodec ? <span data-changed={codec !== otherCodec || undefined}><span>Codec</span><span>{codec ? <CodecTag value={file.videoCodec} /> : "Unknown"}</span></span> : null}
      {file.bluRayRemux || other.bluRayRemux ? <span data-changed={!file.bluRayRemux !== !other.bluRayRemux || undefined}><span>Release type</span><span>{file.bluRayRemux ? REMUX_LABEL : "No label"}</span></span> : null}
      <span data-changed={file.sizeBytes !== other.sizeBytes || undefined}><span>Size</span><span>{sizeLabel(file.sizeBytes, other.sizeBytes)}</span></span>
      {showFolder ? <span data-changed data-stacked><span>Folder</span><span translate={folder === "" ? undefined : "no"}>{folderText(file.path)}</span></span> : null}
    </span>
  </label>;
}

/**
 * The installed Default file and this file, side by side. Keep both adds this
 * file as a second Default copy. Nothing is moved, renamed or deleted.
 * Compare files opens the duplicate comparison, where one chosen file can
 * move to the recycle bin after a confirmation.
 */
export function CopyConflict({ copy, title, busy, fileId, onKeep, onCancel, onRemoved }: {
  readonly copy: MovieCopyConflict; readonly title: string; readonly busy: boolean;
  /** This file, the one the person is matching. */
  readonly fileId: string;
  readonly onKeep: () => void; readonly onCancel: () => void;
  readonly onRemoved?: (message: string, warning?: boolean) => void;
}) {
  const sameFolder = folderOf(copy.installedPath) === folderOf(copy.sourcePath);
  const [comparing, setComparing] = useState(false);
  const summary = useRevealed<HTMLDivElement>(comparing ? "" : copy.installedFileId);
  // The comparison shows both files itself, so the summary steps aside.
  if (comparing) {
    return <div className="local-file-identify__conflict">
      <Text size="sm" fw={600}>Compare the two files of {title}</Text>
      <DuplicateCompare fileId={fileId} keepFileId={copy.installedFileId} onCancel={() => setComparing(false)} onRecycled={done => onRemoved?.([done.message, ...done.warnings].join(" "), done.warnings.length > 0)} />
    </div>;
  }
  return <div ref={summary} className="local-file-identify__conflict" role="alert">
    <Text size="sm" fw={600}>{title} already has a Default file</Text>
    <Text size="sm" c="dimmed">{!sameFolder && onRemoved
      ? "These files are in different folders. If both are the same movie, select Keep both. Then select Compare in Matching."
      : "Keep both to add this file as a second copy. No file is moved, renamed or deleted."}</Text>
    <dl className="local-file-identify__files">
      <div><dt>Already matched</dt><dd translate="no" title={copy.installedPath}>{baseName(copy.installedPath)}</dd></div>
      <div><dt>This file</dt><dd translate="no" title={copy.sourcePath}>{baseName(copy.sourcePath)}</dd></div>
      {sameFolder ? <div><dt>Both files in</dt><dd translate={folderOf(copy.sourcePath) === "" ? undefined : "no"}>{folderText(copy.sourcePath)}</dd></div> : <>
        <div><dt>Matched folder</dt><dd translate={folderOf(copy.installedPath) === "" ? undefined : "no"}>{folderText(copy.installedPath)}</dd></div>
        <div><dt>This folder</dt><dd translate={folderOf(copy.sourcePath) === "" ? undefined : "no"}>{folderText(copy.sourcePath)}</dd></div>
      </>}
    </dl>
    <Group gap="xs">
      <Button size="xs" loading={busy} onClick={onKeep}>Keep both</Button>
      {onRemoved && sameFolder ? <Button size="xs" variant="default" disabled={busy} onClick={() => setComparing(true)}>Compare files</Button> : null}
      <Button size="xs" variant="default" disabled={busy} onClick={onCancel}>Cancel</Button>
    </Group>
  </div>;
}
