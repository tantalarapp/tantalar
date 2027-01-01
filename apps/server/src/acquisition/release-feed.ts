/**
 * New uploads: read the newest uploads of each indexer and compare them here with every wanted title and every file
 * that can get a better quality. One request serves all titles. The search of one title stays for older releases,
 * for titles that were added later, and for indexers without a list of new uploads.
 */
import type { DownloadJobRecord, IndexedRelease } from "@tantalar/contracts";
import { isReplaceable, type Db, type DownloadJobStore, type ReleaseDecisionStore } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "../container.js";
import type { EventBus } from "../events.js";
import { CONFIGURED_INDEXERS, type NewUploads } from "../indexer-settings.js";
import type { QualitySettings } from "../quality-settings.js";
import type { JobResult } from "../scheduler.js";
import { versionWorkKey } from "../version-profiles.js";
import { releaseSourceRef } from "./comparer.js";
import {
  acquireOffered, episodeLabel, hasAutomaticIndexer, joined, listManagedWanted, matchesEpisode, matchesMovie, normalize,
  seriesIdentity, type ManagedWantedItem,
} from "./managed-search.js";
import { GrabPipeline } from "./pipeline.js";
import { runUpgradeSearch } from "./upgrade-search.js";

interface FeedDeps {
  readonly db: Kysely<Db>;
  readonly container: ServiceContainer;
  readonly decisions: ReleaseDecisionStore;
  readonly jobs: DownloadJobStore;
  readonly bus: EventBus;
  readonly quality?: QualitySettings;
  readonly runId: string;
}

/** A wanted title or an installed file, with the title that a release must name. */
type Target =
  | { readonly key: string; readonly itemKey: string; readonly id: string; readonly episodeKey?: string; readonly task: ManagedWantedItem }
  | { readonly key: string; readonly itemKey: string; readonly id: string; readonly episodeKey?: string; readonly fileId: string };

const EPISODE_KEY = /^S(\d+)E(\d+)$/;
const EPISODE_ITEM = /^(.*):(S\d+E\d+)$/;
const groupBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) { const group = groups.get(key(item)); if (group) group.push(item); else groups.set(key(item), [item]); }
  return groups;
};
const inGroup = (release: IndexedRelease, group: number) => release.categories.some(id => Math.floor(id / 1000) === group);
/** The indexer puts the release only with films (2000) or only with series (5000). Many releases have no such category. */
const onlyMovie = (release: IndexedRelease) => inGroup(release, 2) && !inGroup(release, 5);
const onlySeries = (release: IndexedRelease) => inGroup(release, 5) && !inGroup(release, 2);

