import { useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Group, Menu, NativeSelect, Stack, Table, Text, TextInput } from "@mantine/core";
import { api, type VersionProfile, type VersionProfileInput } from "../api";
import { DenseGrid, initialExplorerQuery } from "../admin/DenseGrid";
import { QualityProfileEditor } from "./QualityPage";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { CodecTag } from "../components/CodecTag";
import { metadataLabel } from "../state-label";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { PageActions } from "../components/PageActions";
import { PaneFooter, SidePane } from "../components/SidePane";
import { QualityTag } from "../components/QualityTag";
import "./version-profiles.css";

/** Allowed qualities, best first, and the upgrade rule when more than one is allowed. */
function ProfileQuality({ profile }: { profile: VersionProfile }) {
  const quality = profile.qualityProfile;
  if (!quality) return <Text component="span" size="sm" c="dimmed">Movie's own profile</Text>;
  return <span className="tantalar-version-quality">
    {quality.preferredQualities.map(value => <QualityTag key={value} value={value} />)}
    {quality.preferredQualities.length > 1 ? <Text component="span" size="xs" c="dimmed">{quality.upgradeAllowed ? `Upgrades until ${quality.cutoff}` : "No upgrades"}</Text> : null}
    {quality.remuxOnly ? <Text component="span" size="xs" c="dimmed">Blu-ray Remux only</Text> : null}
    {quality.preferredVideoCodec ? <Text component="span" size="xs" c="dimmed">Prefers <CodecTag value={quality.preferredVideoCodec} /></Text> : null}
  </span>;
}

