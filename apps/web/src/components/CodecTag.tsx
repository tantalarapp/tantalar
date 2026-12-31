import type { ColumnDef } from "@tanstack/react-table";
import { detectVideoCodec } from "@tantalar/contracts";
import { codecLabel } from "../state-label";
import "./quality-tag.css";

/** Filter choices give both common names of a codec. A tag gives the short one. */
const FULL_NAMES: Record<string, string> = { hevc: "HEVC (H.265)", h264: "H.264 (AVC)" };
const fullName = (codec: string) => FULL_NAMES[codec] ?? codecLabel(codec) ?? codec;

/**
 * The video codec of a release or a download: from the server, or else from the release name.
 * Never use this for a library file. The server probes files and already reads their names, so a file
 * without a codec has none that Tantalar can name, whatever its file name says.
 */
export const releaseCodec = (release: { readonly title: string; readonly videoCodec?: string }): string | undefined =>
  release.videoCodec ?? detectVideoCodec(release.title);

/** The different codecs of a list, without the unknown ones. */
export const distinctCodecs = (codecs: ReadonlyArray<string | undefined>): string[] =>
  [...new Set(codecs)].filter((codec): codec is string => Boolean(codecLabel(codec))).sort();

/** The codecs of a title that can have several files. */
export const titleCodecs = (item: { readonly videoCodec?: string; readonly videoCodecs?: readonly string[] }): string[] =>
  distinctCodecs(item.videoCodecs ?? [item.videoCodec]);

/** Nothing for an unknown codec: a missing tag says enough. `quiet` is the outline of the HDR tag, for Media. */
export function CodecTag({ value, quiet = false }: { readonly value?: string; readonly quiet?: boolean }) {
  const text = codecLabel(value);
  return text ? <span className={quiet ? "tantalar-hdr-tag" : "tantalar-metadata-tag"} data-kind="codec" title={`Video codec: ${fullName(value!)}`}>{text}</span> : null;
}

/** A Codec filter for the values that a list has. A list without a known codec has no such filter. */
export function codecFilter(codecs: readonly string[] | undefined) {
  const known = distinctCodecs(codecs ?? []);
  return known.length ? [{ id: "videoCodec", label: "Codec", options: known.map(value => ({ value, label: fullName(value) })) }] : [];
}

export function codecColumn<T>(codecs: (item: T) => string | readonly string[] | undefined): ColumnDef<T, unknown> {
  return { id: "videoCodec", header: "Codec", accessorFn: codecs, size: 90, meta: { labelFilter: true, compact: true } };
}
