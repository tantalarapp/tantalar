import { QualityTag } from "../components/QualityTag";
import { useId, useState, type Dispatch, type SetStateAction } from "react";
import { QualitySizeRange, parseSize, sizeFactor, type SizeField, type SizeRule, type SizeScale } from "./QualitySizeRange";
import { QualitySizePresets, applyPreset, matchingPreset, presetQualities, referenceRuntime, type SizeKind, type SizePreset, type SizeRules } from "./QualitySizePresets";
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

const sizeKinds = ["movie", "series"] as const;
const kindNames = { movie: "Movie", series: "Episode" } as const;
type RemuxSizes = NonNullable<QualityConfiguration["remuxSizes"]>;
const remuxQualities = ["1080p", "2160p"] as const;
const noLimit = (): SizeRule => ({ min: 0, preferred: null, max: null });
const openRemuxSizes = (): RemuxSizes => ({ movie: { "1080p": noLimit(), "2160p": noLimit() }, series: { "1080p": noLimit(), "2160p": noLimit() } });
/** Remux releases are much larger than encoded ones, so their scale is longer. */
const remuxScales: Record<SizeKind, SizeScale> = {
  movie: { gb: [0, 5, 10, 15, 20, 30, 40, 50, 60, 70, 80, 100, 120, 150, 200], labels: [0, 10, 20, 40, 60, 100, 200] },
  series: { gb: [0, 1, 2, 3, 5, 8, 10, 15, 20, 25, 30, 40, 50, 60, 80], labels: [0, 2, 5, 10, 20, 30, 50, 80] },
};

/** One size range per quality. `scope` keeps the typed text of each list apart. */
function SizeDefinitions({ scope, label, rules, runtime, scale, sizeText, setSizeText, change }: {
  scope: string; label: string; rules: ReadonlyArray<readonly [string, SizeRule]>; runtime: number; scale?: SizeScale;
  sizeText: Record<string, string>; setSizeText: Dispatch<SetStateAction<Record<string, string>>>; change: (quality: string, rule: SizeRule) => void;
}) {
  return <div className="quality-size-definitions">
    <div className="quality-size-head" aria-hidden="true"><span>Quality</span><span>Size range</span><span>Minimum</span><span>Preferred</span><span>Maximum</span></div>
    {rules.map(([quality, rule]) => <div className="quality-size-row" key={quality}>
      <QualityTag value={quality} />
      <QualitySizeRange label={`${label} ${quality}`} rule={rule} runtime={runtime} scale={scale}
        texts={Object.fromEntries((["min", "preferred", "max"] as const).flatMap(field => { const text = sizeText[`${scope} ${quality} ${field}`]; return text === undefined ? [] : [[field, text]]; }))}
        setText={(field: SizeField, text) => setSizeText(current => { const next = { ...current }; if (text === undefined) delete next[`${scope} ${quality} ${field}`]; else next[`${scope} ${quality} ${field}`] = text; return next; })}
        change={next => change(quality, next)} />
    </div>)}
  </div>;
}

const same = (a: QualityConfiguration, b: QualityConfiguration) => a.preferredVideoCodec === b.preferredVideoCodec && a.recycleBinDays === b.recycleBinDays
  && JSON.stringify([a.profiles, a.sizes, a.remuxSizes]) === JSON.stringify([b.profiles, b.sizes, b.remuxSizes]);

