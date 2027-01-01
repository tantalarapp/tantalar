/**
 * Grab decision pipeline.
 *
 * Wanted item → candidate releases → comparison verdict event → grab
 * decision (auto or interactive) → client dispatch. Every step emits an
 * immutable event carrying the caller's correlationId, so the full chain
 * reconstructs from the log.
 *
 * Security invariants (ADR-0015):
 *  - tracker announce safety is asked of the tracker plugin; core stores no
 *    tracker rules and never sees passkeys;
 *  - a download may only be dispatched to a client whose tunnel binding is
 *    explicitly healthy (fail-closed kill switch).
 */
import {
  CapabilityNames,
  EventTypes,
  DownloadClientError,
  isDownloadClientError,
  grabPauseOf,
  validateDownloadRequest,
  validateDownloadStatus,
  type CandidateRelease,
  type ComparisonVerdict,
  type DownloadRequest,
  type DownloadStatus,
  type QualityProfile,
  type ReleaseKind,
} from "@tantalar/contracts";
import { createHash } from "node:crypto";
import { importFailure, isReplaceable, type DownloadJobStore } from "@tantalar/db";
import type { DownloadJobRecord } from "@tantalar/contracts";
import type { EventBus } from "../events.js";
import type { CapabilityProvider, ServiceContainer } from "../container.js";
import { AMBIGUOUS_DOWNLOAD_REASON } from "../download-manager.js";
import { CONFIGURED_INDEXERS } from "../indexer-settings.js";
import { compareReleases, releaseFingerprint, releaseSourceRef, toCandidate } from "./comparer.js";
import { isConfirmedOverride } from "./override.js";

export interface GrabPipelineOptions {
  readonly bus: EventBus;
  readonly container: ServiceContainer;
  /** Optional compatibility-adapter selection; native engines are preferred. */
  readonly providerPluginIds?: Partial<Record<ReleaseKind, string>>;
  readonly jobs?: DownloadJobStore;
}

export interface DecideInput {
  readonly itemKey: string;
  readonly versionId?: string;
  readonly candidates: ReadonlyArray<CandidateRelease>;
  readonly profile: QualityProfile;
  readonly blacklistedGuids?: readonly string[];
  /** interactive = operator picks the guid explicitly. */
  readonly mode: "automatic" | "interactive";
  /** Required for interactive mode: which candidate to grab. */
  readonly chosenGuid?: string;
  /** Interactive mode only: the rejection reasons the administrator confirmed for the chosen release. */
  readonly overrideReasons?: readonly string[];
  readonly correlationId?: string;
  /** Re-read the managed assignment and policy while this item's lock is held. */
  readonly refreshContext?: () => Promise<{ profile: QualityProfile; versionId: string; itemKey: string; checkDestination?: () => Promise<void> }>;
}

/**
 * True when resolving a release page or fetching its download link failed
 * because that release link is dead/404/unreachable (not a client outage,
 * kill-switch block, or active-download conflict).
 */
function isDeadReleaseLinkError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "blocked" || code === "duplicate_release") return false;
  const msg = String((error as Error).message ?? "");
  if (/no provider for |kill switch|vpn binding blocks|another version already holds|already active|wanted item changed|internet torrent downloads are disabled|no usenet|no news server|not enough.*space|insufficient.*space|configured download root/i.test(msg)) {
    return false;
  }
  if (code === "not_found" || code === "parse_error" || code === "invalid_query") return true;
  if (/\b(?:404|410)\b|not found|dead link|no download link|no torrent|failed to fetch|could not be reached|did not answer|empty response|invalid nzb|invalid torrent|malformed nzb|malformed torrent|indexer release fetch failed|choose another release|the site could not be read/i.test(msg)) {
    return true;
  }
  return false;
}

export interface SkippedDeadRelease {
  readonly guid: string;
  readonly title: string;
  readonly quality: string;
  readonly reason: string;
}

