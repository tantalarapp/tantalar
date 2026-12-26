import "./quality-tag.css";

/** One scale for file, release and target qualities. The tag text always names the value, so color is never the only cue. */
export type QualityTier = "uhd" | "fhd" | "hd" | "sd" | "any" | "unknown";

export function qualityTier(value: unknown): QualityTier {
  const key = String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (!key || key === "unknown" || key === "—") return "unknown";
  if (key === "any" || key === "anyquality") return "any";
  if (/^(2160[pi]?|4320[pi]?|uhd|ultrahd|4k|8k)$/.test(key)) return "uhd";
  // The "hd" profile prefers 1080p, so it shares the 1080p tier.
  if (/^(1080[pi]?|1440[pi]?|fullhd|fhd|hd)$/.test(key)) return "fhd";
  if (/^720[pi]?$/.test(key)) return "hd";
  if (/^(480[pi]?|576[pi]?|sd|dvd)$/.test(key)) return "sd";
  return "unknown";
}

/** Display text: resolutions for files and releases, profile names for targets. */
export function qualityText(value: unknown): string {
  const text = String(value ?? "").trim();
  const key = text.toLowerCase().replace(/[\s_-]+/g, "");
  if (/^(480|576|720|1080|1440|2160|4320)p?$/.test(key)) return `${parseInt(key, 10)}p`;
  const named: Record<string, string> = { uhd: "UHD", ultrahd: "UHD", "4k": "UHD", hd: "HD", fullhd: "Full HD", fhd: "Full HD", sd: "SD", any: "Any quality", anyquality: "Any quality" };
  return named[key] ?? (text && key !== "unknown" ? text : "Unknown");
}

export function QualityTag({ value, role = "file", labelled = false }: {
  readonly value: unknown;
  /** `target` labels the wanted profile, which says nothing about the file on disk. */
  readonly role?: "file" | "release" | "target";
  /** The text next to the tag already says "Target". */
  readonly labelled?: boolean;
}) {
  const tier = qualityTier(value);
  const text = qualityText(value);
  return (
    // A custom target profile name is not an unknown file quality, so it stays neutral.
    <span className="tantalar-metadata-tag tantalar-quality-tag" data-kind="quality" data-tier={role === "target" && tier === "unknown" ? undefined : tier} data-role={role}
      title={role === "target" ? `Target quality profile: ${text}` : text === "Unknown" ? "Tantalar could not identify this quality" : undefined}>
      {role === "target" && !labelled ? `Target ${text}` : text}
    </span>
  );
}

/**
 * Media source from a release name: the kind of copy, not the download protocol.
 * Returns null when the name gives no reliable source, so callers can say "Unknown".
 */
export function releaseSource(title: string): string | null {
  const name = ` ${title.toLowerCase().replace(/[._\-[\]()]+/g, " ")} `;
  const rules: Array<[RegExp, string]> = [
    [/ (remux|bdremux) /, "Remux"],
    [/ (blu ?ray|bdrip|brrip|bd25|bd50) /, "Blu-ray"],
    [/ web ?dl /, "WEB-DL"],
    [/ web ?rip /, "WEBRip"],
    [/ (hdtv|pdtv|dsr|tvrip) /, "HDTV"],
    [/ (dvd ?rip|dvd5|dvd9|dvdr|dvd) /, "DVD"],
    [/ (hdcam|cam|camrip|telesync|hdts|telecine) /, "CAM"],
    // A bare "WEB" tag is a WEB-DL in scene naming.
    [/ web /, "WEB-DL"],
  ];
  return rules.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}
