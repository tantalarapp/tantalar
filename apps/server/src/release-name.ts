import { detectVideoCodec, hasAvcOrHevcLabel } from "@tantalar/contracts";

/** Facts that a release name states, for the file name template of an import. A field that the name does not state is absent. */
export interface ReleaseNameParts { codec?: string; language?: string; releaseGroup?: string; edition?: string }

const OTHER_CODECS: ReadonlyArray<[RegExp, string]> = [
  [/\bav1\b/i, "AV1"],
  [/\bvc-?1\b/i, "VC1"], [/\bmpeg-?2\b/i, "MPEG2"], [/\bxvid\b/i, "XviD"], [/\bdivx\b/i, "DivX"],
];
const EDITIONS: ReadonlyArray<[RegExp, string]> = [
  [/\bdirector'?s cut\b/i, "Directors Cut"], [/\bfinal cut\b/i, "Final Cut"], [/\bultimate (?:cut|edition)\b/i, "Ultimate Edition"],
  [/\bspecial edition\b/i, "Special Edition"], [/\bextended\b/i, "Extended"], [/\btheatrical\b/i, "Theatrical"], [/\bunrated\b/i, "Unrated"],
  [/\buncut\b/i, "Uncut"], [/\bremastered\b/i, "Remastered"], [/\bimax\b/i, "IMAX"], [/\bcriterion\b/i, "Criterion"],
];
const LANGUAGE = /\b(multi|english|german|french|italian|spanish|portuguese|dutch|polish|russian|ukrainian|czech|hungarian|romanian|greek|turkish|swedish|norwegian|danish|finnish|japanese|korean|chinese|hindi|arabic|hebrew|thai)\b(?! ?sub)/i;
const RESOLUTION = /\b\d{3,4}[pi]\b/i;
/** The end of a source, an audio format or a codec, such as WEB-DL, Blu-Ray and DTS-HD. */
const NOT_A_GROUP = /^(?:dl|rip|ray|hd|es|ma|\d+[pi]?|[xh]26[45])$/i;
const EXTENSION = /\.(?:mkv|mp4|m4v|avi|mov|ts|m2ts|webm|mpe?g|nzb)$/i;

const labelOf = (list: ReadonlyArray<[RegExp, string]>, text: string) => list.find(([pattern]) => pattern.test(text))?.[1];

export function releaseNameParts(title: string): ReleaseNameParts {
  const raw = title.trim().replace(EXTENSION, "");
  const compact = raw.replace(/[._]+/g, ".");
  const name = compact.replace(/\./g, " ");
  const resolution = name.search(RESOLUTION);
  const episode = /\bS\d{1,3} ?E\d{1,4}(?:-?E?\d{1,4})?\b/i.exec(name);
  const year = [...(resolution < 0 ? name : name.slice(0, resolution)).matchAll(/\b(?:19|20)\d{2}\b/g)].filter(match => match.index > 0).at(-1);
  const start = episode ? episode.index + episode[0].length : year ? year.index + 4 : resolution;
  if (start < 0) return {};
  // Words of the title are not facts about the release, so read only the text after it.
  const tail = name.slice(start);
  // An episode title can follow the episode number. Its words count only from the resolution on, or directly after the number.
  const facts = episode ? `${/^ \S+(?: cut| edition)?/i.exec(tail)?.[0] ?? ""} ${resolution < 0 ? "" : name.slice(resolution)}` : tail;
  // Keep the dots between channel numbers and in codec names.
  const codecTail = compact.slice(start);
  const video = detectVideoCodec(codecTail);
  const codec = video ? video.toUpperCase() : hasAvcOrHevcLabel(codecTail) ? undefined : labelOf(OTHER_CODECS, tail);
  const edition = labelOf(EDITIONS, facts);
  const language = LANGUAGE.exec(facts)?.[1]?.toLowerCase();
  const group = /-([A-Za-z0-9]{2,20})(?:\[[^\]]*\])?$/.exec(raw);
  return {
    ...(codec ? { codec } : {}),
    ...(language ? { language: language[0]!.toUpperCase() + language.slice(1) } : {}),
    ...(group && group.index >= start && !NOT_A_GROUP.test(group[1]!) && !detectVideoCodec(group[1]!) ? { releaseGroup: group[1]! } : {}),
    ...(edition ? { edition } : {}),
  };
}