export interface DispatchResult {
  readonly grabbed: boolean;
  readonly verdict: ComparisonVerdict;
  readonly download?: DownloadStatus;
  readonly blockedReason?:
    | "no_qualifying_release"
    | "announce_not_allowed"
    | "tunnel_down"
    | "no_download_client"
    | "interactive_pick_missing"
    | "duplicate_release"
    | "dead_release_link"
    | "grab_limit";
  /** Rejections that a confirmed manual override set aside for this grab. */
  readonly overriddenReasons?: readonly string[];
  /** The release the download client refused, when every fallback was refused. */
  readonly refusedGuid?: string;
  /** Reason text when the last eligible candidate failed due to a dead release link. */
  readonly deadLinkReason?: string;
  /** Candidates skipped during automatic search because their release page or link was dead. */
  readonly skippedDeadReleases?: readonly SkippedDeadRelease[];
}

const INDEXER_CAP = "dev.tantalar.capability.indexer";
const DOWNLOAD_CLIENT_CAP = "dev.tantalar.capability.download-client";
const RELEASE_REQUESTS_CAP = CapabilityNames.ReleaseRequests;
const TRACKER_RULES_CAP = "dev.tantalar.capability.tracker.rules";
const VPN_BINDING_CAP = "dev.tantalar.capability.vpn-binding";
const NATIVE_PROVIDER: Record<ReleaseKind, string> = {
  torrent: "dev.tantalar.plugin.torrent-native",
  nzb: "dev.tantalar.plugin.usenet-native",
};

/** The other client of each kind. The administrator turns the built-in one off to use it. */
const OTHER_PROVIDER: Record<ReleaseKind, string> = {
  torrent: "dev.tantalar.plugin.qbittorrent",
  nzb: "dev.tantalar.plugin.sabnzbd",
};

/** The file of this release comes from its indexer. A magnet link needs no request. */
const isWebAddress = (url: string): boolean => /^https?:/i.test(url);

async function removeReplaced(client: CapabilityProvider, job: DownloadJobRecord, keepFiles: boolean): Promise<void> {
  const downloadId = job.providerJobId;
  // The files of an ambiguous job can belong to another download.
  if (keepFiles || job.failureReason === AMBIGUOUS_DOWNLOAD_REASON) {
    await client.invoke("remove", { downloadId, keepFiles: true });
    return;
  }
  try {
    await client.invoke("remove", { downloadId, keepFiles: false });
  } catch {
    // A client refuses to delete files that it cannot prove are its own, or that a tracker rule protects.
    await client.invoke("remove", { downloadId, keepFiles: true });
  }
}

/** Why a new download cannot start: the item still has another one. The person retries or removes that one first. */
export function heldDownload(job: DownloadJobRecord | null | undefined, sourceUrl: string): string | null {
  if (!job || isReplaceable(job)) return null;
  if (importFailure(job)) return "The last download of this title is complete, but its import failed. Retry the import or remove the download in Downloads, then choose a release again.";
  return job.sourceRef === releaseSourceRef(sourceUrl) ? null : `Another release of this title is already in Downloads: ${job.title}. Remove it there, then choose this release again.`;
}

/** Add a release. `link` is the address for the client when the search result gave only the page of the release. A client can answer with the failed download that it still holds for the item: drop that one, then add again. */
export async function addToClient(container: ServiceContainer, client: CapabilityProvider, request: DownloadRequest, jobs?: DownloadJobStore, link: Pick<DownloadRequest, "sourceUrl" | "publicOnly"> = request): Promise<{ status: DownloadStatus; droppedJobId?: string }> {
  const { sourceUrl, publicOnly } = link;
  const add = async () => {
    // This client does not say when it asks the indexer for the file, so the handover counts.
    if (!client.reportsReleaseRequests && isWebAddress(sourceUrl)) {
      await container.providers(RELEASE_REQUESTS_CAP)[0]?.invoke("begin", { indexerId: request.trackerId, url: sourceUrl });
    }
    return validateDownloadStatus(
      await client.invoke("add", { ...request, sourceUrl, ...(publicOnly ? { publicOnly } : {}) }),
      { itemKey: request.itemKey },
    );
  };
  const status = await add();
  const held = await jobs?.findByProvider(client.pluginId, status.downloadId);
  if (!held || !isReplaceable(held)) return { status };
  // The same release continues with the files that it has.
  await removeReplaced(client, held, held.sourceRef === releaseSourceRef(request.sourceUrl));
  return { status: await add(), droppedJobId: held.jobId };
}

