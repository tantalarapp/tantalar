import { basename } from "node:path";
import { parseFileEpisodes } from "../episode-resolution.js";
import { stat } from "node:fs/promises";
import { parseEpisodeItemKey } from "@tantalar/contracts";
import { PluginDocumentStore, type Db, type DownloadJobStore, type ReleaseDecisionStore, humanReason } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "../container.js";
import type { EventBus } from "../events.js";
import { safeJobError, type JobResult } from "../scheduler.js";
import { qualityLabels, qualityUpgradeReason, type QualitySettings } from "../quality-settings.js";
import { activeWorkKeys, normalizeQualityProfile, FAILED_BEFORE_REASON, hasAutomaticIndexer, isLocalEpisode, DEFERRED_REASON, WAITS_FOR_RETRY_REASON, searchManagedReleases, refreshManagedDispatchContext } from "./managed-search.js";
import { wantedVersionProfileIds, versionWorkKey } from "../version-profiles.js";
import { GrabPipeline } from "./pipeline.js";
import { SearchTurns } from "./search-turns.js";

/** At most this many files get a search in one run, and the run looks at this many files to find them. */
const SEARCHES = 20;
const FILES = 1000;
const TURNS = "upgrade-turns";
const EPISODE = /^(.*):(S\d{2,3}E\d{2,4})$/;

