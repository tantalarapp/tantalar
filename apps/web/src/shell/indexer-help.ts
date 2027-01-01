/** What the help beside the request status says about one indexer. It uses only what the server knows about that indexer. */
import { readDocumentationLink } from "@tantalar/contracts";
import type { IndexerRecord } from "../api";
import { formatUpcomingTime } from "../date";
import { pausedIndexers } from "./indexer-health";
import { describeGrabs, describeNextGrab, describeManual, describePeriod, pauseCause, usedLimits } from "./indexer-limits";

export const LIMITS_GUIDE_HREF = "https://docs.tantalar.app/use/acquisition/#limit-requests-to-an-indexer";

export type HelpAction = "account" | "activity" | "edit";
export interface HelpLink { readonly href: string; readonly label: string; readonly host: string }
export interface IndexerHelpText {
  readonly cause: string;
  readonly advice: string;
  readonly action: { readonly kind: HelpAction; readonly label: string };
  readonly facts: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly links: readonly HelpLink[];
}

/** Jackett gives each of its feeds this path. A name or a host alone does not identify a program or a provider. */
function isJackettFeed(baseUrl: string): boolean {
  try { return /\/api\/v2\.0\/indexers\/[^/]+\/results\/torznab\/?$/i.test(new URL(baseUrl).pathname); } catch { return false; }
}

/** The saved guide first, then a guide for a program that the address identifies, and always the guide of Tantalar. */
export function helpLinks(indexer: Pick<IndexerRecord, "baseUrl" | "documentationUrl">): HelpLink[] {
  const saved = indexer.documentationUrl ? readDocumentationLink(indexer.documentationUrl) : null;
  const links = [
    ...(saved && "href" in saved ? [{ href: saved.href, label: "Guide for this indexer", host: saved.host }] : []),
    ...(isJackettFeed(indexer.baseUrl) ? [{ href: "https://github.com/Jackett/Jackett#readme", label: "Jackett guide", host: "github.com" }] : []),
    { href: LIMITS_GUIDE_HREF, label: "Indexer limits in Tantalar", host: "docs.tantalar.app" },
  ];
  // A saved guide can be one of the other two.
  return links.filter(({ href }, index) => links.findIndex((link) => link.href === href) === index);
}

/** The server sends one end, and for a refusal it is not the end of the saved limit. */
const ownLimitReached = (indexer: IndexerRecord) => usedLimits(indexer).some(({ left }) => left <= 0);

function situation(indexer: IndexerRecord): Pick<IndexerHelpText, "cause" | "advice" | "action"> {
  const [pause] = pausedIndexers([indexer]);
  const own = "This is the limit saved here for your account at the indexer.";
  const edit = { kind: "edit", label: "Edit settings" } as const;
  const change = { kind: "account", label: "Change limits" } as const;
  if (!indexer.enabled) return { cause: "This indexer is off, so Tantalar does not search it.", advice: "Turn on Enabled to use it again.", action: edit };
  if (pause?.reason === "provider") return {
    cause: `${pauseCause(indexer, pause.reason)}${ownLimitReached(indexer) ? " A limit saved here is reached too, so searches can wait longer." : ""}`,
    advice: "If this repeats, enter the limit of your account at the indexer under Account limits. That does not end this pause.",
    action: { kind: "activity", label: "View activity" },
  };
  if (pause?.reason === "window") return {
    cause: `${pauseCause(indexer, pause.reason)} ${own} Automatic searches and searches by hand share it.`,
    advice: "Wait, or change the limit if your account allows more.",
    action: change,
  };
  if (pause?.reason === "hour" || pause?.reason === "day") return {
    cause: `${pauseCause(indexer, pause.reason)} This limit was entered here earlier, and it is not from the indexer.`,
    advice: "Wait, or set the limit to 0 to remove it.",
    action: change,
  };
  if (pause?.reason === "grabs") return {
    cause: `${pauseCause(indexer, pause.reason)} ${own} Automatic searches wait too, because Tantalar could not download what they find.`,
    advice: "Wait, or raise the limit if your account allows more. Other indexers continue.",
    action: change,
  };
  if (pause) return {
    cause: `${pauseCause(indexer, pause.reason)} Automatic searches wait too.`,
    advice: "If this repeats, enter the grab limit of your account under Account limits. Other apps that use the same account count there too.",
    action: change,
  };
  if (indexer.contact?.state === "auth_failed") return { cause: "The indexer refused the API key at the last request.", advice: "Check the API key in the settings, then test the connection.", action: edit };
  if (indexer.contact?.state === "unreachable" || indexer.contact?.state === "failed") return {
    cause: indexer.contact.state === "failed" ? "The last request to this indexer failed." : "The indexer did not answer the last request.",
    advice: "Check the address in the settings, then test the connection.", action: edit,
  };
  if (indexer.searchModes?.automatic === false) return { cause: "Automatic searches are off for this indexer.", advice: "Turn on Automatic search in its settings to use it for them.", action: edit };
  return { cause: "Automatic searches use this indexer now.",
    advice: usedLimits(indexer).length ? "They pause at a limit saved here and continue when requests are free again."
      : "Tantalar sets no limit of its own. If your account at the indexer has one, enter it under Account limits.", action: change };
}

export function describeHelp(indexer: IndexerRecord): IndexerHelpText {
  const [pause] = pausedIndexers([indexer]);
  const manual = describeManual(indexer);
  const manualTime = indexer.manualFrom && indexer.enabled && indexer.searchModes?.interactive !== false && !manual.possible ? formatUpcomingTime(indexer.manualFrom) : null;
  const automatic = indexer.enabled && indexer.searchModes?.automatic !== false;
  const end = formatUpcomingTime(pause?.recoverAt);
  const grabs = describeGrabs(indexer);
  const nextGrab = describeNextGrab(indexer);
  return {
    ...situation(indexer),
    facts: [
      ...usedLimits(indexer).map(({ reason, limit, periodMs, left }) => ({ label: `${reason === "window" ? "Searches" : "Automatic"}, past ${describePeriod(periodMs)}`,
        value: left <= 0 ? `Limit of ${limit.toLocaleString()} reached` : `${Math.max(0, limit - left).toLocaleString()} of ${limit.toLocaleString()} used` })),
      ...(grabs ? [grabs] : []),
      ...(nextGrab ? [nextGrab] : []),
      { label: "Automatic searches", value: !automatic ? "Off" : !pause ? "Possible now" : end ? `${pause.reason === "provider" && ownLimitReached(indexer) ? "Not before" : "From"} ${end}` : "Paused, end not known" },
      { label: "Searches by hand", value: manual.possible ? "Possible now" : manualTime ? `From ${manualTime}` : "Off" },
    ],
    links: helpLinks(indexer),
  };
}
