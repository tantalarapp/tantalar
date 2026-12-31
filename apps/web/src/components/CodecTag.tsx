import { Fragment, type ReactNode } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { detectVideoCodec } from "@tantalar/contracts";
import { codecLabel, codecName } from "../state-label";
import "./quality-tag.css";

/** Filter choices give both common names of a codec. A tag gives the short one. */
const FULL_NAMES: Record<string, string> = { hevc: "HEVC (H.265)", h264: "H.264 (AVC)" };
export const fullName = (codec: string) => FULL_NAMES[codecName(codec) ?? ""] ?? codecLabel(codec) ?? codec;

/**
 * The video codec of a release or a download: from the server, or else from the release name.
 * Never use this for a library file. The server probes files and already reads their names, so a file
 * without a codec has none that Tantalar can name, whatever its file name says.
 */
export const releaseCodec = (release: { readonly title: string; readonly videoCodec?: string }): string | undefined =>
  release.videoCodec ?? detectVideoCodec(release.title);

/** The different codecs of a list, without the unknown ones. Two spellings of one codec count as one, and the first one stays: a filter sends it. */
export const distinctCodecs = (codecs: ReadonlyArray<string | undefined>): string[] =>
  codecs.filter((codec, index): codec is string => Boolean(codecName(codec)) && codecs.findIndex(other => codecName(other) === codecName(codec)) === index)
    .sort((a, b) => codecName(a)!.localeCompare(codecName(b)!));

/** The codecs of a title that can have several files. */
export const titleCodecs = (item: { readonly videoCodec?: string; readonly videoCodecs?: readonly string[] }): string[] =>
  distinctCodecs(item.videoCodecs ?? [item.videoCodec]);

/**
 * The one tag for a video codec: every screen gives a codec the same name and the same colour.
 * Nothing for an unknown codec: a missing tag says enough.
 */
export function CodecTag({ value }: { readonly value?: string }) {
  const text = codecLabel(value);
  return text ? <span className="tantalar-metadata-tag" data-kind="codec" data-codec={codecName(value)} title={`Video codec: ${fullName(value!)}`}>{text}</span> : null;
}

/** Facts in one line with a dot between them. A fact can be a tag. */
export const factLine = (facts: readonly ReactNode[]): ReactNode =>
  facts.filter(Boolean).map((fact, index) => <Fragment key={index}>{index ? " · " : null}{fact}</Fragment>);

/**
 * The format of a playback version, for example "MKV · HEVC · HDR". The server writes the container first and then the
 * codec in capitals, so only that second part becomes a tag. A later part can be the name of a folder or a file.
 */
export const versionDetail = (detail: string): ReactNode =>
  factLine(detail.split(" · ").map((part, index) => index === 1 && part === codecName(part)?.toUpperCase() ? <CodecTag value={part} /> : part));

/** The video part of a playback check, for example "hevc to H.264 (libx264)". Each codec word becomes a tag. */
export const videoPlan = (video: string): ReactNode =>
  video.split(" ").map((word, index) => <Fragment key={index}>{index ? " " : null}{codecName(word) ? <CodecTag value={word} /> : word}</Fragment>);

/** A Codec filter for the values that a list has. Each choice sends the original value. A list without a known codec has no such filter. */
export function codecFilter(codecs: readonly string[] | undefined) {
  const known = [...new Set(codecs)].filter(codec => codecLabel(codec)).sort();
  return known.length ? [{ id: "videoCodec", label: "Codec", options: known.map(value => ({ value, label: fullName(value) })) }] : [];
}

export function codecColumn<T>(codecs: (item: T) => string | readonly string[] | undefined): ColumnDef<T, unknown> {
  return { id: "videoCodec", header: "Codec", accessorFn: codecs, size: 90, meta: { labelFilter: true, compact: true } };
}
