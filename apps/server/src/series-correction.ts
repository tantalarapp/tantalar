/**
 * Correct the match of one grouped show in one action.
 *
 * The Series page shows one card per group from `groupSeries`. The card's
 * Correct match changed only its first file and asked for an episode number,
 * so a show of 36 imported files needed 36 corrections. This module finds the
 * same group that the card shows and keeps the episode of each file: managed
 * files keep their `SxxEyy` key and imported files use the marker in their
 * file name. Files without an episode number, such as extras, stay as they are.
 *
 * Nothing here moves, renames or downloads a file, and nothing calls the
 * metadata provider. The route uses `assignSeriesFiles` for each library batch, so
 * every file gets the same checks as a one-file correction.
 */
import { localEpisodeKey, multiEpisode } from "./catalog-identification.js";
import { groupSeries, type SeriesFile } from "./series-groups.js";

type Item = Record<string, unknown> & { fileId: string; itemKey: string; kind: string };

export interface SeriesScopeFile {
  readonly fileId: string;
  readonly itemKey: string;
  readonly libraryId: string;
  /** Folder below the library root, with "/" separators. Empty for the root. */
  readonly folder: string;
  readonly fileName: string;
  /** SxxEyy from the managed key or the file name. Absent for extras. */
  readonly episodeKey?: string;
  /** The file name of an imported file names more than one episode, so no single episode is used. */
  readonly multiEpisode?: true;
}

export type SeriesOutcomeStatus = "matched" | "unchanged" | "skipped" | "failed";

export interface SeriesOutcome {
  readonly fileId: string;
  readonly fileName: string;
  readonly episodeKey?: string;
  readonly status: SeriesOutcomeStatus;
  readonly reason?: string;
}

const pad = (value: number) => String(value).padStart(2, "0");
const EPISODE_KEY = /^S\d{2,3}E\d{2,4}$/;
const MANAGED_KEY = /^series-[^:]*:S\d{2,3}E\d{2,4}$/i;

/** The files of the group that contains `fileId`, from the items that the person can see. */
export function seriesScopeOf(items: readonly Item[], files: ReadonlyMap<string, SeriesFile>, fileId: string): SeriesScopeFile[] | null {
  const group = groupSeries(items, files).find(candidate => candidate.members.some(member => member.item.fileId === fileId));
  if (!group) return null;
  return group.members.flatMap(member => {
    const file = files.get(member.item.fileId);
    // A file without a catalog location cannot be checked, so it is not in scope.
    if (!file) return [];
    const parts = file.relativePath.split("/");
    const fileName = parts.pop() ?? "";
    // A managed file keeps its explicit key. An imported file name with several
    // episodes is skipped, because grouping reads only its first marker.
    const several = !MANAGED_KEY.test(member.item.itemKey) && multiEpisode(fileName);
    const episodeKey = !several && member.season !== undefined && member.episode !== undefined ? `S${pad(member.season)}E${pad(member.episode)}` : "";
    return [{
      fileId: member.item.fileId,
      itemKey: member.item.itemKey,
      libraryId: file.libraryId,
      folder: parts.join("/"),
      fileName,
      ...(EPISODE_KEY.test(episodeKey) ? { episodeKey } : {}),
      ...(several ? { multiEpisode: true as const } : {}),
    }];
  });
}

export interface SeriesTarget {
  readonly id: string;
  readonly name: string;
  readonly episodeKeys: ReadonlySet<string>;
  readonly destinationLibraryId?: string;
  /** The administrator chose to keep episodes that the provider does not list as local episodes. */
  readonly allowLocalEpisodes?: boolean;
}

/**
 * Decide each file before any change. A file is assigned only when its own
 * episode is in the target's episode list and in the target's library. With
 * `allowLocalEpisodes`, a valid key outside the list is assigned as a local
 * episode (`local`), also when the file already has that key.
 */
export function planSeriesCorrection(files: readonly SeriesScopeFile[], target: SeriesTarget): Array<{ file: SeriesScopeFile; outcome?: SeriesOutcome; local?: true }> {
  return files.map(file => {
    const base = { fileId: file.fileId, fileName: file.fileName, ...(file.episodeKey ? { episodeKey: file.episodeKey } : {}) };
    const skip = (reason: string, status: SeriesOutcomeStatus = "skipped") => ({ file, outcome: { ...base, status, reason } });
    if (file.multiEpisode) return skip("The file name has more than one episode number. Correct this file in Media > Matching.");
    if (!file.episodeKey) return skip("The file name has no episode number.");
    const listed = target.episodeKeys.has(file.episodeKey);
    const local = !listed && target.allowLocalEpisodes === true && localEpisodeKey(file.episodeKey);
    // A file that already has a key outside the list gets the local episode that the key needs.
    if (file.itemKey === `${target.id}:${file.episodeKey}` && !local) return skip("Already matched.", "unchanged");
    if (!listed && !local) return skip(`${target.name} has no episode ${file.episodeKey} in its saved metadata.`);
    if (target.destinationLibraryId && target.destinationLibraryId !== file.libraryId) {
      return skip(`The file is outside the library of ${target.name}.`);
    }
    return local ? { file, local: true as const } : { file };
  });
}

/**
 * A request names the files that the person reviewed. The correction runs only
 * when the group still has the same files with the same matches.
 */
export function scopeChanged(files: readonly SeriesScopeFile[], reviewed: ReadonlyArray<{ fileId: string; itemKey: string }>): boolean {
  // A repeated file id must not stand in for another file of the group.
  const named = new Map(reviewed.map(file => [file.fileId, file.itemKey]));
  if (named.size !== reviewed.length || files.length !== named.size) return true;
  return files.some(file => named.get(file.fileId) !== file.itemKey);
}