/** The releases that name each target. The dispatch reads the rules of the title again. */
async function match(container: ServiceContainer, targets: readonly Target[], releases: readonly IndexedRelease[]): Promise<Map<Target, IndexedRelease[]>> {
  const found = new Map<Target, IndexedRelease[]>();
  const add = (target: Target, release: IndexedRelease) => { const list = found.get(target); if (list) list.push(release); else found.set(target, [release]); };

  const films = targets.filter(target => !target.episodeKey);
  if (films.length && container.hasProviders("dev.tantalar.capability.automation.movies")) {
    const { movies = [] } = await container.resolve("dev.tantalar.capability.automation.movies").invoke("list-movies", {}) as { movies?: Record<string, unknown>[] };
    const wanted = groupBy(films, target => target.id);
    // A lookup by the first words, because a library can have thousands of films.
    const byName = new Map<string, Array<{ title: string; year: number; targets: Target[] }>>();
    for (const movie of movies) {
      const title = String(movie.title ?? "").slice(0, 300);
      const own = wanted.get(String(movie.movieId ?? movie.id));
      const name = normalize(title);
      if (own && name) byName.set(name, [...byName.get(name) ?? [], { title, year: typeof movie.year === "number" ? Math.trunc(movie.year) : 0, targets: own }]);
    }
    for (const release of releases) {
      // "Title 2019 S01E02" starts like the film of that year.
      if (onlySeries(release) || /\bS\d{1,3}(?:\s?E\d|\b)/i.test(release.title.replace(/[._]/g, " "))) continue;
      const words = normalize(release.title).split(" ");
      for (let count = 1; count <= words.length; count++) {
        for (const film of byName.get(words.slice(0, count).join(" ")) ?? []) {
          if (matchesMovie(release.title, film.title, film.year)) for (const target of film.targets) add(target, release);
        }
      }
    }
  }

  const episodes = groupBy(targets.filter(target => target.episodeKey), target => {
    const [, season, episode] = EPISODE_KEY.exec(target.episodeKey!) ?? [];
    return `${Number(season)}:${Number(episode)}`;
  });
  const named = releases.flatMap(release => {
    if (onlyMovie(release)) return [];
    const { label, marker } = episodeLabel(release.title);
    if (!marker) return [];
    const possible = marker.episodes.flatMap(episode => (episodes.get(`${marker.season}:${episode}`) ?? []).map(target => ({ target, episode })));
    return possible.length ? [{ release, season: marker.season, show: joined(normalize(label.slice(0, marker.start)).split(" ")), possible }] : [];
  });
  if (!named.length || !container.hasProviders("dev.tantalar.capability.automation.series")) return found;
  const episodeKeys: Record<string, string[]> = {};
  for (const { possible } of named) for (const { target } of possible) (episodeKeys[target.id] ??= []).push(target.episodeKey!);
  const answer = await container.resolve("dev.tantalar.capability.automation.series").invoke("get-series-batch", {
    seriesIds: Object.keys(episodeKeys), episodeKeys: Object.fromEntries(Object.entries(episodeKeys).map(([id, keys]) => [id, [...new Set(keys)]])),
  }) as { series?: Record<string, Record<string, unknown> & { episodes?: Array<Record<string, unknown>> }> };
  const identities = new Map<Target, ReturnType<typeof seriesIdentity> & { plain: string[] }>();
  const identity = (target: Target) => {
    const known = identities.get(target);
    if (known) return known;
    const series = answer.series?.[target.id];
    if (!series) return null;
    const episode = series.episodes?.find(item => item.episodeKey === target.episodeKey);
    const names = seriesIdentity(series, episode?.providerQuery ?? episode?.query ?? series.name);
    // Every accepted name of the show starts with the name before "(2019)" or "(US)".
    const value = { ...names, plain: names.seriesNames.map(name => joined(normalize(name.replace(/\s*\([^)]*\)\s*$/, "")).split(" "))) };
    identities.set(target, value);
    return value;
  };
  for (const { release, season, show, possible } of named) {
    for (const { target, episode } of possible) {
      const series = identity(target);
      // This test is fast, and a library can have the same episode number in hundreds of shows.
      if (!series?.plain.some(name => show.includes(name))) continue;
      if (matchesEpisode(release.title, series.seriesNames, series.seriesYear, season, episode, series.seriesOrigin)) add(target, release);
    }
  }
  return found;
}

const releaseName = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ".");

/** One upload can name two episodes, and two indexers can list one upload. Another title that downloads it keeps it. */
function heldByOther(all: readonly DownloadJobRecord[], target: Target, versionId: string): (release: IndexedRelease) => boolean {
  const other = all.filter(job => !isReplaceable(job) && (job.itemKey !== target.itemKey || job.versionId !== versionId));
  const sources = new Set(other.map(job => job.sourceRef));
  const names = new Set(other.map(job => releaseName(job.title)));
  return release => sources.has(releaseSourceRef(release.downloadUrl)) || names.has(releaseName(release.title));
}

const counted = (count: number, one: string, more = `${one}s`) => `${count} ${count === 1 ? one : more}`;

