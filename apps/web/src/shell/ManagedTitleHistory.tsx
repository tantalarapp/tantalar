/**
 * The History section of a managed title: when and how it was added, and each later change that Tantalar recorded.
 * It sends no request while `active` is false.
 */
import { Fragment, type ReactNode, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button, Text, Title } from "@mantine/core";
import type { TitleHistory, TitleHistoryEntry, TitleSetting, TitleSettingChange } from "@tantalar/contracts";
import { api, type ManagedMediaItem } from "../api";
import { fullName } from "../components/CodecTag";
import { QualityTag, qualityText } from "../components/QualityTag";
import { formatShortDate } from "../date";
import { stateLabel } from "../state-label";
import { SectionError } from "./ManagedTitleFiles";
import "./title-history.css";

const PAGE = 50;
const clock = (at: string) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const moment = (at: string) => `${formatShortDate(at)} at ${clock(at)}`;
/** A long release name breaks after a separator, not inside a word. */
const breakable = (name: string) => name.split(/(?<=[._-])/).map((part, index) => <Fragment key={index}>{index ? <wbr /> : null}{part}</Fragment>);

/** `S01E01 to S01E12, S02E03`. After four parts, only the number of the other episodes. */
export function episodeRanges(keys: readonly string[]): string {
  const ranges: Array<{ first: string; last: string; season?: string; end: number; count: number }> = [];
  for (const key of keys) {
    const [, season, start, end] = /^S(\d+)E(\d+)(?:-E(\d+))?$/.exec(key) ?? [];
    const range = ranges.at(-1);
    if (range && season !== undefined && range.season === season && Number(start) === range.end + 1) {
      Object.assign(range, { last: key, end: Number(end ?? start), count: range.count + 1 });
    } else ranges.push({ first: key, last: key, season, end: Number(end ?? start), count: 1 });
  }
  const more = ranges.slice(4).reduce((sum, range) => sum + range.count, 0);
  return ranges.slice(0, 4).map(range => range.count === 1 ? range.first : `${range.first} to ${range.last}`).join(", ") + (more ? ` and ${more} more` : "");
}

const MONITOR_MODES: Record<string, string> = { all: "All episodes", future: "Future episodes", missing: "Missing episodes", none: "None" };
/** The name of each setting on this page, its value in words, and the word for no value. */
const SETTINGS: Record<TitleSetting, { label: string; value?: (value: string) => string; empty?: string }> = {
  title: { label: "Title" }, year: { label: "Year" }, overview: { label: "Overview" }, artworkUrl: { label: "Poster image link" },
  monitored: { label: "Monitoring", value: value => value === "true" ? "Monitored" : "Unmonitored" },
  monitorMode: { label: "Monitoring", value: value => MONITOR_MODES[value] ?? value },
  searchSpecials: { label: "Specials", value: value => value === "true" ? "Search automatically" : "No automatic searches" },
  qualityProfile: { label: "Quality profile", value: qualityText },
  videoCodecOverride: { label: "Preferred video codec", value: value => value === "none" ? "No preference" : fullName(value) ?? value, empty: "Profile default" },
  languages: { label: "Languages", empty: "All" }, minimumAvailability: { label: "Minimum availability", value: stateLabel },
  destinationLibraryId: { label: "Destination library" }, wantedVersionProfileIds: { label: "Versions" },
};
const valueOf = ({ field }: TitleSettingChange, value: string | null) => value === null ? SETTINGS[field].empty ?? "Not set" : SETTINGS[field].value?.(value) ?? value;

const files = (count: number, one: string, many: string) => count === 1 ? one : many.replace("#", count.toLocaleString());

function headline(entry: TitleHistoryEntry): string {
  const { count, library } = entry;
  switch (entry.type) {
    case "added": return "Added";
    case "added-again": return "Added again while already managed";
    case "removed": return "Removed from managed titles";
    case "settings": return !entry.changes ? "Settings saved"
      : entry.changes.length === 1 ? `${SETTINGS[entry.changes[0]!.field].label} changed` : `${entry.changes.length} settings changed`;
    case "monitoring": return entry.monitored ? "Monitoring turned on" : "Monitoring turned off";
    case "metadata": return "Metadata refreshed";
    case "artwork": {
      const image = entry.artwork?.variant === "backdrop" ? "Backdrop" : "Poster";
      return entry.artwork?.custom ? `${image} uploaded` : `${image} reset to the provider image`;
    }
    case "tags": return entry.tags?.length ? "Tags changed" : "Tags removed";
    case "download-started": return "Download started";
    case "download-failed": return "Download failed";
    case "download-removed": return "Download removed from the queue";
    case "release-allowed": return "Blocked release allowed again";
    case "file-found": return files(count, "File found", "# files found") + (library ? ` in ${library}` : "");
    case "file-imported": return entry.upgraded ? files(count, "File replaced", "# files replaced") : files(count, "File added", "# files added") + (library ? ` to ${library}` : "");
    case "file-matched": return files(count, "File matched to this title", "# files matched to this title");
    case "file-moved": return entry.version ? `File moved to version ${entry.version}` : "File moved to another version";
    case "file-renamed": return files(count, "File renamed", "# files renamed");
    case "file-recycled": return "Duplicate file moved to the recycle bin";
    case "import-failed": return count === 1 ? "Import failed" : `Import failed ${count.toLocaleString()} times`;
  }
}

