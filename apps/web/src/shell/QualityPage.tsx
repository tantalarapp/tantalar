import { QualityTag } from "../components/QualityTag";
import { useId, useState } from "react";
import { QualitySizeRange, parseSize, sizeFactor, type SizeField } from "./QualitySizeRange";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Checkbox, Group, NumberInput, Select, Stack, Table, Tabs, Text, Title } from "@mantine/core";
import { api, type QualityConfiguration } from "../api";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { metadataLabel } from "../state-label";
import { PaneFooter, SidePane } from "../components/SidePane";
import { IconLine3Horizontal } from "symbols-react";
import "./quality.css";

function QualityOrder({ qualities, cutoff, busy, change }: { qualities: readonly string[]; cutoff: string; busy: boolean; change: (qualities: string[]) => void }) {
  const [drag, setDrag] = useState<{ quality: string; target: string } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const helpId = useId();
  const move = (quality: string, target: string) => {
    const from = qualities.indexOf(quality), to = qualities.indexOf(target);
    if (busy || from < 0 || to < 0 || from === to) return;
    const order = [...qualities]; order.splice(from, 1); order.splice(to, 0, quality);
    change(order); setAnnouncement(`${quality} moved to position ${to + 1} of ${order.length}.`);
  };
  return <Stack gap="xs">
    <Text size="sm" fw={600}>Allowed qualities · best first</Text>
    <Text size="xs" c="dimmed" id={helpId}>Drag to reorder, or focus a handle and use the arrow keys.</Text>
    <div role="list" aria-label="Allowed qualities" className="quality-order">
      {qualities.map((quality, rank) => <div role="listitem" key={quality} data-quality={quality} className="quality-order-row"
        data-dragging={drag?.quality === quality || undefined}
        data-drop={drag && drag.quality !== quality && drag.target === quality ? qualities.indexOf(drag.quality) < rank ? "after" : "before" : undefined}>
        <button type="button" className="quality-order-handle" aria-label={`Reorder ${quality}`} aria-describedby={helpId} disabled={busy}
          onPointerDown={e => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ quality, target: quality });
          }}
          onPointerMove={e => {
            if (!drag) return;
            const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-quality]")?.dataset.quality;
            if (target && qualities.includes(target)) setDrag({ quality: drag.quality, target });
          }}
          onPointerUp={() => { if (drag) move(drag.quality, drag.target); setDrag(null); }}
          onPointerCancel={() => setDrag(null)} onLostPointerCapture={() => setDrag(null)}
          onKeyDown={e => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setDrag(null); return; }
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            e.preventDefault();
            const target = qualities[rank + (e.key === "ArrowUp" ? -1 : 1)];
            if (target) move(quality, target);
          }}>
          <IconLine3Horizontal aria-hidden="true" fill="currentColor" /><span className="quality-order-rank">{rank + 1}</span>
          <QualityTag value={quality} />
        </button>
        <Button size="compact-xs" variant="subtle" aria-label={`Disallow ${quality}`} disabled={busy || !!drag || quality === cutoff || qualities.length === 1} onClick={() => change(qualities.filter(q => q !== quality))}>Disallow</Button>
      </div>)}
    </div>
    <span role="status" className="quality-order-announcement">{announcement}</span>
    <Group gap="xs">{["2160p", "1080p", "720p", "480p"].filter(q => !qualities.includes(q)).map(q => <Button key={q} size="compact-xs" variant="default" disabled={busy} onClick={() => change([...qualities, q])}>Allow {q}</Button>)}</Group>
  </Stack>;
}