export function VersionProfilesPage() {
  const client = useQueryClient();
  const [query, setQuery] = useState(initialExplorerQuery);
  const profiles = useQuery({ queryKey: ["version-profiles", query], queryFn: ({ signal }) => api.versionProfilesPage(query, signal), retry: false, placeholderData: keepPreviousData });
  const quality = useQuery({ queryKey: ["quality"], queryFn: api.quality, retry: false });
  const libraries = useQuery({ queryKey: ["admin", "libraries"], queryFn: api.libraries, retry: false });
  const [editing, setEditing] = useState<{ id?: string; value: VersionProfileInput } | null>(null);
  const [deleting, setDeleting] = useState<VersionProfile | null>(null);
  const [error, setError] = useState("");
  const [deleteError, setDeleteError] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();
  const movieLibraries = (libraries.data?.libraries ?? []).filter(library => library.enabled && library.kind !== "series");
  const start = (profile?: VersionProfile) => {
    const source = profile?.qualityProfile ?? quality.data?.profiles.find(p => p.name === "uhd");
    if (!source || profile?.id === "default") return;
    setError("");
    setEditing({ id: profile?.id, value: { name: profile?.name ?? "", qualityProfile: { ...source, preferredQualities: [...source.preferredQualities] }, ...(profile?.destinationLibraryId ? { destinationLibraryId: profile.destinationLibraryId } : {}) } });
  };
  const save = async () => {
    if (!editing || busy) return;
    setBusy(true); setError("");
    try {
      if (editing.id) await api.updateVersionProfile(editing.id, editing.value);
      else await api.createVersionProfile(editing.value);
      await client.invalidateQueries({ queryKey: ["version-profiles"] });
      await client.invalidateQueries({ queryKey: ["admin"] });
      await client.invalidateQueries({ queryKey: ["library"] });
      setEditing(null); setNote("Version profile saved.");
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!deleting || busy) return;
    setBusy(true); setDeleteError("");
    try {
      await api.deleteVersionProfile(deleting.id);
      await client.invalidateQueries({ queryKey: ["version-profiles"] });
      setDeleting(null); setNote("Version profile deleted.");
    } catch (failure) {
      const blocked = failure as Error & { inUseCount?: number; jobCount?: number; fileCount?: number };
      setDeleteError(blocked.inUseCount === undefined ? blocked.message : `In use: ${blocked.inUseCount} title(s), ${blocked.jobCount ?? 0} pending job(s), ${blocked.fileCount ?? 0} installed file(s). Remove these references before deleting this profile.`);
    } finally { setBusy(false); }
  };
  const libraryName = (profile: VersionProfile) => !profile.destinationLibraryId ? "Movie's own library"
    : libraries.data?.libraries.find(library => library.id === profile.destinationLibraryId)?.name ?? (libraries.isPending ? "Loading library…" : "Unavailable library");
  const actions = (profile: VersionProfile) => profile.id === "default" ? <Text component="span" size="sm" c="dimmed">Built in</Text>
    : <Group gap="xs" wrap="nowrap" justify="flex-end" className="tantalar-version-actions">
      <Button size="compact-sm" variant="default" aria-label={`Edit ${profile.name}`} onClick={() => start(profile)}>Edit</Button>
      <Menu position="bottom-end" shadow="sm">
        <Menu.Target><Button size="compact-sm" variant="default" aria-label={`More actions for ${profile.name}`}>More</Button></Menu.Target>
        <Menu.Dropdown><Menu.Item color="red" onClick={() => { setDeleteError(""); setDeleting(profile); }}>Delete</Menu.Item></Menu.Dropdown>
      </Menu>
    </Group>;
  // A few profiles fit one short table. Search, filters and paging appear when the list can exceed one screen.
  // An active sort or page keeps the grid, because only the grid has the controls to reset it.
  const short = !!profiles.data && !profiles.isPlaceholderData && !query.search && !query.sort && query.page === 1
    && Object.keys(query.filters).length === 0 && profiles.data.total <= 10;
  return <Stack>
    <ActionNotice message={note} title="Version profiles" severity={severity} revision={revision} />
    <PageActions><Button disabled={!quality.data} onClick={() => start()}>Create profile</Button></PageActions>
    <Text size="sm" c="dimmed" maw="65ch" className="tantalar-version-intro" data-testid="version-profiles-intro">
      Each profile adds a separate copy of a movie. Tantalar searches for that copy only after you select the profile under Wanted versions in <a className="tantalar-text-link" href="#/admin/media/managed">Managed titles</a>.
    </Text>
    {profiles.isPending ? <Text size="sm" c="dimmed" role="status">Loading version profiles…</Text> : null}
    {short ? <div className="tantalar-settings-panel">
      <Table withRowBorders={false} className="tantalar-version-table tantalar-striped" aria-label="Version profiles" data-testid="version-profiles-table">
        <Table.Thead><Table.Tr><Table.Th>Profile</Table.Th><Table.Th>Quality</Table.Th><Table.Th className="tantalar-version-library">Library</Table.Th><Table.Th aria-label="Actions" /></Table.Tr></Table.Thead>
        <Table.Tbody>{profiles.data.items.map(profile => <Table.Tr key={profile.id}>
          <Table.Th scope="row">{profile.name}</Table.Th>
          <Table.Td><ProfileQuality profile={profile} /><span className="tantalar-version-library--folded">{libraryName(profile)}</span></Table.Td>
          <Table.Td className="tantalar-version-library" data-inherited={!profile.destinationLibraryId || undefined}>{libraryName(profile)}</Table.Td>
          <Table.Td>{actions(profile)}</Table.Td>
        </Table.Tr>)}</Table.Tbody>
      </Table>
    </div> : null}
    {profiles.isError ? <Alert role="alert" title="Version profiles unavailable"><Group gap="sm">{profiles.error.message}<Button variant="default" onClick={() => void profiles.refetch()}>Retry</Button></Group></Alert> : null}
    {quality.isError ? <Alert role="alert"><Group gap="sm">{quality.error.message}<Button variant="default" onClick={() => void quality.refetch()}>Retry quality settings</Button></Group></Alert> : null}
    {short || !profiles.data ? null : <DenseGrid<VersionProfile> testId="version-profiles-grid" ariaLabel="version profiles" data={profiles.data?.items ?? []} total={profiles.data?.total ?? 0} loading={profiles.isFetching} onQueryChange={setQuery} defaultView="list"
      emptyMessage="No matching version profiles. Change the filters or create a profile."
      filters={[{ id: "quality", label: "Quality", options: (profiles.data?.facets.quality ?? []).map(value => ({ value, label: metadataLabel("quality", value) })) }]}
      columns={[
        { id: "name", header: "Name", accessorKey: "name", size: 200 },
        { id: "quality", header: "Quality profile", accessorFn: profile => profile.qualityProfile?.name ?? "Inherited", size: 180, meta: { rawCell: true }, cell: ({ row }) => <ProfileQuality profile={row.original} /> },
        { id: "destination", header: "Destination library", enableSorting: false, size: 180, cell: ({ row }) => libraryName(row.original) },
        { id: "actions", header: "Actions", enableSorting: false, enableHiding: false, size: 190, cell: ({ row }) => actions(row.original) },
      ]} />}
    <SidePane opened={editing !== null} onClose={() => !busy && setEditing(null)} title={editing?.id ? "Edit version profile" : "Create version profile"} closeLabel="Close profile editor" closeDisabled={busy}>
      {editing ? <Stack component="form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <TextInput label="Name" description="Shown in Managed titles and on each file, for example Archive." required maxLength={100} value={editing.value.name} disabled={busy} onChange={event => setEditing({ ...editing, value: { ...editing.value, name: event.currentTarget.value } })} />
        <NativeSelect label="Start from quality profile" description="Copies its rules. Changes below apply to this version only." value={editing.value.qualityProfile.name} disabled={busy} data={(quality.data?.profiles ?? []).map(profile => ({ value: profile.name, label: metadataLabel("quality", profile.name) }))} onChange={event => {
          const profile = quality.data?.profiles.find(value => value.name === event.currentTarget.value);
          if (profile) setEditing({ ...editing, value: { ...editing.value, qualityProfile: { ...profile } } });
        }} />
        <QualityProfileEditor profile={editing.value.qualityProfile} busy={busy} change={update => setEditing({ ...editing, value: { ...editing.value, qualityProfile: { ...editing.value.qualityProfile, ...update } } })} />
        <NativeSelect label="Library" description="Applies to new imports only. Existing files stay in their current library." value={editing.value.destinationLibraryId ?? ""} disabled={busy || libraries.isPending || libraries.isError} data={[{ value: "", label: "The movie's own library" }, ...movieLibraries.map(library => ({ value: library.id, label: library.name }))]} onChange={event => setEditing({ ...editing, value: { ...editing.value, destinationLibraryId: event.currentTarget.value || undefined } })} />
        {libraries.isError ? <Alert role="alert"><Group gap="sm">{libraries.error.message}<Button variant="default" onClick={() => void libraries.refetch()}>Retry libraries</Button></Group></Alert> : null}
        <Text size="sm" c="dimmed">Quality changes apply to future searches and pending imports.</Text>
        {error ? <Text role="alert" c="var(--tantalar-color-danger)">{error}</Text> : null}
        <PaneFooter><Button variant="default" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button><Button type="submit" loading={busy} disabled={!editing.value.name.trim()}>Save profile</Button></PaneFooter>
      </Stack> : null}
    </SidePane>
    <ConfirmDialog opened={deleting !== null} title={`Delete ${deleting?.name ?? "profile"}?`} confirmLabel="Delete profile" busy={busy} error={deleteError || undefined} onCancel={() => setDeleting(null)} onConfirm={() => void remove()}>
      Tantalar blocks deletion while titles, pending jobs or installed files use this profile.
    </ConfirmDialog>
  </Stack>;
}
