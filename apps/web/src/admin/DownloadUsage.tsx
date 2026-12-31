/**
 * Download speed and received bytes for reporting download clients. The figures
 * come from the clients' network counters, so queue filters, pages and
 * history settings do not change them.
 */
import { useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, NativeSelect, Text } from "@mantine/core";
import { api, type DownloadSpeed, type DownloadSpeedSample, type DownloadUsage as Usage } from "../api";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { formatBytes } from "../format-bytes";
import { UsageChart, type ChartPoint, type ChartTick, type SecondarySeries } from "./DownloadUsageChart";
import "./download-usage.css";

const KNOWN_CLIENT_NAMES: Readonly<Record<string, string>> = {
  "dev.tantalar.plugin.qbittorrent": "qBittorrent",
  "dev.tantalar.plugin.sabnzbd": "SABnzbd",
  "dev.tantalar.plugin.usenet-native": "Native Usenet",
  "dev.tantalar.plugin.torrent-native": "Native Torrent",
};
const CLIENT_ACRONYMS: Readonly<Record<string, string>> = {
  sabnzbd: "SABnzbd",
  qbittorrent: "qBittorrent",
  nzbget: "NZBGet",
  nntp: "NNTP",
  vpn: "VPN",
};

/** Friendly display name for a download client plugin ID. */
export function friendlyClientName(id: string): string {
  if (KNOWN_CLIENT_NAMES[id]) return KNOWN_CLIENT_NAMES[id];
  const slug = id.split(".plugin.").at(-1) ?? id;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map(word => CLIENT_ACRONYMS[word.toLowerCase()] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ") || id;
}
const VIEWS = [{ value: "live", label: "Live" }, { value: "7", label: "7 days" }, { value: "30", label: "30 days" }];
const KIND_LABEL = { usenet: "Usenet", torrent: "Torrent" } as const;
const DAY_MS = 86_400_000;
/** The server samples every 2 s, so 5 minutes is at most 150 samples. */
export const LIVE_WINDOW_MS = 5 * 60_000;
/** Samples further apart than about three measurements are not joined: the server did not measure. */
const LIVE_GAP_MS = 7_000;

/** "2026-12-16" in server time → "Wed 16 Dec". The date has no time, so no zone shift applies. */
export function usageDayLabel(date: string, options: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }): string {
  const [year, month, day] = date.split("-").map(Number);
  if (!year || !month || !day) return date;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString(undefined, { ...options, timeZone: "UTC" });
}

export function speedLabel(bytesPerSecond: number | null | undefined): string {
  return typeof bytesPerSecond === "number" && Number.isFinite(bytesPerSecond) && bytesPerSecond >= 0 ? `${formatBytes(bytesPerSecond)}/s` : "Unavailable";
}

