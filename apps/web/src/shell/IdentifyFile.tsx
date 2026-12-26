/**
 * Match one catalog file to a provider title. Control's local file list and
 * the Media Edit menu share this form. The server checks the administrator
 * role on every request it sends.
 *
 * A title that Tantalar does not manage yet is added unmonitored first, so a
 * correction never starts downloads. Give the form a `key` per file: it keeps
 * its search state until it remounts.
 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Group, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import { refreshMatches } from "./catalog-rematch";
import { api, type ManagedMediaDetail, type ManagedMediaItem, type MediaSearchCandidate, type MovieCopyConflict } from "../api";
import { MediaArtwork } from "../components/MovieMetadata";
import { CopyConflict, useRevealed } from "./DuplicateCompare";
import { LocalTitleOption } from "./LocalTitleOption";
import "./media-management.css";

export interface IdentifyTarget {
  readonly fileId: string;
  /** The first search text. */
  readonly query: string;
  readonly kind: "movie" | "series";
  /** S01E01 for an episode file, or empty. */
  readonly episode: string;
}

/** Adds a title unmonitored, so a correction never starts downloads. */
export const addUnmonitored = (candidate: MediaSearchCandidate) =>
  api.addManagedMedia(candidate, { monitored: false, monitorMode: "none", qualityProfile: "any", minimumAvailability: "released", languages: "" });

/** Release words that end the title part of a file name, such as "1080p" or "BluRay". */
const RELEASE_WORD = /\b(?:2160p|1080p|720p|576p|480p|4k|uhd|hdr10?|bluray|blu-ray|bdrip|brrip|remux|web-?dl|webrip|hdtv|dvdrip|x26[45]|h\.?26[45]|hevc|avc|aac|ac3|dts|atmos|proper|repack)\b/i;
const EPISODE = /\bS(\d{1,3})\s?E(\d{1,4})\b|\b(\d{1,2})x(\d{2,3})\b/i;
const YEAR = /\b(?:19|20)\d{2}\b/g;
/** Season folders and other folders that do not carry a show name. */
const GENERIC_FOLDER = /^(?:season|series|staffel|saison|s)\s*\d+$|^specials?$|^extras?$/i;
/** Library folders that hold shows, such as "TV_Shows". A file below one is an episode, also without a number. */
const TV_ROOT = /^(?:tv|tv ?shows?|tv ?series|television|shows)$/i;
/** Words that name a special, not its show: "Benidorm Christmas Special". */
const SPECIAL_WORDS = /\b(?:(?:christmas|xmas|easter|halloween|holiday|new years?|anniversary)\s+)?specials?\b/gi;
/** A complete episode number, for example S01E01. */
export const EPISODE_KEY = /^S\d{2,3}E\d{2,4}$/;

/**
 * The release year of a name: the last year after the first word and before
 * any episode marker or release word, so "1917 (2019)" and
 * "Blade Runner 2049 (2017)" keep the year in their title.
 */
function releaseYear(clean: string): { index: number; year: string } | null {
  const end = Math.min(...[EPISODE, RELEASE_WORD].map(pattern => pattern.exec(clean)?.index ?? clean.length));
  const years = [...clean.matchAll(YEAR)].filter(match => match.index > 0 && match.index < end);
  const last = years.at(-1);
  return last ? { index: last.index, year: last[0] } : null;
}

const cleanName = (name: string) => name.replace(/\{[^}]*\}|\[[^\]]*\]/g, " ").replace(/[._]+/g, " ");

