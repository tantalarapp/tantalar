/** The rows of a managed series: each episode with its files, or what is known about a file that it does not have. */
import { Button } from "@mantine/core";
import type { ColumnDef } from "@tanstack/react-table";
import { episodeKeysOf } from "@tantalar/contracts";
import type { EpisodeWithFiles, ManagedFile } from "../api";
import { DenseGrid, type DenseGridProps, type ExplorerQuery } from "../admin/DenseGrid";
import { CodecTag } from "../components/CodecTag";
import { MediaArtwork } from "../components/MovieMetadata";
import { QualityTag } from "../components/QualityTag";
import { RemuxTag } from "../components/RemuxTag";
import { formatCalendarDate } from "../date";
import { releasesHref } from "./control-routes";
import { ManagedFileName } from "./ManagedFileName";

const STATUS: Record<EpisodeWithFiles["fileStatus"], string> = { available: "Available", missing: "Missing", upcoming: "Not aired yet", none: "No file" };

const STAGES: Record<NonNullable<EpisodeWithFiles["transfer"]>["stage"], string> = {
  queued: "Queued", downloading: "Downloading", paused: "Paused", space: "Waiting for space",
  waiting: "Waiting", processing: "Processing", verifying: "Verifying", repairing: "Repairing",
  extracting: "Extracting", awaiting_import: "Waiting to import", copying: "Importing · Copying",
  hashing: "Importing · Hashing", recycling: "Saving the old file",
};

function fileLabel(row: EpisodeWithFiles) {
  const live = row.transfer;
  if (!live) return STATUS[row.fileStatus];
  return STAGES[live.stage] + (live.percent === undefined ? "" : ` ${live.percent}%`);
}

/** The other episodes that one file holds, for example S01E02 in the row of S01E01. */
function otherEpisodes(file: ManagedFile, episodeKey: string): string {
  return episodeKeysOf(file.itemKey.slice(file.itemKey.lastIndexOf(":") + 1).toUpperCase()).filter(key => key !== episodeKey).join(", ");
}

export function ManagedTitleEpisodes({ id, rows, total, facets, query, onQueryChange, loading, fileFilters, libraryName }: {
  readonly id: string;
  readonly rows: readonly EpisodeWithFiles[];
  readonly total: number;
  readonly facets: Readonly<Record<string, readonly string[]>>;
  readonly query: ExplorerQuery;
  readonly onQueryChange: (query: ExplorerQuery) => void;
  readonly loading: boolean;
  /** Quality, codec and the other facts of a file. */
  readonly fileFilters: NonNullable<DenseGridProps<EpisodeWithFiles>["filters"]>;
  /** The library of a file, when it says more than the header of the page. */
  readonly libraryName: (file: ManagedFile) => string | undefined;
}) {
  const statuses = (Object.keys(STATUS) as EpisodeWithFiles["fileStatus"][]).filter(status => facets.fileStatus?.includes(status));
  const columns: ColumnDef<EpisodeWithFiles, unknown>[] = [
    { id: "title", header: "Title", accessorFn: row => row.notListed ? "Episode not in the series list" : row.title, size: 240 },
    { id: "episodeKey", header: "Episode", accessorKey: "episodeKey", size: 100, meta: { compact: true } },
    { id: "airDate", header: "Air date", accessorKey: "airDate", size: 115, meta: { summary: value => formatCalendarDate(String(value)) } },
    { id: "runtimeMinutes", header: "Runtime", accessorKey: "runtimeMinutes", size: 90, meta: { summary: value => value ? `${value} min` : undefined }, cell: ({ row }) => row.original.runtimeMinutes ? `${row.original.runtimeMinutes} min` : null },
    // Keep the existing files visible during an upgrade.
    { id: "fileStatus", header: "File", accessorFn: row => row.files.length && !row.transfer ? undefined : fileLabel(row), size: 190, meta: { compact: true },
      cell: ({ row: { original: row } }) => <span className="manage-episode__status" data-missing={!row.transfer && row.fileStatus === "missing" || undefined}>{fileLabel(row)}</span> },
    { id: "actions", header: "Actions", enableHiding: false, size: 160, cell: ({ row: { original: row } }) => row.notListed ? null
      : <Button component="a" href={releasesHref("series", id, row.episodeKey)} size="xs" variant="default">Search releases</Button> },
  ];
  return <DenseGrid<EpisodeWithFiles> testId="series-episodes-grid" ariaLabel="series episodes" data={rows} total={total}
    initialQuery={query} onQueryChange={onQueryChange} loading={loading} defaultView="list" listLayout="summary"
    emptyMessage="No episodes and no files. Refresh metadata to get the episodes."
    artwork={row => <MediaArtwork src={row.artworkUrl} title={row.title} variant="backdrop" />}
    filters={[
      ...(statuses.length > 1 ? [{ id: "fileStatus", label: "File", options: statuses.map(value => ({ value, label: STATUS[value] })) }] : []),
      { id: "season", label: "Season", options: (facets.season ?? []).map(value => ({ value, label: value === "0" ? "Specials" : `Season ${value}` })) },
      ...fileFilters,
    ]}
    columns={columns}
    rowDetail={row => row.files.length ? <ul className="manage-episode__files" aria-label={`Files of ${row.episodeKey}`}>
      {row.files.map(file => {
        const others = row.notListed ? "" : otherEpisodes(file, row.episodeKey), library = libraryName(file);
        return <li key={file.fileId}>
          <ManagedFileName path={file.path} />
          <span className="manage-episode__tags"><QualityTag value={file.quality} /><CodecTag value={file.videoCodec} /><RemuxTag value={file.bluRayRemux} /></span>
          {others || library ? <span className="manage-episode__note">{[others ? `Also holds ${others}` : "", library ?? ""].filter(Boolean).join(" · ")}</span> : null}
        </li>;
      })}
    </ul> : null}
  />;
}