/** Who or what did it, when the record says so. */
function actor(entry: TitleHistoryEntry): string | undefined {
  if (entry.source === "library-scan") return "by a library scan";
  if (entry.source === "film-list") return entry.listName ? `by the film list ${entry.listName}` : "by a film list";
  if (entry.type === "download-started") return entry.by ? `Chosen by ${entry.by}` : entry.mode === "automatic" ? "Found by an automatic search" : entry.mode ? "Chosen by hand" : undefined;
  return entry.by && `by ${entry.by}`;
}

function facts(entry: TitleHistoryEntry): string {
  const by = actor(entry);
  const text = [
    ...(entry.episodes?.length ? [episodeRanges(entry.episodes)] : []),
    ...(entry.from && clock(entry.from) !== clock(entry.at) ? [`from ${formatShortDate(entry.from) === formatShortDate(entry.at) ? clock(entry.from) : moment(entry.from)} to ${clock(entry.at)}`] : []),
    ...(by ? [by] : []),
  ].join(" · ");
  return text && text[0]!.toUpperCase() + text.slice(1);
}

function Entry({ entry }: { readonly entry: TitleHistoryEntry }) {
  const line = facts(entry);
  const values = entry.changes?.filter(change => change.from !== undefined || change.to !== undefined) ?? [];
  const named = entry.changes?.filter(change => !values.includes(change)) ?? [];
  const failed = entry.type === "download-failed" || entry.type === "import-failed";
  return <li className="tantalar-history__entry">
    <time className="tantalar-history__time" dateTime={entry.at}>{clock(entry.at)}</time>
    <div className="tantalar-history__what">
      <div className="tantalar-history__headline" data-failed={failed || undefined}>
        <span>{headline(entry)}</span>
        {entry.previousQuality && entry.quality ? <><QualityTag value={entry.previousQuality} /><span aria-label="to">→</span></> : null}
        {entry.quality ? <QualityTag value={entry.quality} /> : null}
      </div>
      {entry.release ? <div>{breakable(entry.release)}</div> : null}
      {values.map(change => <div key={change.field}>
        {entry.changes!.length > 1 ? `${SETTINGS[change.field].label}: ` : null}{valueOf(change, change.from ?? null)} <span aria-label="to">→</span> {valueOf(change, change.to ?? null)}
      </div>)}
      {named.length && entry.changes!.length > 1 ? <div>{named.map(change => SETTINGS[change.field].label).join(", ")}</div> : null}
      {entry.type === "settings" && !entry.changes ? <div>The record does not say which values changed.</div> : null}
      {entry.tags?.length ? <div>{entry.tags.join(", ")}</div> : null}
      {entry.reason ? <div>{entry.reason}</div> : null}
      {line ? <div className="tantalar-history__facts">{line}</div> : null}
    </div>
  </li>;
}

/** When and how the title was added. A missing record stays missing: no other date takes its place. */
function Added({ history: { added, oldestAt } }: { readonly history: TitleHistory }) {
  const by = added && actor(added);
  const [fact, note]: [string, ReactNode] = added
    ? [`Added on ${moment(added.at)}${by ? ` ${by}` : ""}`, by ? null : "There is no record of who or what added it."]
    : ["Date added not recorded", oldestAt ? `The oldest record of this title is from ${moment(oldestAt)}.` : "There are no records of this title yet. New changes will show here."];
  return <div className="tantalar-history__added">
    <Text fw={600}>{fact}</Text>
    {note ? <Text size="sm" c="dimmed">{note}</Text> : null}
  </div>;
}

export function ManagedTitleHistory({ kind, id, active }: { readonly kind: ManagedMediaItem["kind"]; readonly id: string; readonly active: boolean }) {
  const [limit, setLimit] = useState(PAGE);
  const history = useQuery({
    queryKey: ["admin", "media", "managed", kind, id, "history", limit],
    queryFn: ({ signal }) => api.managedHistory(kind, id, limit, signal),
    enabled: active,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const data = history.data;
  const days = new Map<string, TitleHistoryEntry[]>();
  for (const entry of data?.entries ?? []) {
    const day = formatShortDate(entry.at);
    days.set(day, [...days.get(day) ?? [], entry]);
  }
  const older = data ? data.total - data.entries.length : 0;
  return <section id="manage-history" className="manage-section tantalar-history" aria-labelledby="manage-history-heading" data-loading={history.isLoading || undefined} hidden={!active}>
    <Title order={2} size="h3" id="manage-history-heading">History</Title>
    {history.isError ? <SectionError title="The history could not be loaded" error={history.error} onRetry={() => void history.refetch()} />
      : !data ? <Text role="status" c="dimmed">Loading history…</Text>
      : <>
        <Added history={data} />
        {[...days].map(([day, entries]) => <div key={day} className="tantalar-history__day">
          <Title order={3} size="sm">{day}</Title>
          <ul>{entries.map(entry => <Entry key={entry.id} entry={entry} />)}</ul>
        </div>)}
        {older > 0 ? <Button type="button" variant="default" className="tantalar-history__more" loading={history.isFetching} onClick={() => setLimit(limit + PAGE)}>
          Show {Math.min(PAGE, older)} older
        </Button> : null}
        {older > 0 ? null : <Text size="sm" c="dimmed">{data.total || !data.oldestAt ? "" : "No later changes are recorded. "}Files that were renamed or deleted outside Tantalar have no entry.</Text>}
      </>}
  </section>;
}