/** The title part of a file or folder name: no tags, release words, year or episode marker. */
function titlePart(name: string): string {
  const clean = cleanName(name);
  // An episode marker or release word at the start leaves no title; a year there is the title ("1917").
  const cut = [EPISODE.exec(clean)?.index ?? -1, releaseYear(clean)?.index ?? -1, RELEASE_WORD.exec(clean)?.index ?? -1].filter(index => index >= 0);
  return clean.slice(0, cut.length ? Math.min(...cut) : undefined).replace(/[\s([\]{}-]+$/, "").replace(/\s+/g, " ").trim();
}

export interface CatalogPathParts {
  /** The show or movie name, from the file name or else its folder. */
  readonly title: string;
  /** SxxEyy, or empty. */
  readonly episode: string;
  /** A release year from the file or folder name, or empty. */
  readonly year: string;
  readonly fileName: string;
  /** The folders above the file, as written in the path. */
  readonly folder: string;
}

/** A readable name for a catalog path, so a person never has to read an `existing:` hash. */
export function describeCatalogPath(path: string): CatalogPathParts {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const fileName = parts.at(-1) ?? "";
  const folders = parts.slice(0, -1);
  const stem = fileName.replace(/\.[a-z0-9]{2,4}$/i, "");
  const marker = EPISODE.exec(cleanName(stem));
  // A file named only "S01E02.mkv" or "1080p.mkv" takes its name from the show folder.
  const showFolder = [...folders].reverse().find(folder => !GENERIC_FOLDER.test(folder.trim())) ?? "";
  const own = titlePart(stem);
  const title = own.length >= 2 ? own : titlePart(showFolder);
  const year = releaseYear(cleanName(stem))?.year ?? releaseYear(cleanName(showFolder))?.year ?? "";
  const season = marker?.[1] ?? marker?.[3];
  const number = marker?.[2] ?? marker?.[4];
  return {
    title: title || stem,
    episode: season && number ? `S${season.padStart(2, "0")}E${number.padStart(2, "0")}` : "",
    year,
    fileName,
    folder: folders.length ? `/${folders.join("/")}` : "",
  };
}

/**
 * The show of a file without an episode number. The folder below a TV
 * folder names it. Else the first of the file and folder names that is more
 * than special words: "Outnumbered/Christmas Special (2009)/Christmas Special (2009).mkv".
 */
function showName(stem: string, folders: readonly string[], root: number): string {
  const below = root >= 0 ? titlePart(folders.slice(root + 1).find(folder =>
    !GENERIC_FOLDER.test(folder) && !TV_ROOT.test(folder.replace(/[._-]+/g, " ").trim())) ?? "") : "";
  if (below.length >= 2) return below;
  for (const name of [stem, ...[...folders].reverse().filter(folder => !GENERIC_FOLDER.test(folder))]) {
    const show = titlePart(name).replace(SPECIAL_WORDS, " ").replace(/\s+/g, " ").replace(/[\s-]+$/, "").trim();
    if (show.length >= 2) return show;
  }
  return titlePart(stem) || stem;
}

/** Guesses the search text, type and episode from a file path. */
export function identifyTargetFromPath(file: { fileId: string; path: string; itemKey: string }): IdentifyTarget {
  const parts = describeCatalogPath(file.path);
  const folders = file.path.split(/[\\/]/).slice(0, -1).map(folder => folder.trim()).filter(Boolean);
  const seasonFolder = folders.some(folder => /^(?:season|series|staffel|saison)\s*\d+$|^s\d+$/i.test(folder));
  const root = folders.findIndex(folder => TV_ROOT.test(folder.replace(/[._-]+/g, " ").trim()));
  const specials = folders.some(folder => /^specials?$/i.test(folder));
  const series = !!parts.episode || seasonFolder || specials || root >= 0 || file.itemKey.startsWith("series-");
  return {
    fileId: file.fileId,
    kind: series ? "series" : "movie",
    episode: parts.episode,
    // A special without a number searches for its show, not for "Christmas Special".
    query: series && !parts.episode ? showName(parts.fileName.replace(/\.[a-z0-9]{2,4}$/i, ""), folders, root) : parts.title,
  };
}

/** The episode numbers that a managed series lists or that one of its files already plays as. */
export function takenEpisodes(detail: { readonly item: { readonly episodes: ReadonlyArray<{ readonly episodeKey: string }> }; readonly files: ReadonlyArray<{ readonly itemKey: string }> }): string[] {
  return [...detail.item.episodes.map(episode => episode.episodeKey), ...detail.files.map(file => file.itemKey.split(":")[1] ?? "")];
}

/** The special after the last listed or matched special, so a new local special never takes a number in use. */
export function nextFreeSpecial(taken: Iterable<string>): string {
  let last = 0;
  for (const key of taken) {
    const special = /^S0+E(\d+)(?:-?E(\d+))?$/i.exec(key);
    if (special) last = Math.max(last, Number(special[1]), Number(special[2] ?? 0));
  }
  return `S00E${String(last + 1).padStart(2, "0")}`;
}

/** Listed specials without a file, then the next free number. The person chooses: nothing is selected for them. */
export function specialChoices(detail: Pick<ManagedMediaDetail, "files"> & { readonly item: { readonly episodes: ManagedMediaDetail["item"]["episodes"] } }, includeMatched = false): Array<{ value: string; label: string }> {
  const ranges = detail.files.flatMap(file => {
    const key = /^S0+E(\d+)(?:-?E(\d+))?$/i.exec(file.itemKey.split(":")[1] ?? "");
    return key ? [{ first: Number(key[1]), last: Number(key[2] ?? key[1]) }] : [];
  });
  const open = detail.item.episodes.filter(episode => {
    const special = /^S0+E(\d+)$/i.exec(episode.episodeKey);
    return special && (includeMatched || !ranges.some(({ first, last }) => first <= Number(special[1]) && Number(special[1]) <= last));
  });
  const next = nextFreeSpecial(takenEpisodes(detail));
  return [...open.map(episode => ({ value: episode.episodeKey, label: `${episode.episodeKey} · ${episode.title || "Special"}` })),
    { value: next, label: `${next} · New local special` }];
}

/** Letters and digits of any script, without case or accents: "Pokémon" is "pokemon". */
const normalized = (text: string) => ` ${text.toLocaleLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** One title to choose. `managed` is the title in Tantalar, or undefined for a provider result that Tantalar does not manage yet. */
export interface Choice {
  readonly key: string;
  readonly candidate: MediaSearchCandidate;
  readonly managed: ManagedMediaItem | undefined;
}

/**
 * Managed titles for the search text. The provider search can miss a saved
 * title, for example a local title without provider ids, so a title with the
 * exact name always shows. `exactOnly` is false when the search failed or found
 * nothing: then a name that holds the search text, or the reverse, also shows.
 * A saved title can have no provider id, so its key is its own id.
 */
export function managedChoices(items: readonly ManagedMediaItem[], kind: "movie" | "series", query: string, exactOnly: boolean): Choice[] {
  const text = normalized(query);
  if (!text.trim()) return [];
  return items.filter(item => {
    const title = normalized(item.title);
    if (item.kind !== kind || !title.trim()) return false;
    return title === text || (!exactOnly && text.trim().length >= 2 && title.trim().length >= 2 && (title.includes(text) || text.includes(title)));
  }).slice(0, 10).map(item => ({
    key: `managed:${item.id}`,
    managed: item,
    candidate: { kind: item.kind, provider: item.provider ?? "", externalId: item.externalId ?? "", title: item.title, year: item.year ?? null, overview: item.overview ?? "",
      ...(item.artworkUrl ? { artworkUrl: item.artworkUrl } : {}) },
  }));
}

export function IdentifyFileForm({ target, onMatched, onError, onChoose, onFileRemoved, actionLabel, autoFocus = true }: {
  readonly autoFocus?: boolean;
  readonly target: IdentifyTarget;
  /**
   * A grouped show whose caller runs the whole match, the title add included,
   * for example as a background job. `managed` is undefined for a title that
   * Tantalar does not manage yet: add it with `addUnmonitored`.
   */
  readonly onChoose?: (candidate: MediaSearchCandidate, managed: ManagedMediaItem | undefined) => void;
  /** The button text of each candidate, for example "Match 36 files". */
  readonly actionLabel?: string;
  /**
   * Called after the server saved the match and the caches were refreshed.
   * `additionalCopy` is true when the person kept both files of a movie.
   */
  readonly onMatched: (candidate: MediaSearchCandidate, result: { readonly additionalCopy: boolean }) => void;
  /**
   * Called with a message for the person, or an empty string to clear it.
   * A failed match of one candidate shows next to that candidate instead.
   */
  readonly onError: (message: string) => void;
  /**
   * Called when the person compared the two copies of a movie and moved this
   * file to the recycle bin, so there is nothing left to match. Without it the
   * copy panel offers no comparison.
   */
  readonly onFileRemoved?: (message: string, warning?: boolean) => void;
}) {
  const client = useQueryClient();
  const [input, setInput] = useState(target.query);
  const [query, setQuery] = useState(target.query.trim());
  const group = !!onChoose;
  const [kind, setKind] = useState<"movie" | "series">(group ? "series" : target.kind);
  const [episode, setEpisode] = useState(target.episode);
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>({});
  /** The candidate whose match runs, so its button shows the loader. */
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busy = busyKey !== null;
  /** The failure of the last chosen candidate. It shows under that candidate. */
  const [failure, setFailure] = useState<CandidateFailure | null>(null);
  const [episodeError, setEpisodeError] = useState("");
  const errorRef = useRevealed<HTMLParagraphElement>(failure && !failure.copy ? failure.key + failure.message : "");
  const profiles = useQuery({ queryKey: ["version-profiles", "all"], queryFn: ({ signal }) => api.versionProfiles(signal), retry: false });
  const managed = useQuery({ queryKey: ["admin", "media", "managed"], queryFn: ({ signal }) => api.managedMedia(signal) });
  useEffect(() => { const timer = window.setTimeout(() => setQuery(input.trim()), 350); return () => window.clearTimeout(timer); }, [input]);
  const matches = useQuery({ queryKey: ["media", "identify", kind, query], queryFn: ({ signal }) => api.searchMedia(query, kind, signal), enabled: query.length > 0, retry: false });
  const managedFor = (candidate: MediaSearchCandidate) => candidate.provider && candidate.externalId ? managed.data?.items
    .find(item => item.kind === candidate.kind && item.provider === candidate.provider && item.externalId === candidate.externalId) : undefined;
  const results: Choice[] = matches.data?.candidates.map(candidate => ({ key: `${candidate.kind}:${candidate.provider}:${candidate.externalId}`, candidate, managed: managedFor(candidate) })) ?? [];
  // Saved titles that the search did not return come first. A failed or empty search also offers similar names, so the person can go on.
  const listed = new Set(results.flatMap(result => result.managed ? [result.managed.id] : []));
  const saved = managed.data && query === input.trim()
    ? managedChoices(managed.data.items, kind, query, !(matches.isError || matches.data?.candidates.length === 0)).filter(choice => !listed.has(choice.managed!.id))
    : [];
  const choices = [...saved, ...results];

  const match = async ({ key, candidate, managed: known }: Choice, confirm?: { readonly item: ManagedMediaItem; readonly copy: MovieCopyConflict }) => {
    if (!group && kind === "series" && !EPISODE_KEY.test(episode)) { setEpisodeError("Enter an episode, for example S01E01. For a special, use S00."); return; }
    if (!managed.isSuccess || busy) return;
    onError("");
    setEpisodeError("");
    if (!confirm) setFailure(null);
    if (onChoose) { onChoose(candidate, known); return; }
    setBusyKey(key);
    let item = confirm?.item;
    try {
      item ??= known ?? (await addUnmonitored(candidate)).item;
      const versionId = item.kind === "movie" ? selectedVersions[key] ?? item.wantedVersionProfileIds?.[0] ?? "default" : undefined;
      // The person chose the series and the number, so a number that the series does not list becomes a local episode.
      const result = confirm
        ? await api.matchManagedMedia("movie", item.id, target.fileId, undefined, versionId, undefined, undefined, confirm.copy)
        : item.kind === "series"
          ? await api.matchManagedEpisode(item.id, target.fileId, episode)
          : await api.matchManagedMedia("movie", item.id, target.fileId, undefined, versionId);
      await refreshMatches(client, [target.fileId]);
      onMatched(candidate, { additionalCopy: "additionalCopy" in result && result.additionalCopy === true });
    } catch (error) {
      const copy = (error as { code?: string; copy?: MovieCopyConflict }).code === "movie_copy_conflict" ? (error as { copy?: MovieCopyConflict }).copy : undefined;
      setFailure({ key, retry: !!confirm, message: error instanceof Error ? error.message : "The file could not be matched.", ...(copy && item ? { copy, item } : {}) });
    }
    finally { setBusyKey(null); }
  };

  return <Stack className="local-file-identify" gap="sm">
    <Group align="end">
      <TextInput label={group ? "Find series" : "Find title"} value={input} autoFocus={autoFocus} disabled={busy} onChange={event => { setInput(event.currentTarget.value); setFailure(null); }}
        className={group ? "local-file-identify__search" : undefined} />
      {group ? null : <NativeSelect label="Media type" value={kind} disabled={busy} onChange={event => { setKind(event.currentTarget.value as "movie" | "series"); setFailure(null); }} data={[{ value: "movie", label: "Movie" }, { value: "series", label: "Series" }]} />}
      {kind === "series" && !group ? <TextInput label="Episode" placeholder="S01E01" value={episode} error={episodeError || undefined} disabled={busy}
        onChange={event => { setEpisode(event.currentTarget.value.trim().toUpperCase()); setEpisodeError(""); }} /> : null}
    </Group>
    {kind === "series" && !group ? <Text size="sm" c="dimmed">An unlisted number is saved as a local episode. For specials, use S00E01 or another season 00 number.</Text> : null}
    {matches.isFetching ? <Text size="sm" role="status">Searching metadata…</Text> : null}
    {busy ? <Text size="sm" role="status">Saving the match…</Text> : null}
    {/* Without the managed list, a managed title looks new and adding it again would reset its monitoring. */}
    {managed.isError ? <Group gap="sm" align="center">
      <Text size="sm" role="alert" c="var(--tantalar-color-danger)">Managed titles could not load, so matching is off. {managed.error.message}</Text>
      <Button size="xs" variant="default" onClick={() => void managed.refetch()}>Try again</Button>
    </Group> : null}
    {matches.isError ? <Group gap="sm" align="center">
      <Text size="sm" role="alert" c="var(--tantalar-color-danger)">{matches.error.message}</Text>
      <Button size="xs" variant="default" disabled={matches.isFetching} onClick={() => void matches.refetch()}>Search again</Button>
    </Group> : null}
    {choices.map(choice => {
      const { candidate, key: versionKey } = choice;
      const wanted = choice.managed?.wantedVersionProfileIds;
      const versions = wanted ?? ["default"];
      return <Group key={versionKey} wrap="nowrap" align="flex-start" className="local-file-identify__candidate">
        <MediaArtwork src={candidate.artworkUrl} title={candidate.title} compact />
        <div className="local-file-identify__details">
          <Text fw={600}>{candidate.title}{candidate.year ? ` (${candidate.year})` : ""}</Text>
          {/* A saved title is told apart from a provider result with the same name. */}
          {versionKey.startsWith("managed:") ? <Text size="xs" c="dimmed">{candidate.provider && candidate.externalId ? "In Tantalar" : "Local title in Tantalar"}</Text> : null}
          <Text size="sm" lineClamp={2}>{candidate.overview}</Text>
          {/* A Default-only title has nothing to choose, so the select stays hidden. */}
          {candidate.kind === "movie" && (versions.length > 1 || versions[0] !== "default") ? <NativeSelect label={`Version for ${candidate.title}`} value={selectedVersions[versionKey] ?? wanted?.[0] ?? "default"}
            data={versions.map(id => ({ value: id, label: profiles.data?.profiles.find(profile => profile.id === id)?.name ?? (id === "default" ? "Default" : "Unavailable version") }))}
            onChange={event => { setSelectedVersions({ ...selectedVersions, [versionKey]: event.currentTarget.value }); setFailure(null); }} disabled={busy || managed.isPending || managed.isError} /> : null}
          {candidate.kind === "series" && !group && choice.managed && (!EPISODE_KEY.test(episode) || /^S0+E/.test(episode))
            ? <SpecialPicker seriesId={choice.managed.id} title={candidate.title} value={episode} disabled={busy} onPick={value => { setEpisode(value); setEpisodeError(""); }} /> : null}
          <Button size="xs" mt="xs" variant="default" loading={busyKey === versionKey} disabled={busy || matches.isFetching || query !== input.trim() || !managed.isSuccess} onClick={() => void match(choice)}
            {...(actionLabel ? { "aria-label": `${actionLabel} to ${candidate.title}` } : {})}>{actionLabel ?? `Use this ${kind}`}</Button>
          {failure?.key === versionKey && failure.copy && failure.retry ? <Text size="sm" c="var(--tantalar-color-danger)" mt="xs" role="status">{failure.message}</Text> : null}
          {failure?.key === versionKey && failure.copy && failure.item ? <CopyConflict copy={failure.copy} title={candidate.title} busy={busy} fileId={target.fileId} onRemoved={onFileRemoved}
            onKeep={() => void match(choice, { item: failure.item!, copy: failure.copy! })} onCancel={() => setFailure(null)} /> : null}
          {failure?.key === versionKey && !failure.copy ? <Text ref={errorRef} size="sm" role="alert" mt="xs" className="local-file-identify__error">{failure.message}</Text> : null}
        </div>
      </Group>;
    })}
    {matches.data?.candidates.length === 0 && !saved.length ? <Text size="sm">No matching titles. Change the search text{group ? "" : " or the media type"}.</Text> : null}
    {group ? null : <LocalTitleOption onFileRemoved={onFileRemoved} fileId={target.fileId} kind={kind} episode={episode} query={input}
      disabled={busy && busyKey !== LOCAL_TITLE} onBusy={value => setBusyKey(value ? LOCAL_TITLE : null)} onMatched={onMatched} />}
  </Stack>;
}

/** The busy key while the local title option saves. No candidate key has this form. */
const LOCAL_TITLE = "local-title";

/**
 * The specials of a managed series for a file without a number: the listed
 * specials that have no file, and the next free number. A failed read shows
 * nothing, and the person types the number.
 */
function SpecialPicker({ seriesId, title, value, disabled, onPick }: { seriesId: string; title: string; value: string; disabled: boolean; onPick: (episodeKey: string) => void }) {
  const detail = useQuery({ queryKey: ["admin", "media", "managed", "series", seriesId, "detail"], queryFn: ({ signal }) => api.managedMediaDetail("series", seriesId, signal), retry: false });
  if (!detail.data) return null;
  const options = specialChoices(detail.data);
  return <NativeSelect size="xs" mt="xs" label="Special" aria-label={`Special of ${title}`} value={options.some(option => option.value === value) ? value : ""} disabled={disabled} className="local-file-identify__special"
    data={[{ value: "", label: "Choose a special" }, ...options]}
    onChange={event => { if (event.currentTarget.value) onPick(event.currentTarget.value); }} />;
}

interface CandidateFailure {
  readonly retry: boolean;
  /** `kind:provider:externalId` of the candidate that failed. */
  readonly key: string;
  readonly message: string;
  /** Set for a movie whose Default version already has a file in the same library. */
  readonly copy?: MovieCopyConflict;
  readonly item?: ManagedMediaItem;
}
