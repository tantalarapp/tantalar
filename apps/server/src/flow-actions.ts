/**
 * Core handlers for the built-in Visual Flows actions. Each one
 * calls a typed kernel service or capability, never a loopback HTTP route.
 */
import { EventTypes, parseEpisodeItemKey } from "@tantalar/contracts";
import type { Db, DownloadJobStore } from "@tantalar/db";
import type { Kysely } from "kysely";
import type { ServiceContainer } from "./container.js";
import type { FlowBuiltinActions } from "./flow-engine.js";
import type { LibraryService } from "./library.js";
import { refreshManagedMetadata } from "./managed-metadata-refresh.js";
import { safeJobError } from "./scheduler.js";

export const FLOW_DOWNLOAD_CLIENT_PLUGINS = {
  "torrent-native": "dev.tantalar.plugin.torrent-native",
  "usenet-native": "dev.tantalar.plugin.usenet-native",
  qbittorrent: "dev.tantalar.plugin.qbittorrent",
  sabnzbd: "dev.tantalar.plugin.sabnzbd",
} as const;

const PROTOCOL_CLIENT_GROUPS: Readonly<Record<string, readonly string[]>> = {
  "torrent-native": ["dev.tantalar.plugin.torrent-native", "dev.tantalar.plugin.qbittorrent"],
  "usenet-native": ["dev.tantalar.plugin.usenet-native", "dev.tantalar.plugin.sabnzbd"],
};

export interface CoreFlowActionDeps {
  db: Kysely<Db>;
  container: ServiceContainer;
  library: Pick<LibraryService, "rescan">;
  downloadJobs: Pick<DownloadJobStore, "list" | "updateProgress">;
}

const DOWNLOAD_CLIENT = "dev.tantalar.capability.download-client";
const VPN_BINDING = "dev.tantalar.capability.vpn-binding";

export function createCoreFlowActions(deps: CoreFlowActionDeps): FlowBuiltinActions {
  return {
    async libraryRescan({ libraryId }, ctx) {
      if (!libraryId) throw new Error("libraryId is empty");
      // The full event context keeps LibraryRescanCompleted inside the loop guard.
      const { errors, missing: _missing, ...counts } = await deps.library.rescan(libraryId, ctx.eventContext);
      return { libraryId, ...counts, errors: errors.length };
    },

    async metadataRefresh({ itemKey }) {
      // Download and import item keys are "<movieId>", "<seriesId>:SxxEyy" or "<seriesId>:SxxEyy-Ezz".
      const episode = parseEpisodeItemKey(itemKey);
      const id = episode?.seriesId ?? itemKey;
      if (!id) throw new Error("itemKey is empty");
      if (episode) {
        await refreshManagedMetadata(deps.container, "series", id);
        return { kind: "series", id };
      }
      // refreshManagedMetadata sets statusCode only after the record was
      // found, so an error with a statusCode is a real refresh failure of
      // that kind; an error without one means the lookup did not find it.
      const found = (error: unknown) => typeof (error as { statusCode?: unknown })?.statusCode === "number";
      try {
        await refreshManagedMetadata(deps.container, "movie", id);
        return { kind: "movie", id };
      } catch (movieError) {
        if (found(movieError) || !deps.container.hasProviders("dev.tantalar.capability.automation.series")) throw movieError;
        try {
          await refreshManagedMetadata(deps.container, "series", id);
          return { kind: "series", id };
        } catch (seriesError) {
          throw found(seriesError) ? seriesError : movieError;
        }
      }
    },

    async downloads({ operation, clients }, ctx) {
      const mountedProviders = deps.container.providers(DOWNLOAD_CLIENT);
      const mountedIds = new Set(mountedProviders.map((provider) => provider.pluginId));
      // When `clients === "all"`, act on every mounted download client (including external
      // qBittorrent and SABnzbd plugins). For a specific protocol target, fall through to its
      // external counterpart if the built-in client was replaced.
      const pluginIds: string[] = clients === "all"
        ? mountedProviders.map((provider) => provider.pluginId)
        : (PROTOCOL_CLIENT_GROUPS[clients] ?? [FLOW_DOWNLOAD_CLIENT_PLUGINS[clients as keyof typeof FLOW_DOWNLOAD_CLIENT_PLUGINS] ?? clients])
            .filter((id) => mountedIds.has(id));
      // Waiting downloads pause first. If not, they start in the slots that the running ones leave.
      const from = operation === "pause" ? ["queued", "downloading"] : ["paused"];
      const to = operation === "pause" ? "paused" : "downloading";
      let changed = 0;
      let failed = 0;
      const errors: string[] = [];
      const allJobs = await deps.downloadJobs.list();
      const targetJobs = allJobs.filter((entry) => from.includes(entry.state));
      if (pluginIds.length === 0) {
        const unreachedClients = [...new Set(targetJobs.map((job) => job.providerPluginId))];
        if (unreachedClients.length > 0) {
          throw new Error(`No matching download client is running to ${operation} downloads (${unreachedClients.join(", ")}).`);
        }
        return { operation, clients, changed: 0, failed: 0, note: "No matching download client is running." };
      }
      for (const pluginId of pluginIds) {
        if (!mountedIds.has(pluginId)) continue;
        if (operation === "resume" && deps.container.hasProviders(VPN_BINDING)) {
          // Same gate as the queue resume action: never resume while the VPN binding blocks network use.
          const gate = await deps.container.resolve(VPN_BINDING).invoke("pre-dispatch-check", { clientId: pluginId }) as { allowDispatch?: boolean; health?: string };
          if (!gate.allowDispatch) {
            errors.push(`${pluginId}: VPN binding blocks network activity (${String(gate.health ?? "down")})`);
            continue;
          }
        }
        const owner = deps.container.resolveProvider(DOWNLOAD_CLIENT, pluginId);
        for (const job of from.flatMap(state => allJobs.filter(entry => entry.state === state))) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          if (job.providerPluginId !== pluginId || !job.providerJobId) continue;
          try {
            await owner.invoke(operation, { downloadId: job.providerJobId });
            await deps.downloadJobs.updateProgress(job.jobId, { state: to, ...(operation === "pause" ? { spaceWait: null } : {}) });
            changed += 1;
          } catch (error) {
            failed += 1;
            if (errors.length < 10) errors.push(`${job.jobId}: ${safeJobError(error)}`);
          }
        }
      }
      // Nothing changed and something went wrong: the step fails.
      if (!changed && errors.length) throw new Error(errors.join("; "));
      return { operation, clients, changed, failed, ...(errors.length ? { errors } : {}) };
    },

    async webhookSend({ targetId, note }, ctx) {
      const target = await deps.db.selectFrom("outbound_webhooks").select(["id", "active", "eventTypes"]).where("id", "=", targetId).executeTakeFirst();
      if (!target) throw new Error(`webhook target '${targetId}' does not exist`);
      if (Number(target.active) !== 1) throw new Error(`webhook target '${targetId}' is not active`);
      // WebhookDeliveries signs this event and posts it only to the target.
      const envelope = await ctx.emit(EventTypes.FlowWebhookRequested, { targetId, flowId: ctx.flowId, runId: ctx.runId, stepId: ctx.stepId, ...(note !== undefined ? { note } : {}) });
      return { targetId, eventId: envelope.eventId };
    },

    async activityNote({ message, severity }, ctx) {
      const envelope = await ctx.emit(EventTypes.FlowActivityNote, { flowId: ctx.flowId, runId: ctx.runId, stepId: ctx.stepId, message, severity });
      return { eventId: envelope.eventId };
    },
  };
}

