/** Presentation only: provider state values remain unchanged for actions and filters. */
export function stateLabel(value: unknown): string {
  if (value == null || value === "") return "—";
  const words = String(value).trim().replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "—";
}

export function labelKind(field: string): "type" | "quality" | "state" | "codec" | "remux" | null {
  const key = field.replace(/[^a-z]/gi, "").toLowerCase();
  if (["kind", "type", "mediatype"].includes(key)) return "type";
  if (["quality", "qualityprofile"].includes(key)) return "quality";
  if (["state", "status", "acquisitionstate"].includes(key)) return "state";
  if (key === "videocodec") return "codec";
  if (key === "blurayremux") return "remux";
  return null;
}

/** The one name of this label. A filter sends the value "true". */
export const REMUX_LABEL = "Blu-ray Remux";

export type CodecName = "hevc" | "h264" | "av1" | "vp9" | "vp8";

const CODEC_LABELS: Readonly<Record<CodecName, string>> = { hevc: "HEVC", h264: "H.264", av1: "AV1", vp9: "VP9", vp8: "VP8" };

/** Each spelling without its separators. x265 and x264 are encoders of HEVC and H.264. */
const CODEC_ALIASES: Readonly<Record<string, CodecName>> = {
  hevc: "hevc", h265: "hevc", x265: "hevc", hvc1: "hevc", hev1: "hevc",
  h264: "h264", x264: "h264", avc: "h264", avc1: "h264",
  av1: "av1", av01: "av1", vp9: "vp9", vp09: "vp9", vp8: "vp8", vp08: "vp8",
};

/** The one name of a video codec for every spelling of it, or undefined for another value, such as "unknown". */
export function codecName(value: unknown): CodecName | undefined {
  const key = String(value ?? "").toLowerCase().replace(/[\s._-]+/g, "");
  return Object.hasOwn(CODEC_ALIASES, key) ? CODEC_ALIASES[key] : undefined;
}

/** Short name of a video codec, or null for a value without one, such as "unknown". */
export function codecLabel(value: unknown): string | null {
  const name = codecName(value);
  return name ? CODEC_LABELS[name] : null;
}

/** Display aliases only. Queries and actions continue to use the original value. */
export function metadataLabel(field: string, value: unknown): string {
  if (value == null || value === "") return "—";
  const text = String(value).trim();
  const key = text.toLowerCase().replace(/[\s_-]+/g, "");
  switch (labelKind(field)) {
    case "type": return ({ movie: "Movie", movies: "Movie", film: "Movie", films: "Movie", tv: "Series", tvshow: "Series", tvshows: "Series", television: "Series", show: "Series", series: "Series", episode: "Episode", mixed: "Mixed", nzb: "Usenet", usenet: "Usenet", torrent: "Torrent" } as Record<string, string>)[key] ?? stateLabel(text);
    case "quality": return ({ sd: "SD", hd: "HD", fullhd: "Full HD", fhd: "Full HD", uhd: "UHD", ultrahd: "UHD", "4k": "UHD", any: "Any quality", unknown: "Unknown" } as Record<string, string>)[key] ?? (/^(480|576|720|1080|1440|2160|4320)p?$/i.test(text) ? `${parseInt(text, 10)}p` : text);
    case "state": return stateLabel(text);
    case "codec": return codecLabel(text) ?? text;
    case "remux": return text === "true" ? REMUX_LABEL : text;
    default: return text;
  }
}