/** Remove a replaced failed download and its files from its client, because no queue entry can do it later. */
export async function dropReplaced(container: ServiceContainer, job: DownloadJobRecord): Promise<void> {
  try {
    // A second torrent with the same name uses the same folder, so its files must stay.
    await removeReplaced(container.resolveProvider(DOWNLOAD_CLIENT_CAP, job.providerPluginId), job, job.source === "torrent");
  } catch { /* The client is not available, or it already dropped the download. */ }
}

// Serialize sibling decisions across API and scheduled acquisition pipelines.
const pendingDecisions = new WeakMap<ServiceContainer, Map<string, Promise<void>>>();

export class GrabPipeline {
  readonly #opts: GrabPipelineOptions;
  /** In-memory blacklist. */
  readonly #blacklist = new Set<string>();

  constructor(opts: GrabPipelineOptions) {
    this.#opts = opts;
  }

  blacklist(): readonly string[] {
    return [...this.#blacklist];
  }

  addToBlacklist(guid: string): void {
    this.#blacklist.add(guid);
  }

  async decide(input: DecideInput): Promise<DispatchResult> {
    let pending = pendingDecisions.get(this.#opts.container);
    if (!pending) pendingDecisions.set(this.#opts.container, pending = new Map());
    const previous = pending.get(input.itemKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    pending.set(input.itemKey, current);
    await previous;
    try { return await this.#decide(input); }
    finally {
      if (pending.get(input.itemKey) === current) pending.delete(input.itemKey);
      release();
    }
  }

  async #decide(
    input: DecideInput,
    excludedSources: readonly string[] = [],
    deadReleases: readonly SkippedDeadRelease[] = [],
    /** The first release that waits for the grab limit of its indexer. */
    waitingGuid?: string,
  ): Promise<DispatchResult> {
    let checkDestination: (() => Promise<void>) | undefined;
    if (input.refreshContext) {
      // The refresh may only update policy. A different target would dispatch this search's release to another item.
      const fresh = await input.refreshContext();
      if (fresh.itemKey !== input.itemKey || fresh.versionId !== (input.versionId ?? "default")) {
        throw Object.assign(new Error("The wanted item changed during the search. Search again."), { statusCode: 409 });
      }
      checkDestination = fresh.checkDestination;
      input = { ...input, profile: fresh.profile };
    }
    const emit = (type: string, payload: Record<string, unknown>): Promise<void> =>
      this.#opts.bus
        .publish({
          type,
          producer: "core",
          payload: { ...payload, versionId: input.versionId ?? "default" },
          ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
        })
        .then(() => undefined);

    const verdict = compareReleases({
      itemKey: input.itemKey,
      candidates: input.candidates,
      siblingSourceRefs: [...(await this.#opts.jobs?.siblingSourceRefs(input.itemKey, input.versionId) ?? []), ...excludedSources],
      profile: input.profile,
      blacklistedGuids: [...new Set([...(input.blacklistedGuids ?? []), ...this.#blacklist])],
    });
    const candidateByGuid = new Map(input.candidates.map((candidate) => [candidate.release.guid, candidate]));
    const eventId = (guid: string): string => releaseFingerprint(candidateByGuid.get(guid)!);
    await emit(EventTypes.ComparisonVerdict, {
      itemKey: input.itemKey,
      winnerGuid: verdict.winnerGuid ? eventId(verdict.winnerGuid) : null,
      rankedGuids: verdict.rankedGuids.map(eventId),
      reasons: verdict.reasons,
      rejected: verdict.rejected.map((rejection) => ({ guid: eventId(rejection.guid), reason: rejection.reason })),
      assessments: (verdict.assessments ?? []).map((assessment) => ({
        guid: eventId(assessment.guid),
        accepted: assessment.accepted,
        reasons: assessment.reasons,
      })),
      candidates: input.candidates.map((candidate) => ({
        guid: releaseFingerprint(candidate),
        title: candidate.release.title,
        kind: candidate.release.kind,
        indexerId: candidate.release.indexerId,
        quality: candidate.quality,
        sizeBytes: candidate.release.sizeBytes,
        seeders: candidate.release.seeders ?? null,
        language: candidate.release.language ?? null,
        properOrRepack: candidate.properOrRepack,
      })),
    });

    let chosenGuid: string | null;
    let overriddenReasons: readonly string[] | undefined;
    if (input.mode === "interactive") {
      chosenGuid = input.chosenGuid ?? null;
      const picked = input.candidates.find(candidate => candidate.release.guid === chosenGuid);
      const assessment = verdict.assessments?.find(row => row.guid === chosenGuid);
      // The profile above is the refreshed one, so a policy change after the confirmation is caught here.
      if (picked && isConfirmedOverride(input.profile, picked, assessment, input.overrideReasons)) {
        overriddenReasons = assessment!.reasons;
      } else if (chosenGuid === null || !verdict.rankedGuids.includes(chosenGuid)) {
        if (chosenGuid === null) {
          await emit(EventTypes.GrabDecision, { itemKey: input.itemKey, decided: false, reason: "interactive_pick_missing" });
          return { grabbed: false, verdict, blockedReason: "interactive_pick_missing" };
        }
        if (assessment?.reasons.includes("release_held_by_sibling_version")) {
          await emit(EventTypes.GrabDecision, { itemKey: input.itemKey, decided: false, reason: "duplicate_release" });
          return { grabbed: false, verdict, blockedReason: "duplicate_release" };
        }
        if (picked) {
          await emit(EventTypes.GrabDecision, { itemKey: input.itemKey, decided: false, reason: "no_qualifying_release" });
          return { grabbed: false, verdict, blockedReason: "no_qualifying_release" };
        }
        throw new DownloadClientError("invalid_request", `chosen guid ${chosenGuid} not among candidates`);
      }
    } else {
      chosenGuid = verdict.winnerGuid;
    }

    if (chosenGuid === null) {
      // A release that only waits can still be downloaded later, so it decides before a dead link.
      const reason = waitingGuid
        ? "grab_limit"
        : deadReleases.length
        ? "dead_release_link"
        : excludedSources.length
          ? "duplicate_release"
          : "no_qualifying_release";
      const lastDead = deadReleases.at(-1);
      await emit(EventTypes.GrabDecision, {
        itemKey: input.itemKey,
        decided: false,
        reason,
        ...(lastDead ? { detail: lastDead.reason } : {}),
      });
      return {
        grabbed: false,
        verdict,
        blockedReason: reason,
        ...(lastDead ? { refusedGuid: lastDead.guid, deadLinkReason: lastDead.reason } : {}),
        ...(waitingGuid ? { refusedGuid: waitingGuid } : {}),
        ...(deadReleases.length ? { skippedDeadReleases: deadReleases } : {}),
      };
    }

    const chosen = input.candidates.find((c) => c.release.guid === chosenGuid);
    if (!chosen) throw new DownloadClientError("invalid_request", "candidate vanished between steps");

    // Another indexer can have a suitable release now, so leave out the ones that cannot be requested.
    const withoutIndexer = () => this.#decide(
      { ...input, candidates: input.candidates.filter(({ release }) => release.indexerId !== chosen.release.indexerId || !isWebAddress(release.downloadUrl)) },
      excludedSources, deadReleases, waitingGuid ?? chosen.release.guid,
    );
    if (input.mode === "automatic" && isWebAddress(chosen.release.downloadUrl)) {
      const paused = await this.#opts.container.providers(RELEASE_REQUESTS_CAP)[0]?.invoke("paused", { indexerIds: [chosen.release.indexerId] }) as { indexerIds: string[] } | undefined;
      if (paused?.indexerIds.length) return withoutIndexer();
    }

    // Announce safety: ask the tracker plugin when the release names one.
    if (chosen.release.kind === "torrent" && chosen.release.downloadUrl.startsWith("magnet:") === false) {
      const allowed = await this.#checkAnnounce(chosen);
      if (!allowed.allowed) {
        await emit(EventTypes.GrabDecision, {
          itemKey: input.itemKey,
          decided: false,
          reason: "announce_not_allowed",
          code: allowed.reason,
        });
        return { grabbed: false, verdict, blockedReason: "announce_not_allowed" };
      }
    }

    // Do not touch NAS paths during searches that have no eligible download.
    await checkDestination?.();
    await emit(EventTypes.GrabDecision, {
      itemKey: input.itemKey,
      decided: true,
      releaseId: releaseFingerprint(chosen),
      mode: input.mode,
      ...(overriddenReasons ? { overriddenReasons } : {}),
    });

    try {
      const status = await this.#dispatch(chosen, input.itemKey, emit, input.correlationId, input.versionId);
      return {
        grabbed: true,
        verdict,
        ...(status ? { download: status } : {}),
        ...(overriddenReasons ? { overriddenReasons } : {}),
        ...(deadReleases.length ? { skippedDeadReleases: deadReleases } : {}),
      };
    } catch (error) {
      if (isDownloadClientError(error, "duplicate_release")) {
        await emit(EventTypes.GrabDecision, { itemKey: input.itemKey, decided: false, reason: "duplicate_release" });
        if (input.mode === "automatic") {
          const next = await this.#decide(input, [...excludedSources, releaseSourceRef(chosen.release.downloadUrl)], deadReleases, waitingGuid);
          return next.grabbed || next.verdict.winnerGuid ? next : { ...next, refusedGuid: next.refusedGuid ?? chosen.release.guid };
        }
        return { grabbed: false, verdict, blockedReason: "duplicate_release" };
      }
      // Another grab took the last place after the check above.
      if (input.mode === "automatic" && grabPauseOf(error)) {
        await emit(EventTypes.GrabDecision, { itemKey: input.itemKey, decided: false, reason: "grab_limit", releaseId: releaseFingerprint(chosen) });
        return withoutIndexer();
      }
      if (input.mode === "automatic" && isDeadReleaseLinkError(error)) {
        const detail = error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "release link could not be downloaded";
        await emit(EventTypes.GrabDecision, {
          itemKey: input.itemKey,
          decided: false,
          reason: "dead_release_link",
          releaseId: releaseFingerprint(chosen),
          detail,
        });
        const nextDead: SkippedDeadRelease[] = [
          ...deadReleases,
          { guid: chosen.release.guid, title: chosen.release.title, quality: chosen.quality, reason: detail },
        ];
        const next = await this.#decide(
          { ...input, blacklistedGuids: [...(input.blacklistedGuids ?? []), chosen.release.guid] },
          [...excludedSources, releaseSourceRef(chosen.release.downloadUrl)],
          nextDead,
          waitingGuid,
        );
        return next.grabbed || next.verdict.winnerGuid
          ? next
          : { ...next, refusedGuid: next.refusedGuid ?? chosen.release.guid, deadLinkReason: next.deadLinkReason ?? detail };
      }
      throw error;
    }
  }

  async #checkAnnounce(candidate: CandidateRelease): Promise<{ allowed: boolean; reason: string }> {
    const indexerId = candidate.release.indexerId;
    if (!this.#opts.container.hasProviders(TRACKER_RULES_CAP)) {
      // No tracker plugin declared: fixture/public trackers pass through.
      return { allowed: true, reason: "host_allowed" };
    }
    try {
      const provider = this.#opts.container.resolve(TRACKER_RULES_CAP);
      const out = (await provider.invoke("check-announce", {
        downloadUrl: candidate.release.downloadUrl,
        trackerId: indexerId,
      })) as { allowed?: boolean; reason?: string };
      return { allowed: Boolean(out?.allowed), reason: String(out?.reason ?? "host_not_declared") };
    } catch {
      return { allowed: false, reason: "host_not_declared" };
    }
  }

  /** A site file can give only the page of a release. The configured indexers know how to find its link. */
  async #downloadLink({ release }: CandidateRelease): Promise<Pick<DownloadRequest, "sourceUrl" | "publicOnly">> {
    if (release.kind !== "torrent" || release.downloadUrl.startsWith("magnet:")) return { sourceUrl: release.downloadUrl };
    const indexers = this.#opts.container.providers(INDEXER_CAP).find((provider) => provider.pluginId === CONFIGURED_INDEXERS);
    if (!indexers) return { sourceUrl: release.downloadUrl };
    const { url, publicOnly } = await indexers.invoke("resolve-download", { indexerId: release.indexerId, url: release.downloadUrl, title: release.title }) as { url: string; publicOnly?: boolean };
    return { sourceUrl: url, ...(publicOnly ? { publicOnly } : {}) };
  }

  /**
   * Fail-closed dispatch: resolve the tunnel binding FIRST; a bound client
   * with anything other than explicit healthy state blocks the grab BEFORE
   * any transfer could fall back to the default route.
   */
  async #dispatch(
    candidate: CandidateRelease,
    itemKey: string,
    emit: (type: string, payload: Record<string, unknown>) => Promise<void>,
    correlationId?: string,
    versionId = "default",
  ): Promise<DownloadStatus> {
    let clientProvider;
    try {
      const providers = this.#opts.container.providers(DOWNLOAD_CLIENT_CAP);
      const { kind } = candidate.release;
      const mounted = (id: string) => providers.some((provider) => provider.pluginId === id);
      const nativeId = NATIVE_PROVIDER[kind];
      const selectedId = this.#opts.providerPluginIds?.[kind] ?? (mounted(nativeId) ? nativeId : OTHER_PROVIDER[kind]);
      clientProvider = mounted(selectedId)
        ? this.#opts.container.resolveProvider(DOWNLOAD_CLIENT_CAP, selectedId)
        : this.#opts.container.resolve(DOWNLOAD_CLIENT_CAP);
    } catch {
      await emit(EventTypes.GrabDecision, { itemKey, decided: false, reason: "no_download_client" });
      throw new DownloadClientError("unavailable", "no provider for dev.tantalar.capability.download-client");
    }

    // Fail-closed dispatch: resolve the tunnel binding FIRST; a bound client
    // with anything other than explicit healthy state blocks the grab BEFORE
    // any transfer could fall back to the default route. The gate identity is
    // the DOWNLOAD CLIENT's plugin id, never the release's indexer id.
    if (this.#opts.container.hasProviders(VPN_BINDING_CAP)) {
      const vpn = this.#opts.container.resolve(VPN_BINDING_CAP);
      const clientId = clientProvider.pluginId;
      const check = (await vpn.invoke("pre-dispatch-check", {
        clientId,
      })) as { allowDispatch?: boolean; health?: string; profileId?: string | null };
      await emit(EventTypes.DispatchGateChecked, {
        clientId,
        profileId: check?.profileId ?? null,
        health: check?.health ?? "down",
        allowed: check?.allowDispatch === true,
      });
      if (!check?.allowDispatch) {
        await emit(EventTypes.TunnelHealthChanged, {
          clientId,
          profileId: check?.profileId ?? null,
          health: check?.health ?? "down",
          dispatchBlocked: true,
        });
        throw new DownloadClientError(
          "blocked",
          `kill switch: dispatch blocked, tunnel ${String(check?.profileId ?? "?")} health=${String(check?.health ?? "down")}`,
        );
      }
    } else {
      await emit(EventTypes.DispatchGateChecked, {
        clientId: clientProvider.pluginId,
        profileId: null,
        health: "not_configured",
        allowed: true,
      });
    }

    const request: DownloadRequest = validateDownloadRequest({
      itemKey,
      title: candidate.release.title,
      kind: candidate.release.kind,
      sourceUrl: candidate.release.downloadUrl,
      versionId,
      trackerId: candidate.release.indexerId,
      correlationId,
    });

    if ((await this.#opts.jobs?.siblingSourceRefs(itemKey, versionId))?.includes(releaseSourceRef(request.sourceUrl))) {
      throw new DownloadClientError("duplicate_release", "Another version already holds this release.");
    }
    const held = heldDownload(await this.#opts.jobs?.findActive(itemKey, request.kind === "nzb" ? "usenet" : "torrent", versionId), request.sourceUrl);
    if (held) throw Object.assign(new Error(held), { statusCode: 409 });
    // The job keeps the link of the search result, so that the same release is recognized later.
    let { status, droppedJobId } = await addToClient(this.#opts.container, clientProvider, request, this.#opts.jobs, await this.#downloadLink(candidate));
    if (this.#opts.jobs) {
      const sourceRef = releaseSourceRef(request.sourceUrl);
      let createdRecordId: string | null = null;
      try {
        const { record, created, replaced } = await this.#opts.jobs.create({
          itemKey: request.itemKey,
          versionId,
          title: request.title,
          source: request.kind === "nzb" ? "usenet" : "torrent",
          providerPluginId: clientProvider.pluginId,
          providerJobId: status.downloadId,
          sourceRef,
          sizeBytes: status.sizeBytes,
          correlationId,
        });
        if (!created) {
          if (record.providerJobId !== status.downloadId) {
            await clientProvider.invoke("remove", { downloadId: status.downloadId, keepFiles: true }).catch(() => undefined);
          }
          if (!record.providerJobId) throw new DownloadClientError("unavailable", "existing job has no provider identity");
          status = {
            downloadId: record.providerJobId,
            itemKey: record.itemKey,
            state: record.state,
            progressPercent: record.progressPercent,
            sizeBytes: record.sizeBytes,
          };
        } else {
          createdRecordId = record.jobId;
          await this.#opts.jobs.updateProgress(record.jobId, {
            state: status.state,
            progressPercent: status.progressPercent,
            sizeBytes: status.sizeBytes,
          });
          if (replaced && replaced.jobId !== droppedJobId) await dropReplaced(this.#opts.container, replaced);
        }
      } catch (error) {
        if (createdRecordId) await this.#opts.jobs.remove(createdRecordId).catch(() => undefined);
        const existing = await this.#opts.jobs.findByProvider(clientProvider.pluginId, status.downloadId).catch(() => null);
        if (!existing || existing.jobId === createdRecordId) {
          await clientProvider.invoke("remove", { downloadId: status.downloadId, keepFiles: true }).catch(() => undefined);
        }
        throw error;
      }
    }
    await emit(EventTypes.ClientDispatch, {
      itemKey: request.itemKey,
      clientId: clientProvider.pluginId,
      downloadId: status.downloadId,
    });
    await emit(EventTypes.DownloadQueued, {
      itemKey: request.itemKey,
      downloadId: status.downloadId,
      state: status.state,
    });
    return status;
  }

  /** Handle a failed download: blacklist + auto re-search signal. */
  async handleFailure(itemKey: string, guid: string): Promise<{ blacklisted: boolean }> {
    this.addToBlacklist(guid);
    await this.#opts.bus.publish({
      type: EventTypes.BlacklistAdded,
      producer: "core",
      payload: { itemKey, candidateId: createHash("sha256").update(guid).digest("hex") },
    });
    return { blacklisted: true };
  }
}

export { compareReleases, toCandidate };