export interface DiskSize {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** What the server sends: the kind of download disk, and null sizes when it could not be read. */
interface DiskReading {
  readonly usedBytes: number | null;
  readonly totalBytes: number | null;
}

export interface SpeedPoint {
  /** Server time of the measurement. */
  readonly at: number;
  readonly bytesPerSecond: number | null;
  /** Download disk at the same time; null when it is not a usable reading. */
  readonly disk: DiskSize | null;
}

/** A measured disk with a size and a used amount inside it, or null. */
export function usableDisk(disk: DiskReading | null | undefined): DiskSize | null {
  if (!disk) return null;
  const { usedBytes, totalBytes } = disk;
  return typeof totalBytes === "number" && Number.isFinite(totalBytes) && totalBytes > 0
    && typeof usedBytes === "number" && Number.isFinite(usedBytes) && usedBytes >= 0 && usedBytes <= totalBytes
    ? { usedBytes, totalBytes }
    : null;
}

/** Used share of the disk, 0 to 100, or null. */
export function usedPercent(disk: DiskReading | null | undefined): number | null {
  const usable = usableDisk(disk);
  return usable ? usable.usedBytes / usable.totalBytes * 100 : null;
}

/** One decimal, so a change of a few gigabytes on a large disk is visible. */
export function percentLabel(percent: number): string {
  return `${percent.toFixed(1)}%`;
}

/** Adds the new server samples and keeps 5 minutes. A new sample replaces known ones from the same time or later. */
export function mergeSpeedSamples(known: readonly DownloadSpeedSample[], next: readonly DownloadSpeedSample[]): readonly DownloadSpeedSample[] {
  const first = next[0]?.sampledAt;
  const all = first === undefined ? known : [...known.filter(sample => sample.sampledAt < first), ...next];
  const from = Date.parse(all.at(-1)?.sampledAt ?? "") - LIVE_WINDOW_MS;
  return all.filter(sample => Date.parse(sample.sampledAt) >= from);
}

/** The chart points of the last 5 minutes. They end in a gap when the server stopped measuring, or when polls fail since `failedForMs`. */
export function speedPoints(speed: Pick<DownloadSpeed, "now" | "samples">, failedForMs: number | null): SpeedPoint[] {
  const now = Date.parse(speed.now) + (failedForMs ?? 0);
  const points = speed.samples.map(({ sampledAt, bytesPerSecond, downloadDisk }): SpeedPoint => ({
    at: Date.parse(sampledAt),
    bytesPerSecond: bytesPerSecond !== null && Number.isFinite(bytesPerSecond) && bytesPerSecond >= 0 ? bytesPerSecond : null,
    disk: usableDisk(downloadDisk),
  })).filter(point => point.at >= now - LIVE_WINDOW_MS);
  const stopped = speed.samples.length > 0 && now - (points.at(-1)?.at ?? 0) > LIVE_GAP_MS;
  if (failedForMs !== null || stopped) points.push({ at: now, bytesPerSecond: null, disk: null });
  return points;
}

/** "Usenet disk" or "Torrent disk": the server measures the disk of that client's first download folder. */
function diskName(kind: "usenet" | "torrent" | undefined): string {
  return kind ? `${KIND_LABEL[kind]} disk` : "Download disk";
}

/** The disk line: a fixed 0 to 100% scale, so a fuller disk always sits higher. */
function diskSeries(kind: "usenet" | "torrent" | undefined): SecondarySeries {
  return { name: kind ? `${KIND_LABEL[kind]} disk used` : "download disk used", max: 100, format: value => value === 0 || value === 100 ? `${value}%` : percentLabel(value) };
}

/** One point per calendar day in the period. Days without a row stay empty: no transfers or no measurement. */
export function dailyPoints(usage: Usage, days: number, provider: string): ChartPoint[] {
  if (!usage.today) return [];
  const [year, month, day] = usage.today.split("-").map(Number);
  if (!year || !month || !day) return [];
  const end = Date.UTC(year, month - 1, day);
  const rows = new Map(usage.days.map(row => [row.date, row]));
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(end - (days - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    const row = rows.get(date);
    const value = !row ? null : provider === "all" ? row.totalBytes : row.providers[provider] ?? null;
    return { key: date, x: index, value, label: usageDayLabel(date) };
  });
}

function timeLabel(at: number, seconds: boolean) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });
}

/** Round clock ticks across the kept samples: at least three, at 10 s to 1 min steps. */
export function liveTicks(start: number, end: number): ChartTick[] {
  const step = [10_000, 15_000, 30_000, 60_000].reverse().find(candidate => (end - start) / candidate >= 3) ?? 10_000;
  const ticks: ChartTick[] = [];
  for (let at = Math.ceil(start / step) * step; at <= end; at += step) ticks.push({ x: at, label: timeLabel(at, step < 60_000) });
  return ticks;
}

function UsageTable({ usage }: { usage: Usage }) {
  if (usage.days.length === 0) return <Text size="sm" c="dimmed">No transfers recorded in this period</Text>;
  return <div className="tantalar-download-usage__scroll" tabIndex={0} role="region" aria-label="Usage by day and provider">
    <table className="tantalar-download-usage__table tantalar-striped">
      <thead>
        <tr>
          <th scope="col">Day</th>
          {usage.providers.map(provider => <th key={provider.id} scope="col">
            <span className="tantalar-download-usage__provider">{provider.name}</span>
            <span className="tantalar-download-usage__kind">{KIND_LABEL[provider.kind]}</span>
          </th>)}
          <th scope="col">Total</th>
        </tr>
      </thead>
      <tbody>
        {usage.days.map(day => <tr key={day.date}>
          <th scope="row">{usageDayLabel(day.date)}</th>
          {usage.providers.map(provider => {
            const bytes = day.providers[provider.id] ?? 0;
            return <td key={provider.id}>{bytes ? formatBytes(bytes) : "–"}</td>;
          })}
          <td>{day.totalBytes ? formatBytes(day.totalBytes) : "–"}</td>
        </tr>)}
      </tbody>
      <tfoot>
        <tr>
          <th scope="row">Total</th>
          {usage.providers.map(provider => <td key={provider.id}>{formatBytes(provider.totalBytes)}</td>)}
          <td>{formatBytes(usage.totalBytes)}</td>
        </tr>
      </tfoot>
    </table>
  </div>;
}