export async function runReleaseFeed({ db, container, decisions, jobs, bus, quality, runId }: FeedDeps): Promise<JobResult> {
  const indexers = container.providers("dev.tantalar.capability.indexer");
  const configured = indexers.find(provider => provider.pluginId === CONFIGURED_INDEXERS);
  if (!configured || !await hasAutomaticIndexer(container)) return { state: "skipped", outcome: "No indexer allows automatic search." };
  const answers = await configured.invoke("new-uploads", { correlationId: runId }) as NewUploads[];
  if (!answers.length) return { state: "skipped", outcome: "No indexer has the check of new uploads turned on." };

  const reasons: string[] = [];
  for (const { name, state, gap } of answers) {
    if (state === "unsupported") reasons.push(`${name} gives no list of new uploads. Tantalar searches it for each title instead.`);
    if (state === "waiting") reasons.push(`${name} is paused or at its request limit. Tantalar reads its new uploads after that.`);
    if (state === "failed") reasons.push(`${name} did not answer correctly. Check Acquisition → Indexers.`);
    if (gap) reasons.push(`${name} can have more new uploads than Tantalar read. The search for missing media looks for the rest.`);
  }
  if (indexers.length > 1) reasons.push("Tantalar searches the indexers of other plugins for each title instead.");
  const read = answers.filter(answer => answer.state === "read");
  const releases = read.flatMap(answer => answer.releases);
  /** Uploads whose download could not start now. The next read compares them again. */
  const again = new Set<IndexedRelease>();
  const matched = new Set<IndexedRelease>();
  const grabbed: IndexedRelease[] = [];
  let titles = 0;
  let failed = 0;
  let waiting = 0;

  if (releases.length) {
    const targets: Target[] = [];
    for (const task of await listManagedWanted(container, quality?.versions, true)) {
      if (!task.versionUnavailable) targets.push({ key: versionWorkKey(task.itemKey, task.versionId), itemKey: task.itemKey, id: task.id, ...(task.episodeKey ? { episodeKey: task.episodeKey } : {}), task });
    }
    if (quality) {
      const wanted = new Set(targets.map(({ key }) => key));
      for (const file of await db.selectFrom("media_catalog").select(["fileId", "itemKey", "versionId"]).where("itemKey", "not like", "existing:%").orderBy("fileId").execute()) {
        const key = versionWorkKey(file.itemKey, file.versionId);
        const episode = EPISODE_ITEM.exec(file.itemKey);
        if (!wanted.has(key)) targets.push({ key, itemKey: file.itemKey, id: episode?.[1] ?? file.itemKey, ...(episode ? { episodeKey: episode[2]! } : {}), fileId: file.fileId });
      }
    }
    const pipeline = new GrabPipeline({ bus, container, jobs });
    for (const [target, named] of await match(container, targets, releases)) {
      titles++;
      for (const release of named) matched.add(release);
      const versionId = JSON.parse(target.key)[1] as string;
      const held = heldByOther(await jobs.list(), target, versionId);
      const free = named.filter(release => !held(release));
      if (!free.length) continue;
      const compareAgain = (broken: boolean) => { if (broken) failed++; else waiting++; for (const release of free) again.add(release); };
      const offered = { releases: free, grabbed: (release: IndexedRelease) => { grabbed.push(release); } };
      if ("task" in target) {
        const attempt = await acquireOffered(target.task, { container, decisions, jobs, bus, pipeline, qualitySettings: quality, parentRunId: runId, offered });
        if (attempt.outcome === "failed" || attempt.deferred) compareAgain(!attempt.deferred);
      } else {
        await runUpgradeSearch(db, container, jobs, decisions, bus, quality!, runId, new Map([[target.fileId, { ...offered, again: compareAgain }]]));
      }
    }
  }

  // The last step, so that a stop before it compares the uploads again. A title that downloads then gets no second download.
  for (const answer of read) {
    const own = (release: IndexedRelease) => release.indexerId === answer.indexerId;
    const waits = new Set(answer.releases.filter(release => again.has(release)).map(({ guid }) => guid));
    await configured.invoke("compared-uploads", {
      indexerId: answer.indexerId, source: answer.source, guids: answer.guids.filter(guid => !waits.has(guid)), again: [...waits],
      matched: [...matched].filter(own).length, grabbed: grabbed.filter(own).length,
    });
  }
  if (failed) reasons.push(`${counted(failed, "download")} could not start. Tantalar tries again while the upload is in the list.`);
  if (waiting) reasons.push(`${counted(waiting, "title")} must wait before a download can start. Tantalar compares the upload again.`);
  const broken = failed + answers.filter(answer => answer.state === "failed").length;
  return {
    state: broken ? "partial" : read.length ? "succeeded" : "skipped",
    outcome: read.length
      ? `${counted(releases.length, "new upload")} from ${counted(read.length, "indexer")}, ${counted(titles, "title")} matched, ${grabbed.length} grabbed.`
      : answers.some(answer => answer.state === "early") ? "No indexer is due for a new check yet." : "No new uploads could be read.",
    counts: { uploads: releases.length, matched: titles, grabbed: grabbed.length, failed: broken },
    reasons,
  };
}
