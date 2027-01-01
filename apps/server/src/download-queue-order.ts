/**
 * Queue order for Downloads, read from the engines that own it.
 *
 * Each built-in engine keeps its own saved order and starts downloads by it.
 * The server saves no second copy, so the list always shows the real start
 * order. External clients set their own order, and Tantalar does not change it.
 */
import { parseQueueMove, type DownloadJobRecord, type QueueMoveResult, type QueueOrder } from "@tantalar/contracts";
import type { ServiceContainer } from "./container.js";

const ENGINES: Readonly<Record<string, string>> = {
  "dev.tantalar.plugin.usenet-native": "dev.tantalar.capability.usenet.engine",
  "dev.tantalar.plugin.torrent-native": "dev.tantalar.capability.torrent.engine",
};
const CLIENT_NAMES: Readonly<Record<string, string>> = {
  "dev.tantalar.plugin.sabnzbd": "SABnzbd",
  "dev.tantalar.plugin.qbittorrent": "qBittorrent",
};
const clientName = (pluginId: string) => CLIENT_NAMES[pluginId] ?? "the download client";
/** A slow engine must not hold back the list. The next request asks again. */
const ORDER_TIMEOUT_MS = 1_500;

export type QueuePlace =
  | { readonly position: number; readonly total: number }
  /** An external client sets the order. */
  | { readonly managedBy: string }
  /** The engine did not answer. */
  | { readonly unavailable: true };

const isOpen = (job: DownloadJobRecord) => !job.removed && (job.state === "queued" || job.state === "downloading");
const isOrder = (value: unknown): value is QueueOrder => {
  const order = value as Partial<QueueOrder> | null;
  return Array.isArray(order?.started) && Array.isArray(order.waiting);
};

async function readOrder(container: ServiceContainer, pluginId: string): Promise<QueueOrder | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      container.resolveProvider(ENGINES[pluginId]!, pluginId).invoke("queue-order", {}),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ORDER_TIMEOUT_MS); }),
    ]);
    return isOrder(answer) ? answer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The place of each open download, and a rank for the "Queue order" sort:
 * started downloads, then the waiting ones of each engine in start order, then
 * all others. A download without a place has no `queue`.
 */
export async function queuePlaces(
  container: ServiceContainer,
  jobs: readonly DownloadJobRecord[],
): Promise<Map<string, { queue?: QueuePlace; rank: number }>> {
  const open = jobs.filter(isOpen);
  const engines = Object.keys(ENGINES).filter(id => open.some(job => job.providerPluginId === id));
  const orders = new Map(await Promise.all(engines.map(async id => [id, await readOrder(container, id)] as const)));
  const places = new Map<string, { queue?: QueuePlace; rank: number }>();
  const GROUP = 1e9;
  for (const job of jobs) {
    if (!isOpen(job)) {
      // Paused and failed downloads still need a person. Finished ones come last.
      places.set(job.jobId, { rank: GROUP * (job.removed ? 6 : job.state === "paused" ? 3 : job.state === "failed" ? 4 : 5) });
      continue;
    }
    if (!ENGINES[job.providerPluginId]) {
      places.set(job.jobId, job.state === "queued"
        ? { queue: { managedBy: clientName(job.providerPluginId) }, rank: GROUP * 2 }
        : { rank: 0 });
      continue;
    }
    const engine = engines.indexOf(job.providerPluginId) * 1e6;
    const order = orders.get(job.providerPluginId);
    if (!order) {
      places.set(job.jobId, job.state === "queued" ? { queue: { unavailable: true }, rank: GROUP * 2 } : { rank: 0 });
      continue;
    }
    const waiting = order.waiting.indexOf(job.providerJobId ?? "");
    places.set(job.jobId, waiting >= 0
      ? { queue: { position: waiting + 1, total: order.waiting.length }, rank: GROUP + engine + waiting }
      : { rank: engine + Math.max(0, order.started.indexOf(job.providerJobId ?? "")) });
  }
  return places;
}

const REFUSED: Record<Extract<QueueMoveResult, { moved: false }>["reason"], string> = {
  not_waiting: "This download is not waiting now, so it cannot move. Nothing was changed.",
  target_not_waiting: "The download at that place is not waiting now. Nothing was moved.",
  order_changed: "The queue order changed before this move. Nothing was moved. Check the order, then try again.",
};

/** Move one waiting download in the queue of its own engine. The job IDs of the request become provider IDs. */
export async function moveQueuedDownload(
  container: ServiceContainer,
  jobs: readonly DownloadJobRecord[],
  record: DownloadJobRecord,
  body: { step?: unknown; before?: unknown; after?: unknown; seen?: unknown },
): Promise<{ status: 200 | 400 | 409 | 503; reply: { error: string } | { moved: true; position: number; total: number } }> {
  const refuse = (status: 400 | 409 | 503, error: string) => ({ status, reply: { error } });
  const wanted = parseQueueMove({ ...body, downloadId: record.jobId });
  if (!wanted) return refuse(400, "A move needs one place: first, earlier, later, last, or before or after another download.");
  const capability = ENGINES[record.providerPluginId];
  if (!capability) return refuse(409, `The order of this download is set in ${clientName(record.providerPluginId)}. Change it there.`);
  if (!isOpen(record)) return refuse(409, REFUSED.not_waiting);
  const byId = new Map(jobs.map(job => [job.jobId, job]));
  const targetId = wanted.before ?? wanted.after;
  const target = targetId === undefined ? undefined : byId.get(targetId);
  if (targetId !== undefined && !target?.providerJobId) return refuse(409, REFUSED.target_not_waiting);
  if (target && target.providerPluginId !== record.providerPluginId) {
    return refuse(409, "Each download engine has its own queue. Move this download inside its own queue.");
  }
  const downloadId = record.providerJobId ?? "";
  const seen = wanted.seen?.flatMap((id) => {
    const job = byId.get(id);
    return job?.providerPluginId === record.providerPluginId && job.providerJobId ? [job.providerJobId] : [];
  });
  let result: QueueMoveResult;
  try {
    result = await container.resolveProvider(capability, record.providerPluginId).invoke("queue-move", {
      downloadId,
      ...(wanted.step ? { step: wanted.step } : {}),
      ...(target ? { [wanted.before !== undefined ? "before" : "after"]: target.providerJobId } : {}),
      ...(seen ? { seen } : {}),
    }) as QueueMoveResult;
  } catch {
    return refuse(503, "The download engine did not confirm the move. The list shows the order that it uses now.");
  }
  if (!result?.moved) return refuse(409, REFUSED[result?.reason] ?? REFUSED.not_waiting);
  return { status: 200, reply: { moved: true, position: result.waiting.indexOf(downloadId) + 1, total: result.waiting.length } };
}
