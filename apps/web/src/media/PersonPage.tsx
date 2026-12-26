/**
 * A person page (`#/people/<name>`): every film and show in this account's
 * library that credits the person, one card per title, newest first. The
 * server filters the authorized library and sends the results in pages.
 */
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button, Skeleton, Text, Title } from "@mantine/core";
import { IconChevronLeft, IconPerson } from "symbols-react";
import { api } from "../api";
import { ErrorState, PosterCard } from "../pages/ProductPages";
import { useTitleReturnFocus } from "./title-link";
import { PersonAvatar } from "./people";
import "./media.css";
import "./people.css";

function back() {
  if (window.history.length > 1) window.history.back();
  else window.location.hash = "#/home";
}

export function PersonPage({ name, onWatch }: { name: string; onWatch: (fileId: string, anyVersion?: boolean) => void }) {
  const results = useInfiniteQuery({
    queryKey: ["library", "person", name],
    queryFn: ({ pageParam, signal }) => api.person(name, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (last, pages) => pages.length * last.pageSize < (last.total ?? 0) ? pages.length + 1 : undefined,
    staleTime: 60_000,
  });
  useTitleReturnFocus(results.isSuccess);
  const items = results.data?.pages.flatMap((page) => page.items) ?? [];
  const total = results.data?.pages[0]?.total ?? 0;
  const portraitFrom = items[0]?.metadataFileId ?? items[0]?.fileId;

  return (
    <div className="tantalar-media-page tantalar-person" data-testid="person-page">
      <Button variant="subtle" size="compact-md" className="tantalar-media-back" leftSection={<IconChevronLeft aria-hidden="true" />} onClick={back}>
        Back
      </Button>
      <header className="tantalar-person__header">
        {results.isPending ? <Skeleton circle className="tantalar-person-avatar" data-size="lg" /> : <PersonAvatar fileId={portraitFrom} name={name} size="lg" />}
        <div className="tantalar-person__heading">
          <Title order={1} className="tantalar-media-page__title">{name}</Title>
          {results.isSuccess ? (
            <Text className="tantalar-media-page__count tantalar-tabular" data-testid="person-count">
              {total === 1 ? "1 title in your library" : `${total.toLocaleString()} titles in your library`}
            </Text>
          ) : null}
        </div>
      </header>

      {results.isPending ? (
        <div className="tantalar-media-grid" role="status" aria-busy="true" aria-label="Loading titles…">
          {Array.from({ length: 6 }, (_, index) => <Skeleton key={index} radius="md" className="tantalar-media-skeleton-card" />)}
        </div>
      ) : results.isError && !items.length ? (
        <ErrorState message={(results.error as Error).message} onRetry={() => void results.refetch()} />
      ) : !items.length ? (
        <div className="tantalar-media-empty">
          <IconPerson aria-hidden="true" />
          <Text size="sm">No films or shows in your library credit {name}.</Text>
        </div>
      ) : (
        <>
          <div className="tantalar-media-grid" aria-label={`Titles with ${name}`} role="list">
            {items.map((item) => (
              <div role="listitem" key={item.fileId}>
                <PosterCard item={item} testId={`person-item-${item.fileId}`} onPlay={() => onWatch(item.fileId, true)} />
              </div>
            ))}
          </div>
          {results.hasNextPage || results.isFetchNextPageError ? (
            <div className="tantalar-person__more">
              {results.isFetchNextPageError ? <Text size="sm" role="alert">More titles could not load.</Text> : null}
              <Button variant="default" className="tantalar-media-button--glass" loading={results.isFetchingNextPage}
                onClick={() => void results.fetchNextPage()}>
                {results.isFetchNextPageError ? "Try again" : `Show more (${(total - items.length).toLocaleString()} left)`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
