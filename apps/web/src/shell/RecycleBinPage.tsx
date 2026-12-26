import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Anchor, Button, Group, Select, Stack, Text } from "@mantine/core";
import { api, type FileMaintenancePreview } from "../api";
import { DenseGrid } from "../admin/DenseGrid";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { matchingHref } from "./control-routes";

type PreviewState = "idle" | "loading" | "failed";

/** Jobs → Recycle bin. Renames live in Media → Matching → Rename. */
export function RecycleBinPage() {
  const libraries = useQuery({ queryKey: ["libraries"], queryFn: api.libraries });
  const enabledLibraries = (libraries.data?.libraries ?? []).filter(l => l.enabled);
  const [chosenLibraryId, setLibraryId] = useState<string | null>(null);
  // One enabled library is the only sensible choice, so it starts selected.
  const libraryId = enabledLibraries.some(l => l.id === chosenLibraryId) ? chosenLibraryId : (enabledLibraries.length === 1 ? enabledLibraries[0]!.id : null);
  const [loadedPreview, setPreview] = useState<FileMaintenancePreview | null>(null);
  const preview = loadedPreview?.libraryId === libraryId && loadedPreview.kind === "recycle" ? loadedPreview : null;
  const [previewState, setPreviewState] = useState<PreviewState>("idle");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage, severity, revision] = useActionFeedback();
  const reset = () => { setPreview(null); setPreviewState("idle"); setPreviewError(null); };
  async function loadPreview() {
    if (busy || !libraryId) return;
    reset(); setBusy(true); setPreviewState("loading");
    try { setPreview(await api.filePreview({ libraryId, kind: "recycle" })); setPreviewState("idle"); }
    catch (error) { setPreviewError((error as Error).message); setPreviewState("failed"); }
    finally { setBusy(false); }
  }
  async function apply() {
    if (busy || !preview) return;
    setBusy(true);
    try { await api.applyFilePreview(preview.token); reset(); setMessage("Cleanup started. Check Runs for its result."); }
    catch (error) { setMessage((error as Error).message, "error"); }
    finally { setBusy(false); setConfirming(false); }
  }
  const entries = preview?.entries ?? [];
  const expired = entries.filter(i => i.expired).length;
  const files = `${expired.toLocaleString()} ${expired === 1 ? "file" : "files"}`;

  if (libraries.isPending) return <Text role="status" aria-busy="true" size="sm" c="dimmed">Loading libraries…</Text>;
  if (libraries.isError) {
    return <Alert color="red" title="Libraries unavailable" role="alert">
      <Group gap="sm"><Text size="sm">{(libraries.error as Error).message}</Text><Button variant="default" size="compact-sm" onClick={() => void libraries.refetch()}>Retry</Button></Group>
    </Alert>;
  }
  if (!enabledLibraries.length) {
    const total = libraries.data.libraries.length;
    return <Stack gap="xs" data-testid="recycle-bin-empty">
      <Text fw={500}>{total ? "No enabled libraries" : "No libraries yet"}</Text>
      <Text size="sm" c="dimmed" maw="65ch">
        {total ? "Recycle-bin cleanup works on enabled libraries only. Enable a library to clean its recycle bin."
          : "Add a library first. Each library keeps its own recycle bin."}
      </Text>
      <Group><Button component="a" href="#/admin/media/libraries" variant="default" size="compact-sm">Open Libraries</Button></Group>
    </Stack>;
  }

  return <Stack gap="md">
    <ActionNotice title="Recycle bin" message={message} severity={severity} revision={revision} />
    <Group align="end" gap="sm">
      <Select disabled={busy} label="Library" placeholder="Choose a library" value={libraryId} onChange={id => { setLibraryId(id); reset(); }} data={enabledLibraries.map(l => ({ value: l.id, label: l.name }))} w={240} searchable />
      <Button variant="default" disabled={busy || !libraryId} loading={busy && previewState === "loading"} onClick={() => void loadPreview()}>Preview</Button>
    </Group>
    <Text size="sm" c="dimmed" maw="72ch">Cleanup permanently deletes expired files in Tantalar’s recycle bin. Other files stay. To rename files, use <Anchor href={matchingHref({ tab: "rename" })} size="sm">Rename in Matching</Anchor>.</Text>
    {!libraryId && <Text size="sm" data-testid="recycle-bin-hint">Choose a library to preview the cleanup.</Text>}
    {libraryId && previewState === "idle" && !preview && <Text size="sm" data-testid="recycle-bin-hint">Select Preview to see the files. Nothing is deleted until you confirm.</Text>}
    {previewState === "loading" && <Text size="sm" role="status" aria-busy="true">Building the preview…</Text>}
    {previewState === "failed" && <Alert color="red" title="Preview failed" role="alert">
      <Group gap="sm"><Text size="sm">{previewError}</Text><Button variant="default" size="compact-sm" onClick={() => void loadPreview()}>Retry</Button></Group>
    </Alert>}
    {preview && entries.length === 0 && <Text size="sm" data-testid="recycle-bin-empty-preview">The recycle bin has no files.</Text>}
    {entries.length > 0 && <DenseGrid testId="recycle-preview" ariaLabel="Recycle-bin preview" data={entries} columns={[
      { id: "name", header: "File", accessorKey: "name", size: 350 }, { id: "recycledAt", header: "Recycled", accessorKey: "recycledAt", size: 200, cell: c => new Date(String(c.getValue())).toLocaleString() },
      { id: "size", header: "Size (MB)", accessorKey: "size", size: 130, cell: c => (Number(c.getValue()) / 1048576).toFixed(1) }, { id: "expired", header: "Action", accessorFn: i => i.expired ? "Permanently delete" : "Keep", size: 160 },
    ]} />}
    {entries.length > 0 && <Group><Text size="sm">{expired ? `${expired} expired ${expired === 1 ? "file" : "files"} will be deleted.` : "No files have expired."}</Text><Button color="red" loading={busy} disabled={!expired} onClick={() => setConfirming(true)}>Delete expired files</Button></Group>}
    {expired > 0 && <ConfirmDialog opened={confirming} title={`Delete ${expired.toLocaleString()} expired ${expired === 1 ? "file" : "files"}?`} confirmLabel={`Delete ${files}`} busy={busy}
      onCancel={() => setConfirming(false)} onConfirm={() => void apply()}>
      {`Tantalar permanently deletes ${files} from the recycle bin of ${enabledLibraries.find(l => l.id === libraryId)?.name ?? "this library"}. You cannot undo this.`}
    </ConfirmDialog>}
  </Stack>;
}
