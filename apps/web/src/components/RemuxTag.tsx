import type { ColumnDef } from "@tanstack/react-table";
import { REMUX_LABEL } from "../state-label";
import { releaseSource } from "./QualityTag";
import "./quality-tag.css";

/**
 * A release or file whose name says that it is a Blu-ray remux. The server reads the label and sends `true`.
 * It is a label, not a check of the video, so the interface never says more than the label does.
 */
export interface RemuxLabelled { readonly bluRayRemux?: boolean }

const FILTER_ID = "bluRayRemux";
const FILTER_LABEL = "Release type";

/** Nothing without the label. `quiet` is the outline of the HDR tag, for Media. */
export function RemuxTag({ value, quiet = false }: { readonly value?: boolean; readonly quiet?: boolean }) {
  return value === true
    ? <span className={quiet ? "tantalar-hdr-tag" : "tantalar-metadata-tag"} data-kind="remux" title="The release or file name says Blu-ray Remux">{REMUX_LABEL}</span>
    : null;
}

/** The kind of copy. "Blu-ray Remux" comes from the server only; a plain "Remux" can come from another source. */
export const mediaSource = (release: RemuxLabelled & { readonly title: string }): string | null =>
  release.bluRayRemux === true ? REMUX_LABEL : releaseSource(release.title);

/** The filter, when the server says that the list has a Blu-ray remux. */
export const remuxFilter = (values: readonly string[] | undefined) =>
  values?.includes("true") ? [{ id: FILTER_ID, label: FILTER_LABEL, options: [{ value: "true", label: REMUX_LABEL }] }] : [];

/** The column, only for a list that has a Blu-ray remux. The server does not sort by it. */
export const remuxColumn = <T extends RemuxLabelled>(shown: boolean | undefined): ColumnDef<T, unknown>[] =>
  shown ? [{ id: FILTER_ID, header: FILTER_LABEL, accessorFn: item => item.bluRayRemux === true ? "true" : undefined, enableSorting: false, size: 130, meta: { labelFilter: true, compact: true } }] : [];
