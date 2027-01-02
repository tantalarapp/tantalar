/**
 * Which download client takes a new release.
 *
 * The administrator chooses it for each kind in Acquisition. A chosen client
 * that does not run is an error, and never a reason to use another client: an
 * external app uses its own network, so the choice can be a matter of privacy.
 */
import { DownloadClientError, type ReleaseKind } from "@tantalar/contracts";
import type { CapabilityProvider, ServiceContainer } from "./container.js";

const DOWNLOAD_CLIENT_CAP = "dev.tantalar.capability.download-client";
/** Core answers this with the saved choice. */
export const DOWNLOAD_ROUTE_CAP = "dev.tantalar.capability.download-route";

export const BUILT_IN_CLIENT: Readonly<Record<ReleaseKind, string>> = {
  torrent: "dev.tantalar.plugin.torrent-native",
  nzb: "dev.tantalar.plugin.usenet-native",
};
/** The apps that can take the releases in place of the built-in downloader. */
export const DOWNLOAD_APPS = {
  sabnzbd: { pluginId: "dev.tantalar.plugin.sabnzbd", name: "SABnzbd", kind: "nzb" },
  nzbget: { pluginId: "dev.tantalar.plugin.nzbget", name: "NZBGet", kind: "nzb" },
  qbittorrent: { pluginId: "dev.tantalar.plugin.qbittorrent", name: "qBittorrent", kind: "torrent" },
  transmission: { pluginId: "dev.tantalar.plugin.transmission", name: "Transmission", kind: "torrent" },
  deluge: { pluginId: "dev.tantalar.plugin.deluge", name: "Deluge", kind: "torrent" },
} as const satisfies Readonly<Record<string, { pluginId: string; name: string; kind: ReleaseKind }>>;
export type DownloadAppId = keyof typeof DOWNLOAD_APPS;
const ALL_APPS: ReadonlyArray<{ readonly pluginId: string; readonly name: string; readonly kind: ReleaseKind }> = Object.values(DOWNLOAD_APPS);

export const downloadApp = (pluginId: string) => ALL_APPS.find((app) => app.pluginId === pluginId);
/** The built-in downloader and the apps of one kind. */
export const clientsOf = (kind: ReleaseKind): string[] => [BUILT_IN_CLIENT[kind], ...ALL_APPS.filter((app) => app.kind === kind).map((app) => app.pluginId)];

const isMounted = (container: ServiceContainer, id: string): boolean => container.providers(DOWNLOAD_CLIENT_CAP).some((provider) => provider.pluginId === id);
/** Without a saved choice, the built-in downloader takes the releases, or else the first app that runs. */
export const unsavedClient = (container: ServiceContainer, kind: ReleaseKind): string | undefined => clientsOf(kind).find((id) => isMounted(container, id));

export async function savedClient(container: ServiceContainer, kind: ReleaseKind): Promise<string | null> {
  const answer = await container.providers(DOWNLOAD_ROUTE_CAP)[0]?.invoke("chosen", { kind }) as { pluginId?: string | null } | undefined;
  return answer?.pluginId ?? null;
}

/** The app that takes new downloads in place of the built-in downloader, or null. */
export async function appInUse(container: ServiceContainer, kind: ReleaseKind): Promise<{ name: string; running: boolean } | null> {
  const id = await savedClient(container, kind) ?? unsavedClient(container, kind);
  const app = id ? downloadApp(id) : undefined;
  return app ? { name: app.name, running: isMounted(container, app.pluginId) } : null;
}

/** The client that takes the next release of this kind. `selected` is a choice of the caller. */
export async function downloadClientFor(container: ServiceContainer, kind: ReleaseKind, selected?: string): Promise<CapabilityProvider> {
  const saved = selected ? null : await savedClient(container, kind);
  if (saved) {
    if (isMounted(container, saved)) return container.resolveProvider(DOWNLOAD_CLIENT_CAP, saved);
    const name = downloadApp(saved)?.name ?? `The built-in ${kind === "nzb" ? "Usenet" : "torrent"} downloader`;
    throw new DownloadClientError("unavailable", `${name} takes these downloads, but it is not running in Tantalar. Check Acquisition, ${kind === "nzb" ? "Usenet" : "Torrents"}.`);
  }
  const id = selected ?? unsavedClient(container, kind);
  return id && isMounted(container, id) ? container.resolveProvider(DOWNLOAD_CLIENT_CAP, id) : container.resolve(DOWNLOAD_CLIENT_CAP);
}

const NAMES = ALL_APPS.map((app) => app.name).join("|");
const APP_TEXT = new RegExp(`^(?:${NAMES}|The address of (?:${NAMES})|The built-in (?:Usenet|torrent) downloader takes|Tantalar cannot read the folder)\\b`);

/**
 * The reason that an app gives, or undefined for another error. The adapters write these texts
 * themselves, so they hold no link and no credential. The error code comes before the text when a plugin process sent it.
 */
export function downloadAppMessage(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : "";
  const text = message.replace(/^(?:blocked|unavailable|invalid_request): /, "");
  return APP_TEXT.test(text) ? text : undefined;
}