export function QualityPage() {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ["quality"], queryFn: api.quality });
  const [draft, setDraft] = useState<QualityConfiguration | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ index: number; profile: QualityConfiguration["profiles"][number] } | null>(null);
  const [note, setNote, severity, revision] = useActionFeedback();
  // Typed sizes that are not yet normal values, by "kind quality field". An invalid one blocks saving.
  const [sizeText, setSizeText] = useState<Record<string, string>>({});
  // The last sizes set by hand for each kind. Each preset starts from them, so trying one preset never changes the next.
  const [handSizes, setHandSizes] = useState<Partial<Record<SizeKind, SizeRules>>>({});
  // Custom stays selected while its sizes still equal a preset.
  const [customKinds, setCustomKinds] = useState<Partial<Record<SizeKind, boolean>>>({});
  // The Remux sizes at the time they were turned off, so turning them on again brings them back.
  const [closedRemux, setClosedRemux] = useState<RemuxSizes | null>(null);
  const saved = query.data;
  const value = draft ?? saved;
  if (query.isPending) return <Text>Loading quality management…</Text>;
  if (!value || !saved) return <Alert color="red" title="Quality management unavailable"><Button onClick={() => void query.refetch()}>Retry</Button></Alert>;
  const editProfile = (update: Partial<QualityConfiguration["profiles"][number]>) => setEditing(current => current && ({ ...current, profile: { ...current.profile, ...update } }));
  const sizeLists: Array<[scope: string, kind: SizeKind, rules: SizeRules]> = sizeKinds.flatMap(kind =>
    [[kind, kind, value.sizes[kind]], ...(value.remuxSizes ? [[`remux-${kind}`, kind, value.remuxSizes[kind]]] : [])] as Array<[string, SizeKind, SizeRules]>);
  const invalidSizes = sizeLists.reduce((count, [scope, kind, rules]) => count + Object.entries(rules).reduce((sum, [quality, rule]) =>
    sum + (["min", "preferred", "max"] as const).filter(field => {
      const text = sizeText[`${scope} ${quality} ${field}`];
      return text !== undefined && "error" in parseSize(text, field, rule, sizeFactor(referenceRuntime[kind]));
    }).length, 0), 0);
  const blocked = invalidSizes > 0 ? `Correct ${invalidSizes === 1 ? "the size value" : `${invalidSizes} size values`} marked in red before saving.` : "";
  const clearDraft = () => { setDraft(null); setSizeText({}); setHandSizes({}); setCustomKinds({}); setClosedRemux(null); };
  const update = (next: QualityConfiguration) => setDraft(same(next, saved) ? null : next);
  const setSizes = (kind: SizeKind, rules: SizeRules) => update({ ...value, sizes: { ...value.sizes, [kind]: rules } });
  const clearSizeText = (kind: SizeKind, qualities: readonly string[]) =>
    setSizeText(current => Object.fromEntries(Object.entries(current).filter(([key]) => !qualities.some(quality => key.startsWith(`${kind} ${quality} `)))));
  const ownSizes = (kind: SizeKind) => handSizes[kind] ?? saved.sizes[kind];
  const editSize = (kind: SizeKind, quality: string, rule: SizeRule) => {
    const rules = { ...value.sizes[kind], [quality]: rule };
    // While a preset stays selected, only the edited quality is the person's own. The others are still a preview.
    setHandSizes(current => ({ ...current, [kind]: matchingPreset(kind, rules) ? { ...ownSizes(kind), [quality]: rule } : rules }));
    setSizes(kind, rules);
  };
  const choosePreset = (kind: SizeKind, preset: SizePreset | "custom") => {
    const own = ownSizes(kind);
    setCustomKinds(current => ({ ...current, [kind]: preset === "custom" }));
    clearSizeText(kind, presetQualities);
    setSizes(kind, preset === "custom" ? own : applyPreset(preset, kind, own));
  };
  const resetSizes = (kind: SizeKind) => {
    setHandSizes(current => ({ ...current, [kind]: undefined }));
    setCustomKinds(current => ({ ...current, [kind]: false }));
    clearSizeText(kind, Object.keys(value.sizes[kind]));
    setSizes(kind, saved.sizes[kind]);
  };
  const clearRemuxText = () => setSizeText(current => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith("remux-"))));
  const setRemux = (remuxSizes: RemuxSizes | undefined) => {
    const { remuxSizes: _previous, ...rest } = value;
    update(remuxSizes ? { ...rest, remuxSizes } : rest);
  };
  const toggleRemux = (on: boolean) => {
    if (!on) { setClosedRemux(value.remuxSizes ?? null); clearRemuxText(); }
    setRemux(on ? closedRemux ?? saved.remuxSizes ?? openRemuxSizes() : undefined);
  };
  const resetRemux = () => { setClosedRemux(null); clearRemuxText(); setRemux(saved.remuxSizes); };
  const setCodec = (codec: string | null) => {
    const { preferredVideoCodec: _previous, ...rest } = value;
    update(codec === "hevc" || codec === "h264" ? { ...rest, preferredVideoCodec: codec } : rest);
  };
  const save = async () => {
    if (blocked) { setNote(blocked, "error"); return; }
    setBusy(true);
    try { await api.saveQuality(value); await client.invalidateQueries({ queryKey: ["quality"] }); clearDraft(); setNote("Quality management saved."); }
    catch (error) { setNote((error as Error).message, "error"); }
    finally { setBusy(false); }
  };
  // The profile pane saves its own profile only. Sizes and the codec stay a draft until Save changes.
  const saveProfile = async (index: number, profile: QualityConfiguration["profiles"][number]) => {
    const profiles = saved.profiles.map((p, i) => i === index ? profile : p);
    setBusy(true);
    try { await api.saveQuality({ ...saved, profiles }); await client.invalidateQueries({ queryKey: ["quality"] }); setDraft(current => current && { ...current, profiles }); setEditing(null); setNote("Quality management saved."); }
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
            <Table.Td><Group gap="xs" wrap="nowrap">{profile.preferredQualities.map(quality => <QualityTag key={quality} value={quality} />)}</Group>{profile.remuxOnly && <Text size="xs" c="dimmed" mt={4}>Blu-ray Remux only</Text>}</Table.Td>
            <Table.Td>{profile.upgradeAllowed ? <QualityTag value={profile.cutoff} /> : "Disabled"}</Table.Td>
            <Table.Td>{profile.preferProperRepack ? "Preferred" : "No preference"}</Table.Td>
            <Table.Td><Button size="compact-xs" variant="default" aria-label={`Edit ${metadataLabel("quality", profile.name)} profile`} onClick={() => setEditing({ index, profile: { ...profile, preferredQualities: [...profile.preferredQualities] } })}>Edit</Button></Table.Td>
          </Table.Tr>)}</Table.Tbody>
        </Table></Table.ScrollContainer>
        <Text size="xs" c="dimmed">Size alone does not trigger replacement. Resolution downgrades are blocked.</Text>
        <Select className="quality-codec" mt="md" label="Preferred video codec" value={value.preferredVideoCodec ?? "none"} disabled={busy} allowDeselect={false}
          description="Applies to all profiles. Quality and proper / repack rank first, then the codec, then size. Other codecs stay allowed, and the codec never causes a replacement."
          data={[{ value: "none", label: "No preference" }, { value: "hevc", label: "HEVC (H.265)" }, { value: "h264", label: "H.264 (AVC)" }]} onChange={setCodec} />
      </Stack></Tabs.Panel>
      <Tabs.Panel value="sizes" pt="md"><Stack>
        <Text size="sm" c="dimmed" maw="65ch">Presets set the preferred and maximum sizes of 1080p and 2160p. Estimates use the reference runtime, so real totals differ.</Text>
        <Text size="sm" c="dimmed" maw="65ch">Drag the ends of each bar to set the minimum and maximum, and the dot to set the preferred size. Type exact values in GB. Leave preferred or maximum empty for no target or no limit.</Text>
        {sizeKinds.map(kind => <section key={kind}>
          <Group justify="space-between" align="baseline" mb="xs"><Title order={2}>{kind === "movie" ? "Movies" : "Episodes"}</Title><Text size="sm" c="dimmed">{kind === "movie" ? "2-hour reference runtime" : "45-minute reference runtime"}</Text></Group>
          <QualitySizePresets kind={kind} saved={saved.sizes[kind]} own={ownSizes(kind)} rules={value.sizes[kind]} custom={!!customKinds[kind]} busy={busy}
            changed={JSON.stringify(saved.sizes[kind]) !== JSON.stringify(value.sizes[kind]) || Object.keys(sizeText).some(key => key.startsWith(`${kind} `))}
            choose={preset => choosePreset(kind, preset)} reset={() => resetSizes(kind)} />
          <SizeDefinitions scope={kind} label={kindNames[kind]} rules={Object.entries(value.sizes[kind])} runtime={referenceRuntime[kind]}
            sizeText={sizeText} setSizeText={setSizeText} change={(quality, rule) => editSize(kind, quality, rule)} />
        </section>)}
        <section className="quality-remux">
          <Title order={2}>Blu-ray Remux</Title>
          <div className="quality-remux-choice">
            <Checkbox label="Use separate sizes for Blu-ray Remux releases" checked={!!value.remuxSizes} disabled={busy} onChange={event => toggleRemux(event.currentTarget.checked)}
              description={value.remuxSizes ? "These sizes apply to Blu-ray Remux releases in every profile. Size presets do not change them."
                : "When this is off, Remux releases use the sizes above. Profiles set to Blu-ray Remux only have no size limits."} />
            <Button size="sm" variant="default" disabled={busy || (JSON.stringify(saved.remuxSizes) === JSON.stringify(value.remuxSizes) && !Object.keys(sizeText).some(key => key.startsWith("remux-")))} onClick={resetRemux}>Reset to saved Remux sizes</Button>
          </div>
          {value.remuxSizes && sizeKinds.map(kind => <div key={kind}>
            <Group justify="space-between" align="baseline" mb="xs"><Title order={3} size="h4">{kind === "movie" ? "Remux movies" : "Remux episodes"}</Title><Text size="sm" c="dimmed">{kind === "movie" ? "2-hour reference runtime" : "45-minute reference runtime"}</Text></Group>
            <SizeDefinitions scope={`remux-${kind}`} label={`Remux ${kindNames[kind].toLowerCase()}`} rules={remuxQualities.map(quality => [quality, value.remuxSizes![kind][quality]] as const)}
              runtime={referenceRuntime[kind]} scale={remuxScales[kind]} sizeText={sizeText} setSizeText={setSizeText}
              change={(quality, rule) => setRemux({ ...value.remuxSizes!, [kind]: { ...value.remuxSizes![kind], [quality]: rule } })} />
          </div>)}
        </section>
        <Text size="sm" c="dimmed">If the movie runtime is missing, Tantalar uses 110 minutes. Episodes need a runtime unless a separate Remux rule has no size limits.</Text>
      </Stack></Tabs.Panel>
      <Tabs.Panel value="recycling" pt="md"><Stack maw={540}>
        <NumberInput label="Recycle-bin retention (days)" min={0} max={3650} allowDecimal={false} value={value.recycleBinDays} onChange={days => update({ ...value, recycleBinDays: Number(days) })} />
        <Text size="sm">Replaced files stay in their library’s recycle bin. Zero disables automatic removal. Cleanup permanently removes expired files.</Text>
        <Button component="a" href="#/admin/jobs" variant="default" w="fit-content">Open cleanup jobs</Button>
      </Stack></Tabs.Panel>
    </Tabs>
    {(draft || blocked) && <Group className="quality-save-bar">
      <Button loading={busy} disabled={!!blocked || !draft} onClick={() => void save()}>Save changes</Button><Button variant="default" disabled={busy} onClick={clearDraft}>Discard changes</Button>
      {blocked && <Text size="sm" c="var(--tantalar-color-danger)">{blocked}</Text>}
    </Group>}
    <SidePane opened={!!editing} onClose={() => !busy && setEditing(null)} title={editing ? `Edit ${metadataLabel("quality", editing.profile.name)} profile` : "Edit profile"} closeLabel="Close" closeDisabled={busy} size="sm">
      {editing && <Stack gap="md">
        <ActionNotice message={note} title="Quality management" severity={severity} revision={revision} />
        <QualityProfileEditor profile={editing.profile} busy={busy} change={editProfile} />
        <PaneFooter><Button variant="default" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button><Button loading={busy} onClick={() => void saveProfile(editing.index, editing.profile)}>Save changes</Button></PaneFooter>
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
        <Checkbox label="Blu-ray Remux only" checked={!!profile.remuxOnly} disabled={busy} onChange={e => change({ remuxOnly: e.currentTarget.checked || undefined })}
          description="Accepts a release only when its name clearly says both Blu-ray and REMUX. Tantalar does not verify that the video is the original from the disc. Allowed qualities and upgrades stay the same. Sizes have no limit unless Blu-ray Remux sizes are set in Quality definitions." />
        <QualityOrder qualities={profile.preferredQualities} cutoff={profile.cutoff} busy={busy} change={preferredQualities => change({ preferredQualities })} />
  </Stack>;
}