/** Bounded upgrade pass over installed, monitored media; completed downloads do not block future upgrades. */
export async function runUpgradeSearch(db: Kysely<Db>, container: ServiceContainer, jobs: DownloadJobStore, decisions: ReleaseDecisionStore, bus: EventBus, quality: QualitySettings, runId: string): Promise<JobResult> {
  if (!await hasAutomaticIndexer(container)) {
    return { state: "skipped", outcome: "No indexer allows automatic search.", counts: { searched: 0, grabbed: 0, skipped: 0, failed: 0 } };
  }
  const store = new PluginDocumentStore(db);
  const all = await db.selectFrom("media_catalog").select(["fileId", "itemKey"]).where("itemKey", "not like", "existing:%").orderBy("fileId").execute();
  const turns = await SearchTurns.open({ store, name: TURNS, items: all, key: file => file.fileId, cursor: "upgrade-cursor",
    kind: file => EPISODE.test(file.itemKey) ? "series" : "movie", known: new Set(all.map(file => file.fileId)) });
  const active = await activeWorkKeys(jobs);
  const pipeline = new GrabPipeline({ bus, container, jobs });
  let searched = 0, grabbed = 0, skipped = 0, failed = 0, tried = 0;
  const reasons = new Set<string>();
  const refusedIndexers = new Set<string>();
  const seen = new Set<string>();
  let looked = 0;
  for (const entry of turns.items()) {
    if (tried === SEARCHES || looked === FILES) break;
    const episode = EPISODE.exec(entry.itemKey);
    const kind = episode ? "series" : "movie";
    looked++;
    const file = await db.selectFrom("media_catalog").selectAll().where("fileId", "=", entry.fileId).executeTakeFirst();
    if (!file) continue;
    const before = tried;
    let deferred = false;
    const key = versionWorkKey(file.itemKey, file.versionId);
    try {
      if (seen.has(key) || active.has(key)) {
        if (!seen.has(key) && active.get(key) === "waits-for-retry") reasons.add(WAITS_FOR_RETRY_REASON);
        seen.add(key); skipped++; continue;
      }
      seen.add(key);
      // A release for one episode cannot replace a file that holds several.
      const span = parseEpisodeItemKey(file.itemKey);
      if (span && (span.episodeKeys.length > 1 || (parseFileEpisodes(basename(file.path))?.episodes.length ?? 1) > 1)) {
        skipped++; reasons.add("Upgrades of files with several episodes are not supported."); continue;
      }
      const id = episode?.[1] ?? file.itemKey;
      const record = await container.resolve(`dev.tantalar.capability.automation.${kind === "movie" ? "movies" : "series"}`).invoke(kind === "movie" ? "get-movie" : "get-series", kind === "movie" ? { movieId: id } : { seriesId: id }) as Record<string, unknown>;
      if (episode && isLocalEpisode(record, episode[2]!)) { skipped++; continue; }
      const library = await db.selectFrom("libraries").select("enabled").where("id", "=", file.libraryId).executeTakeFirst();
      if (kind === "movie" && !wantedVersionProfileIds(record).includes(file.versionId)) { skipped++; continue; }
      const version = await quality.versions.get(file.versionId);
      if (!record.monitored || !library?.enabled || (version.destinationLibraryId ?? record.destinationLibraryId) !== file.libraryId) { skipped++; continue; }
      // No release can improve a file that already has the best quality of its profile. Do not ask the indexers for it.
      const profile = await quality.effective(version.qualityProfile ?? normalizeQualityProfile(record.profile), kind, undefined, file.versionId === "default");
      const installed = (await quality.installed(file.itemKey, file.versionId))?.quality ?? file.quality;
      const allowed = profile.preferredQualities.length ? profile.preferredQualities : qualityLabels;
      if (installed && allowed.every(candidate => qualityUpgradeReason(profile, installed, candidate))) { skipped++; continue; }
      tried++;
      // Read the media file only for an eligible item. A stat can wake a sleeping array disk.
      if (!(await stat(file.path)).isFile()) { skipped++; reasons.add("Installed file is unavailable. Rescan its library."); continue; }
      const result = await searchManagedReleases(container, decisions, kind, id, "automatic", episode?.[2], bus, undefined, runId, quality, file.versionId, quality.versions, jobs, false, refusedIndexers);
      deferred = result.deferred;
      if (deferred && !result.failures.length) { skipped++; reasons.add(DEFERRED_REASON); continue; }
      if (!deferred) searched++;
      if (result.failures.length && !result.candidates.length && !result.failedBefore) { failed++; reasons.add("Indexer search failed. Check Acquisition → Indexers."); continue; }
      if (!result.context.availabilityMet) { skipped++; reasons.add("Availability threshold has not been reached."); continue; }
      const dispatch = await pipeline.decide({ itemKey: file.itemKey, versionId: file.versionId, candidates: result.candidates, profile: result.context.profile, blacklistedGuids: result.blacklistedGuids, mode: "automatic", correlationId: runId,
        refreshContext: () => refreshManagedDispatchContext(container, kind, id, episode?.[2], file.versionId, quality.versions, quality, result.context.profile),
      });
      const candidate = result.candidates.find(c => c.release.guid === (dispatch.verdict.winnerGuid ?? dispatch.refusedGuid)) ?? result.candidates[0];
      if (candidate) await decisions.record({ itemKey: file.itemKey, versionId: file.versionId, mode: "automatic", outcome: dispatch.grabbed ? "accepted" : "rejected", guid: candidate.release.guid, title: candidate.release.title,
        reasons: (dispatch.grabbed ? dispatch.verdict.reasons : [dispatch.blockedReason ?? "no_qualifying_release"]).map(r => humanReason(r, { quality: candidate.quality })) });
      if (dispatch.grabbed) { grabbed++; active.set(key, "active"); }
      else { skipped++; reasons.add(`${String(record.title ?? record.name)}: ${result.failedBefore && (dispatch.blockedReason ?? "no_qualifying_release") === "no_qualifying_release" ? FAILED_BEFORE_REASON : humanReason(dispatch.blockedReason ?? "no_qualifying_release")}`); }
    } catch (error) {
      if ([400, 404, 409].includes(Number((error as { statusCode?: number }).statusCode))) skipped++;
      else {
        failed++;
        // A plugin that does not answer must not hold the run for each file.
        if (tried === before) tried++;
      }
      reasons.add(safeJobError(error));
    }
    finally {
      if (deferred) { tried = before; turns.deferred(entry); }
      else {
        turns.done(entry, tried > before);
        if (tried > before) await turns.save();
      }
    }
  }
  await turns.save();
  return { state: failed ? searched ? "partial" : "blocked" : all.length ? "succeeded" : "skipped", outcome: `${searched} searched, ${grabbed} upgrades grabbed, ${skipped} skipped, ${failed} failed.`, counts: { searched, grabbed, skipped, failed }, reasons: [...reasons] };
}
