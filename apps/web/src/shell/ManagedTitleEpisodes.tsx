import { formatCalendarDate } from "../date";
/** The Episodes section of a managed series, one page at a time. It sends no request while `active` is false. */
import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button, Title } from "@mantine/core";
import { api, type EpisodePresentation } from "../api";
import { DenseGrid, initialExplorerQuery, type ExplorerQuery } from "../admin/DenseGrid";
import { MediaArtwork } from "../components/MovieMetadata";
import { releasesHref } from "./control-routes";
import { SectionError } from "./ManagedTitleFiles";

export function ManagedTitleEpisodes({ id, active }: { readonly id: string; readonly active: boolean }) {
  const [query, setQuery] = useState<ExplorerQuery>(initialExplorerQuery);
  const page = useQuery({
    queryKey: ["admin", "media", "managed", "series", id, "episodes", query],
    queryFn: ({ signal }) => api.managedEpisodes(id, query, signal),
    enabled: active,
    placeholderData: keepPreviousData,
    retry: false,
  });
  return <section id="manage-episodes" className="manage-section" aria-labelledby="manage-episodes-heading" data-loading={page.isLoading || undefined} hidden={!active}>
    <Title order={2} size="h3" id="manage-episodes-heading">Episodes</Title>
    {page.isError ? <SectionError title="The episodes could not be loaded" error={page.error} onRetry={() => void page.refetch()} />
      : <DenseGrid<EpisodePresentation> testId="series-episodes-grid" ariaLabel="series episodes" data={page.data?.items ?? []} total={page.data?.total ?? 0}
        initialQuery={query} onQueryChange={setQuery} loading={page.isFetching} defaultView="list" listLayout="summary"
        emptyMessage="No episodes. Refresh metadata to get them."
        artwork={episode => <MediaArtwork src={episode.artworkUrl} title={episode.title} variant="backdrop" />}
        filters={[{ id: "season", label: "Season", options: (page.data?.facets.season ?? []).map(value => ({ value, label: `Season ${value}` })) }]}
        columns={[
          { id: "title", header: "Title", accessorKey: "title", size: 240 },
          { id: "episodeKey", header: "Episode", accessorKey: "episodeKey", size: 100, meta: { compact: true } },
          { id: "airDate", header: "Air date", accessorKey: "airDate", size: 115, meta: { summary: value => formatCalendarDate(String(value)) } },
          { id: "runtimeMinutes", header: "Runtime", accessorKey: "runtimeMinutes", size: 90, meta: { summary: value => value ? `${value} min` : undefined }, cell: ({ row }) => row.original.runtimeMinutes ? `${row.original.runtimeMinutes} min` : "Unknown" },
          { id: "actions", header: "Actions", enableHiding: false, size: 160, cell: ({ row }) => <Button component="a" href={releasesHref("series", id, row.original.episodeKey)} size="xs" variant="default">Search releases</Button> },
        ]}
      />}
  </section>;
}