export function QualityPage() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["quality"], queryFn: api.quality });
  const [draft, setDraft] = useState<QualityConfiguration | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ index: number; profile: QualityConfiguration["profiles"][number] } | null>(null);
  const [note, setNote, severity, revision] = useActionFeedback();
  // Typed sizes that are not yet normal values, by "kind quality field". An invalid one blocks saving.
  const [sizeText, setSizeText] = useState<Record<string, string>>({});
  const value = draft ?? query.data;
  if (query.isPending) return <Text>Loading quality management…</Text>;
  if (!value) return <Alert color="red" title="Quality management unavailable"><Button onClick={() => void query.refetch()}>Retry</Button></Alert>;
  const editProfile = (update: Partial<QualityConfiguration["profiles"][number]>) => setEditing(current => current && ({ ...current, profile: { ...current.profile, ...update } }));
  const invalidSizes = (Object.keys(sizeText).length && Object.entries(value.sizes).reduce((count, [kind, rules]) => count + Object.entries(rules).reduce((sum, [quality, rule]) =>
    sum + (["min", "preferred", "max"] as const).filter(field => {
      const text = sizeText[`${kind} ${quality} ${field}`];
      return text !== undefined && "error" in parseSize(text, field, rule, sizeFactor(kind === "movie" ? 120 : 45));
    }).length, 0), 0)) || 0;
  const blocked = invalidSizes > 0 ? `Correct ${invalidSizes === 1 ? "the size value" : `${invalidSizes} size values`} marked in red before saving.` : "";
  const discard = () => { setDraft(null); setSizeText({}); };
  const save = async (configuration = value) => {
    if (blocked) { setNote(blocked, "error"); return; }
    setBusy(true);
    try { await api.saveQuality(configuration); await client.invalidateQueries({ queryKey: ["quality"] }); setDraft(null); setSizeText({}); setEditing(null); setNote("Quality management saved."); }
    catch (error) { setNote((error as Error).message, "error"); }
    finally { setBusy(false); }
  };
  return <Stack>
    <ActionNotice message={note} title="Quality management" severity={severity} revision={revision} />
    <Tabs defaultValue="profiles" keepMounted={false}>
      <Tabs.List aria-label="Quality management views"><Tabs.Tab value="profiles">Profiles</Tabs.Tab><Tabs.Tab value="sizes">Quality definitions</Tabs.Tab><Tabs.Tab value="recycling">Recycle bin</Tabs.Tab></Tabs.List>
      <Tabs.Panel value="profiles" pt="md"><Stack gap="xs">
        <Table.ScrollContainer minWidth={660}><Table verticalSpacing="sm" horizontalSpacing="sm" aria-label="Quality profiles">
          <Table.Thead><Table.Tr><Table.Th>Profile</Table.Th><Table.Th>Qualities · best first</Table.Th><Table.Th>Upgrade until</Table.Th><Table.Th>Proper / repack</Table.Th><Table.Th aria-label="Actions" /></Table.Tr></Table.Thead>
          <Table.Tbody>{value.profiles.map((profile, index) => <Table.Tr key={profile.name}>
            <Table.Th scope="row" fw={600} style={{ whiteSpace: "nowrap" }}>{metadataLabel("quality", profile.name)}</Table.Th>
            <Table.Td><Group gap="xs" wrap="nowrap">{profile.preferredQualities.map(quality => <QualityTag key={quality} value={quality} />)}</Group></Table.Td>
            <Table.Td>{profile.upgradeAllowed ? <QualityTag value={profile.cutoff} /> : "Disabled"}</Table.Td>
            <Table.Td>{profile.preferProperRepack ? "Preferred" : "No preference"}</Table.Td>
            <Table.Td><Button size="compact-xs" variant="default" aria-label={`Edit ${metadataLabel("quality", profile.name)} profile`} onClick={() => setEditing({ index, profile: { ...profile, preferredQualities: [...profile.preferredQualities] } })}>Edit</Button></Table.Td>
          </Table.Tr>)}</Table.Tbody>
        </Table></Table.ScrollContainer>
        <Text size="xs" c="dimmed">Size alone does not trigger replacement. Resolution downgrades are blocked.</Text>
      </Stack></Tabs.Panel>
      <Tabs.Panel value="sizes" pt="md"><Stack>
        <Text size="sm" c="dimmed">Drag the ends of each bar to set the minimum and maximum, and the dot to set the preferred size. Type exact values in GB. Leave preferred or maximum empty for no target or no limit.</Text>
        {(["movie", "series"] as const).map(kind => <section key={kind}>
          <Group justify="space-between" align="baseline" mb="xs"><Title order={2}>{kind === "movie" ? "Movies" : "Episodes"}</Title><Text size="sm" c="dimmed">{kind === "movie" ? "2-hour reference runtime" : "45-minute reference runtime"}</Text></Group>
          <div className="quality-size-definitions">
            <div className="quality-size-head" aria-hidden="true"><span>Quality</span><span>Size range</span><span>Minimum</span><span>Preferred</span><span>Maximum</span></div>
            {Object.entries(value.sizes[kind]).map(([quality, rule]) => <div className="quality-size-row" key={quality}>
              <QualityTag value={quality} />
              <QualitySizeRange label={`${kind === "movie" ? "Movie" : "Episode"} ${quality}`} rule={rule} runtime={kind === "movie" ? 120 : 45}
                texts={Object.fromEntries((["min", "preferred", "max"] as const).flatMap(field => { const text = sizeText[`${kind} ${quality} ${field}`]; return text === undefined ? [] : [[field, text]]; }))}
                setText={(field: SizeField, text) => setSizeText(current => { const next = { ...current }; if (text === undefined) delete next[`${kind} ${quality} ${field}`]; else next[`${kind} ${quality} ${field}`] = text; return next; })}
                change={next => setDraft(current => { const base = current ?? value; return { ...base, sizes: { ...base.sizes, [kind]: { ...base.sizes[kind], [quality]: next } } }; })} />
            </div>)}
          </div>
        </section>)}
        <Text size="sm" c="dimmed">Unknown movie runtime uses 110 minutes. Episodes without runtime cannot pass size checks. Qualities currently distinguish resolution, not release source.</Text>
      </Stack></Tabs.Panel>
      <Tabs.Panel value="recycling" pt="md"><Stack maw={540}>
        <NumberInput label="Recycle-bin retention (days)" min={0} max={3650} allowDecimal={false} value={value.recycleBinDays} onChange={days => setDraft({ ...value, recycleBinDays: Number(days) })} />
        <Text size="sm">Replaced files stay in their library’s recycle bin. Zero disables automatic removal. Cleanup permanently removes expired files.</Text>
        <Button component="a" href="#/admin/jobs" variant="default" w="fit-content">Open cleanup jobs</Button>
      </Stack></Tabs.Panel>
    </Tabs>
    {(draft || blocked) && <Group>
      <Button loading={busy} disabled={!!blocked || !draft} onClick={() => void save()}>Save changes</Button><Button variant="default" disabled={busy} onClick={discard}>Discard changes</Button>
      {blocked && <Text size="sm" c="var(--tantalar-color-danger)">{blocked}</Text>}
    </Group>}
    <SidePane opened={!!editing} onClose={() => !busy && setEditing(null)} title={editing ? `Edit ${metadataLabel("quality", editing.profile.name)} profile` : "Edit profile"} closeLabel="Close" closeDisabled={busy} size="sm">
      {editing && <Stack gap="md">
        <ActionNotice message={note} title="Quality management" severity={severity} revision={revision} />
        <QualityProfileEditor profile={editing.profile} busy={busy} change={editProfile} />
        <PaneFooter><Button variant="default" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button><Button loading={busy} onClick={() => void save({ ...value, profiles: value.profiles.map((p, i) => i === editing.index ? editing.profile : p) })}>Save changes</Button></PaneFooter>
      </Stack>}
    </SidePane>
  </Stack>;
}

/** Shared quality controls for global quality profiles and named movie versions. */
export function QualityProfileEditor({ profile, busy, change }: {
  profile: QualityConfiguration["profiles"][number]; busy: boolean;
  change: (update: Partial<QualityConfiguration["profiles"][number]>) => void;
}) {
  return <Stack gap="md">
        <Group justify="space-between" align="center">
          <Checkbox label="Allow upgrades" checked={profile.upgradeAllowed} disabled={busy} onChange={e => change({ upgradeAllowed: e.currentTarget.checked })} />
          <Select label="Upgrade until" size="xs" w={130} value={profile.cutoff} disabled={busy || !profile.upgradeAllowed} data={profile.preferredQualities.map(q => ({ value: q, label: metadataLabel("quality", q) }))} onChange={cutoff => cutoff && change({ cutoff })} />
        </Group>
        <Checkbox label="Prefer proper / repack releases" checked={profile.preferProperRepack} disabled={busy} onChange={e => change({ preferProperRepack: e.currentTarget.checked })} />
        <QualityOrder qualities={profile.preferredQualities} cutoff={profile.cutoff} busy={busy} change={preferredQualities => change({ preferredQualities })} />
  </Stack>;
}
