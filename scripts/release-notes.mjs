#!/usr/bin/env node
// Reads docs/release-notes.md: a short list for each version, and below it the
// full changelog in groups. The app, the guides and the GitHub release all use
// this reader, so each of them shows the same text.
//
//   node scripts/release-notes.mjs <version>   print the text of the GitHub release
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const NOTES_PATH = "docs/release-notes.md";
export const FULL_CHANGELOG = "Full changelog";
const MAX_SUMMARY = 6;
/** GitHub refuses a longer release text. */
const MAX_BODY = 125_000;
// An installed copy refuses a release file with more than this.
const MAX_POINTS = 200;
const MAX_POINT = 4_000;

/**
 * The sections of the notes, newest first. The points keep their Markdown. `details` holds the groups of the
 * full changelog, and is empty for a version without one. The section "Unreleased" is left out unless
 * `unreleased` is set; its version is then "Unreleased".
 */
export function readSections(markdown, { unreleased = false } = {}) {
  const sections = [];
  let section = null, list = null, inDetails = false;
  const stop = (message) => { throw new Error(`${NOTES_PATH}: ${message}`); };
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      const heading = /^## (\d\S*) · (\S.*?)\s*$/.exec(line);
      const next = line.trim() === "## Unreleased";
      if (!heading && !next) stop(`write "${line}" as "## <version> · <label>".`);
      section = heading ? { version: heading[1], label: heading[2] } : unreleased ? { version: "Unreleased", label: "Unreleased" } : null;
      list = null;
      inDetails = false;
      if (!section) continue;
      if (sections.some((other) => other.version === section.version)) stop(`there are two sections for ${section.version}. Put their points in one.`);
      Object.assign(section, { changes: [], details: [] });
      sections.push(section);
    } else if (!section) continue;
    else if (line.startsWith("### ")) {
      const name = line.slice(4).trim();
      if (name !== "Changes" && name !== FULL_CHANGELOG) stop(`the list "${name}" is not known. Use "Changes" or "${FULL_CHANGELOG}".`);
      inDetails = name === FULL_CHANGELOG;
      list = inDetails ? null : section.changes;
    } else if (inDetails && line.startsWith("#### ")) {
      const group = line.slice(5).trim();
      if (section.details.some((other) => other.group === group)) stop(`${section.version} has two groups "${group}". Put their points in one.`);
      section.details.push({ group, changes: list = [] });
    } else if (list && line.startsWith("- ")) list.push(line.slice(2).trim());
    else if (line.trim()) {
      // A point can continue on the next line, with spaces before it. Other text would be lost without a word.
      if (!/^\s/.test(line) || !list?.length) stop(`"${line.slice(0, 60)}" is not a point of a list.`);
      list.push(`${list.pop()} ${line.trim()}`);
    }
  }
  return sections;
}

/** "Downloads / Codec column": the group and the topic of a point. Null for a point without a topic. */
export function pointName(group, point) {
  const topic = /^([^:`]{1,60}): \S/.exec(point)?.[1];
  return topic ? `${group} / ${topic}` : null;
}

// The full changelog is written for a stranger, and GitHub renders it as Markdown. These forms
// either point at something private, notify a person, or break the page.
const NOT_IN_DETAILS = [
  [/https?:|www\.|\]\(|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/i, "a link"],
  [/<[a-z/!?]/i, "an HTML tag"],
  [/(?:^|[^\w`/])@\w/, "an @ name"],
  [/(?:^|[^&])#\d|\bGH-\d/i, "an issue number"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[\da-f]{1,4}:){3}|::[\da-f]/i, "a network address"],
  [/\b(?:[\da-f]{40}|(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{7,39})\b/i, "a commit ID"],
  [/(?:^|[\s`(])(?:~|\.{0,2})\/[\w.-]|[a-z]:\\/i, "a file path"],
];

/** Stops a release whose notes are not complete, or not fit for each place that shows them. */
export function checkSection({ version, changes, details }) {
  const problems = [];
  if (!changes.length) problems.push('it has no "Changes"');
  if (changes.length > MAX_SUMMARY) problems.push(`"Changes" has ${changes.length} points, and at most ${MAX_SUMMARY} are allowed. Keep the rest only in "${FULL_CHANGELOG}"`);
  for (const point of changes) if (/<[a-z/!?]/i.test(point)) problems.push(`"${point.slice(0, 60)}" has an HTML tag`);
  if (!details.length) problems.push(`it has no "${FULL_CHANGELOG}"`);
  const names = new Set();
  for (const { group, changes: points } of details) {
    if (!group || !points.length) problems.push(`the group "${group}" is empty`);
    if (points.length > MAX_POINTS) problems.push(`the group "${group}" has more than ${MAX_POINTS} points`);
    if (/[<>`#@/:]/.test(group)) problems.push(`the group "${group}" is not plain text`);
    for (const point of points) {
      const name = pointName(group, point);
      if (!name) problems.push(`"${point.slice(0, 60)}" does not start with a topic and a colon`);
      else if (names.has(name)) problems.push(`the topic "${name}" is there two times`);
      names.add(name);
      if (point.length > MAX_POINT) problems.push(`"${point.slice(0, 60)}" is longer than ${MAX_POINT} characters`);
      for (const [pattern, what] of NOT_IN_DETAILS) if (pattern.test(point)) problems.push(`"${point.slice(0, 60)}" has ${what}`);
    }
  }
  if (!problems.length && releaseBody({ changes, details }).length > MAX_BODY) problems.push(`the text of the GitHub release is longer than ${MAX_BODY} characters`);
  if (problems.length) throw new Error(`${NOTES_PATH}, ${version}:\n  - ${problems.join("\n  - ")}`);
}

/**
 * The text of the GitHub release. The website reads the points below "### Changes" up to the next heading,
 * so the full changelog has a heading before its first point.
 */
export function releaseBody({ changes, details }) {
  const list = (points) => points.map((point) => `- ${point}`).join("\n");
  const parts = ["### Changes", list(changes)];
  if (details.length) {
    // GitHub reads Markdown inside <details> only after an empty line.
    parts.push(`<details>\n<summary>${FULL_CHANGELOG}</summary>`, ...details.flatMap(({ group, changes: points }) => [`#### ${group}`, list(points)]), "</details>");
  }
  return `${parts.join("\n\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const version = process.argv[2];
    const section = readSections(readFileSync(resolve(fileURLToPath(import.meta.url), "../..", NOTES_PATH), "utf8")).find((entry) => entry.version === version);
    if (!section) throw new Error(`${NOTES_PATH} has no section for ${version}.`);
    checkSection(section);
    process.stdout.write(releaseBody(section));
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    process.exitCode = 1;
  }
}