function SpeedTable({ samples, disk }: { samples: readonly SpeedPoint[]; disk: string }) {
  if (samples.length === 0) return <Text size="sm" c="dimmed">No speed samples yet</Text>;
  return <div className="tantalar-download-usage__scroll" tabIndex={0} role="region" aria-label="Speed samples">
    <table className="tantalar-download-usage__table tantalar-striped">
      <thead><tr><th scope="col">Time</th><th scope="col">Speed</th><th scope="col">{disk} used</th></tr></thead>
      <tbody>
        {[...samples].reverse().map(sample => {
          const volume = sample.disk;
          return <tr key={sample.at}>
            <th scope="row">{timeLabel(sample.at, true)}</th>
            <td>{speedLabel(sample.bytesPerSecond)}</td>
            <td>{volume ? `${percentLabel(volume.usedBytes / volume.totalBytes * 100)} of ${formatBytes(volume.totalBytes)}` : "Unavailable"}</td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}

/** Same footprint as the chart, so loading, errors and empty periods do not move the queue. */
function ChartMessage({ actions, children, busy }: { actions: ReactNode; children: ReactNode; busy?: boolean }) {
  return <div className="tantalar-usage-chart">
    <div className="tantalar-usage-chart__bar"><p className="tantalar-usage-chart__readout" />{actions}</div>
    <div className="tantalar-usage-chart__plot tantalar-usage-chart__message" role="status" aria-busy={busy || undefined} data-testid="usage-chart-message">
      {children}
    </div>
  </div>;
}

export function DownloadUsage() {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState("7");
  const [days, setDays] = useState("7");
  const [provider, setProvider] = useState("all");
  const tableId = useId();
  // A hidden tab does not poll. The next answer brings every sample since the last known one, so the chart has no gap.
  const speed = useQuery({
    queryKey: ["downloads", "speed"],
    queryFn: async ({ client, queryKey }): Promise<DownloadSpeed> => {
      const known = client.getQueryData<DownloadSpeed>(queryKey)?.samples ?? [];
      const answer = await api.downloadSpeed(known.at(-1)?.sampledAt);
      return { ...answer, samples: mergeSpeedSamples(known, answer.samples) };
    },
    refetchInterval: 2_000, refetchOnWindowFocus: true, retry: false,
  });
  const usage = useQuery({ queryKey: ["downloads", "usage", days], queryFn: () => api.downloadUsage(Number(days)), refetchInterval: 30_000, retry: false });
  const speedLimits = useQuery({
    queryKey: ["admin", "download-speed-limits"],
    queryFn: () => api.downloadSpeedLimits(),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const samples = speed.data ? speedPoints(speed.data, speed.isError ? speed.errorUpdatedAt - speed.dataUpdatedAt : null) : [];

  const coverage = speed.data ?? usage.data;
  const excluded = coverage?.excludedClients?.map(friendlyClientName);
  const activeLimits = (speedLimits.data?.providers ?? []).filter(limit => limit.bytesPerSecond > 0);
  const today = usage.data ? usage.data.days.find(day => day.date === usage.data?.today)?.totalBytes ?? 0 : undefined;
  const figure = (value: number | undefined) => {
    if (usage.isError || usage.data?.today === null) return "Unavailable";
    if (value === undefined) return "…";
    return value === 0 && coverage?.measuring === false ? "Not measured" : formatBytes(value);
  };
  const live = view === "live";
  const diskNow = speed.isError ? null : usableDisk(speed.data?.downloadDisk);
  const diskKind = speed.data?.downloadDisk?.kind;
  const disk = diskName(diskKind);
  const providers = usage.data?.providers ?? [];
  const selected = providers.find(item => item.id === provider);
  const providerId = selected ? selected.id : "all";

  const groups = (["usenet", "torrent"] as const)
    .map(kind => ({ group: KIND_LABEL[kind], items: providers.filter(item => item.kind === kind).map(item => ({ value: item.id, label: item.name })) }))
    .filter(group => group.items.length > 0);
  const actions = !live && !usage.isError && providers.length > 1
    ? <NativeSelect size="xs" aria-label="Provider" value={providerId} onChange={event => setProvider(event.currentTarget.value)}
      data={[{ value: "all", label: "All providers" }, ...groups]} className="tantalar-usage-chart__provider" />
    : null;

  let chart: ReactNode;
  if (live) {
    const last = samples[samples.length - 1];
    if (!last && !speed.isError) chart = <ChartMessage actions={actions} busy>Collecting speed samples…</ChartMessage>;
    else if (!last || samples.every(sample => sample.bytesPerSecond === null && !sample.disk)) chart = <ChartMessage actions={actions}>Speed is unavailable. No download client is reporting transfers.</ChartMessage>;
    else {
      const start = samples[0]!.at;
      const ticks = liveTicks(start, last.at);
      chart = <UsageChart key="live" label={`Download speed and ${diskSeries(diskKind).name}, last 5 minutes`} unitSuffix="/s" missingText="Speed unavailable" maxStep={LIVE_GAP_MS}
        points={samples.map(sample => ({
          key: String(sample.at), x: sample.at, value: sample.bytesPerSecond, label: timeLabel(sample.at, true), secondary: usedPercent(sample.disk),
        }))}
        domain={[start, last.at]} xTicks={ticks} actions={actions} secondary={diskSeries(diskKind)} />;
    }
  } else if (usage.isError) {
    chart = <ChartMessage actions={actions}>Usage is unavailable. <Button variant="subtle" size="compact-xs" onClick={() => void usage.refetch()}>Retry</Button></ChartMessage>;
  } else if (!usage.data) {
    chart = <ChartMessage actions={actions} busy>Loading…</ChartMessage>;
  } else if (usage.data.today === null) {
    chart = <ChartMessage actions={actions}>This server does not record download usage</ChartMessage>;
  } else {
    const count = Number(days);
    const points = dailyPoints(usage.data, count, providerId);
    const name = selected?.name ?? "all providers";
    chart = points.every(point => point.value === null)
      ? <ChartMessage actions={actions}>No transfers recorded {selected ? `from ${name} ` : ""}in the last {count} days</ChartMessage>
      : <UsageChart key={days} variant="bar" label={`Received per day, ${name}, last ${count} days`} unitSuffix="" missingText="No transfers recorded" maxStep={1}
        points={points} domain={[0, count - 1]} actions={actions}
        xTicks={points.map(point => ({ x: point.x, label: usageDayLabel(point.key, count > 7 ? { day: "numeric", month: "short" } : { weekday: "short" }) }))} />;
  }

  return <section className="tantalar-download-usage" aria-label="Download usage" data-testid="download-usage">
    <div className="tantalar-download-usage__summary">
      <dl className="tantalar-download-usage__figures">
        <div>
          <dt>Speed</dt>
          <dd data-testid="download-speed" title={speed.data?.bytesPerSecond === null ? "No download client is reporting transfers right now" : undefined}>
            {speed.isPending ? "…" : coverage?.measuring === false ? "Not measured" : speedLabel(speed.isError ? null : speed.data.bytesPerSecond)}
          </dd>
        </div>
        <div>
          <dt>Today</dt>
          <dd>{figure(today)}</dd>
        </div>
        <div>
          <dt>{days === "7" ? "Last 7 days" : "Last 30 days"}</dt>
          <dd>{figure(usage.data?.totalBytes)}</dd>
        </div>
        <div>
          <dt>{disk} used</dt>
          <dd data-testid="download-disk">
            {speed.isPending ? "…" : diskNow ? <>{percentLabel(usedPercent(diskNow)!)}<span className="tantalar-download-usage__of"> of {formatBytes(diskNow.totalBytes)}</span></> : "Unavailable"}
          </dd>
        </div>
      </dl>
      <div className="tantalar-download-usage__controls">
        <SegmentedSwitch size="xs" value={view} aria-label="Chart period" data={VIEWS}
          onChange={value => { setView(value); if (value !== "live") setDays(value); }} />
        <Button type="button" variant="default" size="xs" className="tantalar-download-usage__toggle"
          aria-expanded={open} aria-controls={tableId} data-open={open || undefined} onClick={() => setOpen(!open)}>
          {open ? "Hide table" : "Show table"}
        </Button>
      </div>
    </div>
    {activeLimits.length ? (
      <Text size="xs" c="dimmed" data-testid="active-speed-limits">
        {activeLimits.length === 1 ? "Speed limit active: " : "Speed limits active: "}
        {activeLimits.map(limit => `${limit.name} (${speedLabel(limit.bytesPerSecond)})`).join(", ")}. Change in Settings.
      </Text>
    ) : null}
    {excluded?.length ? <Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>Excludes {excluded.join(", ")}. These clients do not report usage right now.</Text> : null}
    {chart}
    <div id={tableId} className="tantalar-download-usage__history" hidden={!open}>
      {live
        ? <SpeedTable samples={samples} disk={disk} />
        : usage.isError
          ? <Text size="sm" c="dimmed">Usage is unavailable</Text>
          : usage.data ? <UsageTable usage={usage.data} /> : <Text size="sm" c="dimmed" role="status">Loading…</Text>}
      <Text size="xs" c="dimmed" className="tantalar-download-usage__note">
        {live
          ? `Speed and disk samples that the server takes every 2 seconds, kept for 5 minutes. ${diskKind === "usenet"
            ? "The chart shows the disk that holds the first configured Usenet download folder."
            : diskKind === "torrent"
              ? "The chart shows the disk that holds the first configured torrent download folder."
              : "No download disk reading is available."} A break in a line means no measurement.`
          : <>Includes native Usenet downloads, fill servers and torrent peers. External download clients are excluded. Days use the server time zone{usage.data?.timeZone ? ` (${usage.data.timeZone})` : ""}. Days without measured transfers are not listed, and the chart leaves them empty.</>}
      </Text>
    </div>
  </section>;
}
