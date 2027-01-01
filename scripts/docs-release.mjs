#!/usr/bin/env node
// Prepares, checks and verifies the documentation site for one app release.
//
// The app pins one immutable docs commit in docs-site/docs-lock.json. A
// release needs an explicit docs review in that lock for the exact app
// source surface, version and docs commit. The docs repository is never
// modified: `prepare` exports the pinned commit into a disposable directory
// and stamps release values that come from the app manifest.
//
//   node scripts/docs-release.mjs pin
//   node scripts/docs-release.mjs surface
//   node scripts/docs-release.mjs review --reason "<what the docs review found>" --features-review "updated: <changes>"
//   node scripts/docs-release.mjs check
//   node scripts/docs-release.mjs prepare --docs <docs checkout> --out <dir>
//        --target production|staging --app-commit <sha>
//   node scripts/docs-release.mjs verify-dist --dist <dir> --release <release.json>
//   node scripts/docs-release.mjs guard-live --url <origin> --release <release.json> [--allow-missing]
//   node scripts/docs-release.mjs verify-live --url <origin> --release <release.json>
//   node scripts/docs-release.mjs check-access --url <origin>
//
// Every command exits non-zero on any doubt. Nothing here deploys.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FULL_CHANGELOG, NOTES_PATH, readSections } from "./release-notes.mjs";

export const LOCK_PATH = "docs-site/docs-lock.json";
export const RELEASE_NOTES_PATH = NOTES_PATH;
export const DOCS_REPOSITORY = "tantalarapp/tantalar-docs";
export const IMAGE_REPOSITORY = "ghcr.io/tantalarapp/tantalar";
export const TARGETS = ["production", "staging"];
const RECENT_CHANGELOG_COUNT = 3;
const CHANGELOG_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CHANGELOG_SECTION_PATTERN = /<section\b[^>]*\bdata-tantalar-changelog="true"[^>]*>[\s\S]*?<\/section>/g;
const CHANGELOG_ALLOWED_FILES = new Set(["src/content/docs/overview/releases.md", "overview/releases/index.html"]);

// User-facing app source that the docs describe. A change here, a new
// version or a new docs commit needs a new docs review. Every path must be
// tracked source, so a Git checkout and a source archive give one hash.
export const SURFACE = ["apps/server/**", "apps/web/**", "packages/**", "plugins/**", "docker/**", "Dockerfile", "package.json"];
const SURFACE_IGNORED = ["**/node_modules/**", "**/dist/**", "**/*.tsbuildinfo", "**/test/**", "**/tests/**", "**/*.test.*", "**/*.spec.*"];

// Release markers in the pinned docs. `stamp` markers take app values;
// `guard` markers must already agree, because their prose needs a writer.
const MARKERS = [
  { path: "src/content/docs/overview/releases.md", kind: "stamp", pattern: /The current application version is \*\*[^*]+\*\* \([^)]+\)\./g,
    value: (r, c) => c.target === "staging"
      ? `The current application version is **${r.version}** (unreleased preview of app commit ${c.appCommit.slice(0, 12)}).`
      : `The current application version is **${r.version}**.` },
  // The commands, and the sentence that names their version: "in place of `0.1.0`".
  { path: "src/content/docs/install/docker.md", kind: "stamp", pattern: /(?<=export TANTALAR_IMAGE_TAG=|in place of `)[^\s`]+/g,
    value: (r) => r.version },
  { path: "src/content/docs/overview/releases.md", kind: "guard", pattern: /These docs cover the latest (\w+) only\./g,
    expected: (r) => r.channel },
  { path: "src/components/Banner.astro", kind: "guard", pattern: />(\w+) · Latest documentation/g,
    expected: (r) => r.channel.charAt(0).toUpperCase() + r.channel.slice(1) },
];
const VERSION_TEXT = /\b\d+\.\d+\.\d+-(?:alpha|beta|rc)(?:\.\d+)*\b/gi;
const LABEL_TEXT = /\b\d+\.\d+\.\d+ (?:alpha|beta|rc)(?:\.\d+)*\b/gi;

export class DocsReleaseError extends Error {}
const fail = (message) => { throw new DocsReleaseError(message); };

function globToRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      const slashAfter = glob[i + 2] === "/";
      source += slashAfter ? "(?:.*/)?" : ".*";
      i += slashAfter ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else source += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}
const surfaceIncluded = SURFACE.map(globToRegExp);
const surfaceIgnored = SURFACE_IGNORED.map(globToRegExp);
export const inSurface = (path) => surfaceIncluded.some((p) => p.test(path)) && !surfaceIgnored.some((p) => p.test(path));

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const posixRelative = (from, to) => relative(from, to).split(sep).join("/");

export function appRelease(appRoot) {
  const manifest = readJson(join(appRoot, "package.json"));
  const release = { version: manifest.version, label: manifest.tantalarRelease?.label, channel: manifest.tantalarRelease?.channel };
  if (!release.version || !release.label || !release.channel) fail("package.json has no complete Tantalar release (version, label, channel)");
  return release;
}

function listFiles(appRoot) {
  if (existsSync(join(appRoot, ".git"))) {
    return execFileSync("git", ["ls-files", "-z"], { cwd: appRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  }
  // A source archive has no Git metadata. Before a build it holds only tracked files.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(posixRelative(appRoot, path));
    }
  };
  walk(appRoot);
  return files;
}

/** One hash for the user-facing app source, from a Git checkout or a source archive. */
export function surfaceHash(appRoot) {
  const files = listFiles(appRoot).filter(inSurface).sort();
  if (!files.length) fail("The app source surface is empty");
  const hash = createHash("sha256");
  for (const path of files) {
    const content = createHash("sha256").update(readFileSync(join(appRoot, path))).digest("hex");
    hash.update(`${path}\0${content}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

export function readLock(appRoot) {
  const path = join(appRoot, LOCK_PATH);
  if (!existsSync(path)) fail(`${LOCK_PATH} is missing`);
  const lock = readJson(path);
  if (lock.docs?.repository !== DOCS_REPOSITORY) fail(`${LOCK_PATH} must name ${DOCS_REPOSITORY}`);
  if (!/^[0-9a-f]{40}$/.test(lock.docs?.commit ?? "")) {
    fail(`${LOCK_PATH} must pin a full 40-character docs commit, not "${lock.docs?.commit ?? ""}"`);
  }
  return lock;
}

// Both findings belong to the same version, guide revision and app surface.
export function validFeaturesReview(value) {
  const match = typeof value === "string" && /^(updated|unchanged): (.+)$/.exec(value);
  // The lock goes into the public app. Findings describe user-visible changes.
  if (!match || match[2].trim().length < 10) return false;
  const commit = /\b(?:[\da-f]{40}|(?=[\da-f]*\d)(?=[\da-f]*[a-f])[\da-f]{7,39})\b/i;
  const pathOrPlaceholder = /[<>\\]|(?:^|[^\w])\/|\/[^\s/]+\//;
  return !commit.test(match[2]) && !pathOrPlaceholder.test(match[2]);
}

/** The release-specific docs review must match this version, docs commit and source surface. */
export function checkReview(appRoot) {
  const lock = readLock(appRoot);
  const release = appRelease(appRoot);
  const surface = surfaceHash(appRoot);
  const review = lock.review ?? {};
  const problems = [];
  if (review.version !== release.version) problems.push(`review is for version ${review.version ?? "none"}, not ${release.version}`);
  if (review.docsCommit !== lock.docs.commit) problems.push(`review is for docs ${review.docsCommit ?? "none"}, not the pinned ${lock.docs.commit}`);
  if (review.appSurface !== surface) problems.push(`review is for app surface ${review.appSurface ?? "none"}, not ${surface}`);
  if (typeof review.reason !== "string" || review.reason.trim().length < 10) problems.push("review needs a reason of 10 or more characters");
  if (!validFeaturesReview(review.features)) problems.push("Features needs updated: <changes> or unchanged: <reason> with at least 10 characters after the prefix and no placeholders, paths or commit IDs");
  if (problems.length) {
    fail(`Docs review is not current: ${problems.join("; ")}. Review the docs against this release, then run: node scripts/docs-release.mjs review --reason "<finding>" --features-review "updated: <changes>"`);
  }
  return { release, lock, surface };
}

export function recordReview(appRoot, reason, features) {
  if (typeof reason !== "string" || reason.trim().length < 10) fail("Give --reason with 10 or more characters");
  const lock = readLock(appRoot);
  const release = appRelease(appRoot);
  if (!validFeaturesReview(features)) fail("Give --features-review with updated: <changes> or unchanged: <reason> and at least 10 characters after the prefix and no placeholders, paths or commit IDs");
  lock.review = { version: release.version, docsCommit: lock.docs.commit, appSurface: surfaceHash(appRoot), reason: reason.trim(), features: features.trim() };
  writeFileSync(join(appRoot, LOCK_PATH), `${JSON.stringify(lock, null, 2)}\n`);
  return lock.review;
}

function walkText(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkText(path));
    else if (/\.(md|mdx|astro|ts|mjs|js|json|yml|yaml|html|txt|xml|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

function stripAllowedChangelog(name, text) {
  return CHANGELOG_ALLOWED_FILES.has(name) ? text.replace(CHANGELOG_SECTION_PATTERN, "") : text;
}

function staleText(root, dirs, release) {
  const problems = [];
  // The guides can name this release, or only its line: "0.1.0 Alpha" for 0.1.0 alpha.20261225.1307.
  const label = release.label.toLowerCase(), labels = [label, label.replace(/( [a-z]+)[.\d]+$/, "$1")];
  for (const dir of dirs) {
    if (!existsSync(join(root, dir))) continue;
    for (const file of walkText(join(root, dir))) {
      const name = posixRelative(root, file);
      const text = stripAllowedChangelog(name, readFileSync(file, "utf8"));
      for (const match of text.matchAll(VERSION_TEXT)) if (match[0] !== release.version) problems.push(`${name} names version ${match[0]}`);
      for (const match of text.matchAll(LABEL_TEXT)) if (!labels.includes(match[0].toLowerCase())) problems.push(`${name} names release ${match[0]}`);
    }
  }
  return problems;
}

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractReleaseDate(version) {
  const match = /(?:^|[.-])((?:20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01]))(?:[.-]|$)/.exec(version);
  if (!match) return { isoDate: null, displayDate: null };
  const raw = match[1];
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(4, 6));
  const day = Number(raw.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return { isoDate: null, displayDate: null };
  }
  return {
    isoDate: `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`,
    displayDate: `${day} ${CHANGELOG_MONTHS[month - 1]} ${year}`,
  };
}

function sentenceCaseAfterTopic(text) {
  const trimmed = text.trim();
  if (!trimmed || !/^[a-z]/.test(trimmed)) return trimmed;
  if (/^(?:https?:\/\/|macOS\b|iOS\b|iPadOS\b|tvOS\b|npm\b|pnpm\b)/.test(trimmed)) return trimmed;
  return `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`;
}

function splitChangePoint(point) {
  const match = /^([^:`\n]{1,42}):\s+(.+)$/.exec(point);
  if (match && !/^https?$/i.test(match[1].trim())) {
    return { topic: match[1].trim(), text: sentenceCaseAfterTopic(match[2]) };
  }
  return { topic: null, text: point.trim() };
}

function renderInlineMarkdown(text) {
  const tokenPattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(tokenPattern)) {
    const start = match.index ?? 0;
    if (start > cursor) out += escapeHtml(text.slice(cursor, start));
    if (match[1] !== undefined) {
      out += `<code>${escapeHtml(match[1])}</code>`;
    } else if (match[2] !== undefined) {
      out += `<strong>${escapeHtml(match[2])}</strong>`;
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const href = match[4];
      if (/^(?:https?:\/\/|\/(?!\/))/i.test(href)) {
        out += `<a href="${escapeHtml(href)}">${escapeHtml(match[3])}</a>`;
      } else {
        out += escapeHtml(match[0]);
      }
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) out += escapeHtml(text.slice(cursor));
  return out;
}

/** Parses docs/release-notes.md into structured changelog entries, skipping "Unreleased". */
export function parseReleaseNotes(markdown) {
  let sections;
  try { sections = readSections(markdown); } catch (error) { fail(error.message); }
  return sections.filter((section) => section.changes.length > 0).map(({ version, label, changes, details }) => ({
    version,
    label,
    ...extractReleaseDate(version),
    changes: changes.map(splitChangePoint),
    ...(details.length ? { details: details.map(({ group, changes: points }) => ({ group, changes: points.map(splitChangePoint) })) } : {}),
  }));
}

function releaseAnchorId(version) {
  return `release-${version.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}

const CHEVRON = '<svg class="release-changelog__chevron" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderReleaseEntry(entry, { isLatest }) {
  const anchorId = releaseAnchorId(entry.version);
  const headingId = `${anchorId}-heading`;
  const distinctLabel = entry.label.toLowerCase() !== entry.version.toLowerCase()
    && entry.label.toLowerCase() !== entry.version.replace("-", " ").toLowerCase();
  const latestBadge = isLatest ? ' <span class="release-entry__badge">Latest</span>' : "";
  const labelHtml = distinctLabel ? `<span class="release-entry__label">${escapeHtml(entry.label)}</span>` : "";
  const dateHtml = entry.isoDate && entry.displayDate
    ? `<time class="release-entry__date" datetime="${escapeHtml(entry.isoDate)}">${escapeHtml(entry.displayDate)}</time>`
    : "";
  const list = (changes) => `<ul class="release-entry__list">${changes.map((change) => {
    const topicHtml = change.topic
      ? `<span class="release-entry__topic">${escapeHtml(change.topic)}</span>`
      : "";
    return `<li class="release-entry__item">${topicHtml}<span class="release-entry__text">${renderInlineMarkdown(change.text)}</span></li>`;
  }).join("")}</ul>`;
  const fullHtml = entry.details?.length
    ? `<details class="release-entry__full"><summary class="release-entry__full-summary">${CHEVRON}${FULL_CHANGELOG}</summary>${
      entry.details.map(({ group, changes }) => `<h4 class="release-entry__group">${escapeHtml(group)}</h4>${list(changes)}`).join("")}</details>`
    : "";
  return [
    `<article id="${anchorId}" class="release-entry${isLatest ? " release-entry--latest" : ""}" aria-labelledby="${headingId}">`,
    `<div class="release-entry__body">`,
    `<header class="release-entry__header">`,
    `<div class="release-entry__identity">`,
    `<h3 id="${headingId}" class="release-entry__version">${escapeHtml(entry.version)}</h3>${latestBadge}${labelHtml}`,
    `</div>`,
    dateHtml,
    `</header>`,
    list(entry.changes),
    fullHtml,
    `</div>`,
    `</article>`,
  ].join("");
}

/** Renders parsed release notes as a self-contained semantic changelog block for overview/releases.md. */
export function renderChangelog(entries, currentVersion, { recentCount = RECENT_CHANGELOG_COUNT } = {}) {
  if (!entries.length) return "";
  const hasCurrent = entries.some((entry) => entry.version === currentVersion);
  const isLatestEntry = (entry, index) => entry.version === currentVersion || (!hasCurrent && index === 0);
  const recent = entries.slice(0, recentCount);
  const older = entries.slice(recentCount);
  const recentHtml = recent.map((entry, index) => renderReleaseEntry(entry, { isLatest: isLatestEntry(entry, index) })).join("\n");
  let archiveHtml = "";
  if (older.length) {
    const olderHtml = older.map((entry, index) => renderReleaseEntry(entry, { isLatest: isLatestEntry(entry, index + recent.length) })).join("\n");
    const countLabel = `${older.length} ${older.length === 1 ? "release" : "releases"}`;
    archiveHtml = [
      `<details class="release-changelog__archive">`,
      `<summary class="release-changelog__summary">`,
      `<span class="release-changelog__summary-label">Earlier releases</span>`,
      `<span class="release-changelog__summary-meta"><span class="release-changelog__count">${countLabel}</span>${CHEVRON}</span>`,
      `</summary>`,
      `<div class="release-changelog__archive-list">`,
      olderHtml,
      `</div>`,
      `</details>`,
    ].join("\n");
  }
  return [
    `<section class="release-changelog not-content" data-tantalar-changelog="true" aria-label="Release changelog">`,
    `<div class="release-changelog__list">`,
    recentHtml,
    `</div>`,
    archiveHtml,
    `</section>`,
  ].filter(Boolean).join("\n");
}

const CHANGELOG_CSS = `
/* Release changelog vertical timeline styles injected during docs release preparation. */
.release-changelog {
  --timeline-gutter: 1.75rem;
  --timeline-rail-x: 0.4375rem;
  --timeline-node-size: 0.6875rem;
  --timeline-node-top: 0.375rem;
  --timeline-node-center: calc(var(--timeline-node-top) + var(--timeline-node-size) / 2);
  --timeline-rail: var(--sl-color-gray-5);
  --timeline-node-ring: #686d7a;
  --timeline-topic-ink: #7fb3e8;
  margin-block: 1.5rem 2rem;
  color: var(--sl-color-gray-1);
}
:root[data-theme='light'] .release-changelog {
  --timeline-node-ring: #7c8290;
  --timeline-topic-ink: #2c5b8f;
}
.release-changelog__list,
.release-changelog__archive-list {
  display: block;
  margin: 0;
  padding: 0;
}
.release-entry {
  position: relative;
  margin: 0;
  padding-inline-start: var(--timeline-gutter);
  padding-bottom: 1.5rem;
}
.release-entry::before {
  content: "";
  position: absolute;
  left: var(--timeline-rail-x);
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--timeline-rail);
}
.release-changelog__list > .release-entry:first-child::before {
  top: var(--timeline-node-center);
}
.release-changelog:not(:has(.release-changelog__archive)) .release-changelog__list > .release-entry:last-child::before,
.release-changelog__archive-list > .release-entry:last-child::before {
  bottom: auto;
  height: var(--timeline-node-center);
}
.release-changelog:not(:has(.release-changelog__archive)) .release-changelog__list > .release-entry:first-child:last-child::before {
  display: none;
}
.release-changelog:not(:has(.release-changelog__archive)) .release-changelog__list > .release-entry:last-child,
.release-changelog__archive-list > .release-entry:last-child {
  padding-bottom: 0;
}
.release-entry::after {
  content: "";
  position: absolute;
  z-index: 1;
  left: calc(var(--timeline-rail-x) - var(--timeline-node-size) / 2 + 0.5px);
  top: var(--timeline-node-top);
  width: var(--timeline-node-size);
  height: var(--timeline-node-size);
  border-radius: 50%;
  background: var(--sl-color-bg);
  border: 1.5px solid var(--timeline-node-ring);
  box-sizing: border-box;
}
.release-entry--latest::after {
  background: var(--tantalar-lime);
  border-color: var(--tantalar-lime);
}
:root[data-theme='light'] .release-entry--latest::after {
  background: var(--tantalar-lime);
  border: 1.5px solid rgba(16, 18, 26, 0.34);
}
.release-entry__body {
  padding-bottom: 1.5rem;
  border-bottom: 1px solid var(--sl-color-hairline-light);
}
.release-changelog:not(:has(.release-changelog__archive)) .release-changelog__list > .release-entry:last-child .release-entry__body,
.release-changelog__archive-list > .release-entry:last-child .release-entry__body {
  padding-bottom: 0;
  border-bottom: 0;
}
.release-entry__header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.375rem 1rem;
}
.release-entry__identity {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.625rem;
  min-width: 0;
}
.release-entry__version {
  margin: 0;
  font-size: 1.0625rem;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.015em;
  color: var(--sl-color-white);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.release-entry__badge {
  display: inline-flex;
  align-items: center;
  padding: 0.125rem 0.5rem;
  border-radius: 4px;
  background: var(--tantalar-lime);
  color: var(--tantalar-graphite);
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.4;
  border: 1px solid transparent;
}
:root[data-theme='light'] .release-entry__badge {
  border-color: rgba(16, 18, 26, 0.18);
}
.release-entry__label {
  font-size: 0.875rem;
  color: var(--sl-color-gray-3);
}
.release-entry__date {
  font-size: 0.875rem;
  line-height: 1.4;
  color: var(--sl-color-gray-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.release-entry__list {
  list-style: none;
  margin: 0.75rem 0 0;
  padding: 0;
  display: grid;
  gap: 0.625rem;
}
.release-entry__item {
  margin: 0;
  font-size: 0.9375rem;
  line-height: 1.6;
  color: var(--sl-color-gray-2);
  max-width: 68ch;
}
.release-entry__topic {
  display: block;
  margin: 0 0 0.125rem;
  padding: 0;
  border: 0;
  background: transparent;
  font-size: 0.84375rem;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.005em;
  color: var(--timeline-topic-ink);
  overflow-wrap: anywhere;
}
@media (min-width: 44rem) {
  .release-entry__item:has(.release-entry__topic) {
    display: grid;
    grid-template-columns: 11.5rem minmax(0, 1fr);
    align-items: baseline;
    column-gap: 1rem;
    max-width: none;
  }
  .release-entry__item:has(.release-entry__topic) .release-entry__topic {
    margin: 0;
  }
  .release-entry__text {
    max-width: 64ch;
  }
}
.release-entry__text {
  color: var(--sl-color-gray-1);
}
.release-entry__text code {
  font-family: var(--sl-font-mono);
  font-size: 0.875em;
  padding: 0.125rem 0.375rem;
  border-radius: 4px;
  background: var(--sl-color-bg-inline-code);
  color: var(--sl-color-white);
  overflow-wrap: anywhere;
}
.release-entry__text a {
  color: var(--sl-color-text-accent);
  text-decoration: underline;
  text-underline-offset: 0.2em;
}
/* The full list of one release, closed until the reader opens it. */
.release-entry__full {
  margin: 0.5rem 0 0;
}
.release-entry__full-summary {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: fit-content;
  min-height: 2.75rem;
  margin: 0;
  list-style: none;
  color: var(--sl-color-white);
  font-size: 0.9375rem;
  font-weight: 500;
  cursor: pointer;
}
.release-entry__full-summary::-webkit-details-marker {
  display: none;
}
.release-entry__full-summary .release-changelog__chevron {
  color: var(--sl-color-gray-3);
  transform: rotate(-90deg);
}
.release-entry__full[open] > .release-entry__full-summary .release-changelog__chevron {
  transform: none;
}
.release-entry__full-summary:focus-visible {
  outline: 2px solid var(--sl-color-accent);
  outline-offset: 2px;
  border-radius: 4px;
}
@media (hover: hover) and (pointer: fine) {
  .release-entry__full-summary:hover .release-changelog__chevron {
    color: var(--sl-color-white);
  }
}
.release-entry__group {
  margin: 1.25rem 0 0;
  color: var(--sl-color-white);
  font-size: 1rem;
  font-weight: 600;
  line-height: 1.4;
}
.release-entry__full-summary + .release-entry__group {
  margin-top: 0.5rem;
}
.release-changelog__archive {
  position: relative;
  margin: 0;
  padding: 0;
}
.release-changelog__summary {
  position: relative;
  list-style: none;
  margin-inline-start: var(--timeline-gutter);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  min-height: 2.75rem;
  padding: 0.625rem 1rem;
  border-radius: 8px;
  border: 1px solid var(--sl-color-gray-5);
  background: var(--sl-color-gray-6);
  color: var(--sl-color-gray-1);
  font-size: 0.9375rem;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.release-changelog__summary::before {
  content: "";
  position: absolute;
  left: calc(var(--timeline-rail-x) - var(--timeline-gutter) - 1px);
  top: -1px;
  height: calc(50% + 1px);
  width: 1px;
  background: var(--timeline-rail);
  pointer-events: none;
}
.release-changelog__archive[open] > .release-changelog__summary::before {
  bottom: -1px;
  height: auto;
}
.release-changelog__summary::after {
  content: "";
  position: absolute;
  z-index: 1;
  left: calc(var(--timeline-rail-x) - var(--timeline-gutter) - 1px - 0.21875rem + 0.5px);
  top: 50%;
  width: 0.4375rem;
  height: 0.4375rem;
  border-radius: 50%;
  transform: translateY(-50%);
  background: var(--timeline-node-ring);
  pointer-events: none;
}
.release-changelog__summary::-webkit-details-marker {
  display: none;
}
:root[data-theme='light'] .release-changelog__summary {
  background: var(--sl-color-gray-7);
}
@media (hover: hover) and (pointer: fine) {
  .release-changelog__summary:hover {
    border-color: var(--sl-color-gray-4);
    background: color-mix(in srgb, var(--sl-color-gray-5) 35%, var(--sl-color-gray-6));
  }
  :root[data-theme='light'] .release-changelog__summary:hover {
    background: var(--sl-color-gray-6);
  }
}
.release-changelog__summary:focus-visible {
  outline: 2px solid var(--sl-color-accent);
  outline-offset: 2px;
}
.release-changelog__summary-meta {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  color: var(--sl-color-gray-3);
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}
.release-changelog__chevron {
  flex-shrink: 0;
  transition: transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
}
.release-changelog__archive[open] .release-changelog__chevron {
  transform: rotate(180deg);
}
.release-changelog__archive-list {
  position: relative;
  padding-top: 1.25rem;
}
.release-changelog__archive-list::before {
  content: "";
  position: absolute;
  left: var(--timeline-rail-x);
  top: 0;
  height: 1.25rem;
  width: 1px;
  background: var(--timeline-rail);
}
@media (prefers-reduced-motion: reduce) {
  .release-changelog__chevron {
    transition: none;
  }
}
@media (max-width: 40rem) {
  .release-changelog {
    --timeline-gutter: 1.5rem;
    --timeline-rail-x: 0.375rem;
    --timeline-node-size: 0.625rem;
  }
  .release-entry {
    padding-bottom: 1.25rem;
  }
  .release-entry__body {
    padding-bottom: 1.25rem;
  }
  .release-entry__version {
    font-size: 0.96875rem;
  }
}
`;

/** Replaces or inserts the "See what changed" section in overview/releases.md with the rendered changelog. */
export function injectChangelogIntoReleasesPage(markdown, changelogHtml) {
  if (!changelogHtml) return markdown;
  const sectionBody = [
    "## See what changed",
    "",
    "Also in **Control → System → Updates** and on [GitHub Releases](https://github.com/tantalarapp/tantalar/releases).",
    "",
    changelogHtml,
  ].join("\n");
  const lines = markdown.split(/\r?\n/);
  const cleaned = [];
  let skipping = false;
  for (const line of lines) {
    if (line.trim() === "## See what changed") {
      skipping = true;
      continue;
    }
    if (skipping && /^## /.test(line)) {
      skipping = false;
    }
    if (!skipping) cleaned.push(line);
  }
  const withoutOldChanged = cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  const firstHeading = /\n## /;
  if (firstHeading.test(withoutOldChanged)) {
    return `${withoutOldChanged.replace(firstHeading, `\n\n${sectionBody}\n\n## `)}\n`;
  }
  return `${withoutOldChanged}\n\n${sectionBody}\n`;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Compares the docs Compose examples, local URLs and app links with the app source. */
export function checkExamples(docsRoot, appRoot) {
  const problems = [];
  const sources = listFiles(appRoot).filter((path) => /^(apps\/server\/src|packages\/[^/]+\/src|docker)\//.test(path) || path === "Dockerfile");
  const appText = sources.map((path) => readFileSync(join(appRoot, path), "utf8")).join("\n");
  const exposed = [...readFileSync(join(appRoot, "Dockerfile"), "utf8").matchAll(/^EXPOSE (\d+)/gm)].map((m) => m[1]);
  const examples = join(docsRoot, "public/examples");
  for (const name of existsSync(examples) ? readdirSync(examples).filter((n) => n.endsWith(".yml")) : []) {
    const text = readFileSync(join(examples, name), "utf8");
    if (!existsSync(join(appRoot, "docker", name))) problems.push(`example ${name} has no app counterpart docker/${name}`);
    for (const match of text.matchAll(/^\s*image:\s*(.+?)\s*$/gm)) {
      if (match[1].startsWith("ghcr.io/") && match[1] !== `${IMAGE_REPOSITORY}:\${TANTALAR_IMAGE_TAG:?set TANTALAR_IMAGE_TAG}`) {
        problems.push(`example ${name} uses image ${match[1]}`);
      }
    }
    for (const match of text.matchAll(/"(?:[\d.]+:)?\d+:(\d+)"/g)) {
      if (!exposed.includes(match[1])) problems.push(`example ${name} maps container port ${match[1]}; the image exposes ${exposed.join(", ") || "none"}`);
    }
    for (const match of text.matchAll(/\bTANTALAR_[A-Z0-9_]+\b/g)) {
      if (!appText.includes(match[0])) problems.push(`example ${name} uses ${match[0]}, which the app source does not know`);
    }
  }
  for (const file of walkText(join(docsRoot, "src/content/docs"))) {
    const text = readFileSync(file, "utf8");
    const name = posixRelative(docsRoot, file);
    for (const match of text.matchAll(/127\.0\.0\.1:(\d+)(\/[A-Za-z0-9_/-]+)?/g)) {
      if (!exposed.includes(match[1])) problems.push(`${name} uses port ${match[1]}; the image exposes ${exposed.join(", ") || "none"}`);
      if (match[2] && !new RegExp(`["'\`]${escapeRegExp(match[2])}["'\`]`).test(appText)) {
        problems.push(`${name} uses ${match[2]}, which the app server does not serve`);
      }
    }
    for (const match of text.matchAll(/\bTANTALAR_[A-Z0-9_]+\b/g)) {
      if (!appText.includes(match[0])) problems.push(`${name} uses ${match[0]}, which the app source does not know`);
    }
    for (const match of text.matchAll(/github\.com\/tantalarapp\/tantalar\/(?:blob|tree)\/[^/\s)]+\/([^\s)#"']+)/g)) {
      if (!existsSync(join(appRoot, match[1]))) problems.push(`${name} links to ${match[1]}, which the app does not have`);
    }
  }
  return problems;
}

/** Exports the pinned docs commit into `outDir` and stamps it for this release. */
export function prepare({ appRoot, docsRoot, outDir, target, appCommit, now = new Date() }) {
  if (!TARGETS.includes(target)) fail(`--target must be one of ${TARGETS.join(", ")}`);
  if (!/^[0-9a-f]{40}$/.test(appCommit ?? "")) fail("--app-commit must be a full 40-character commit");
  // Run before an install or build adds files to a source archive.
  const { lock, release, surface } = target === "production"
    ? checkReview(appRoot)
    : { lock: readLock(appRoot), release: appRelease(appRoot), surface: surfaceHash(appRoot) };
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: docsRoot, encoding: "utf8" }).trim();
  if (head !== lock.docs.commit) fail(`The docs checkout is at ${head}, not the pinned ${lock.docs.commit}`);

  mkdirSync(outDir, { recursive: true });
  if (readdirSync(outDir).length) fail(`Output directory is not empty: ${outDir}`);
  // Export the commit, not the working tree, so local docs edits are never published.
  const archive = execFileSync("git", ["archive", "--format=tar", lock.docs.commit], { cwd: docsRoot, maxBuffer: 512 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", outDir], { input: archive });

  const problems = [];
  for (const marker of MARKERS) {
    const path = join(outDir, marker.path);
    if (!existsSync(path)) { problems.push(`${marker.path} is missing`); continue; }
    const text = readFileSync(path, "utf8");
    const matches = [...text.matchAll(marker.pattern)];
    if (!matches.length) { problems.push(`${marker.path} has no ${marker.kind} marker /${marker.pattern.source}/`); continue; }
    if (marker.kind === "stamp") writeFileSync(path, text.replace(marker.pattern, marker.value(release, { target, appCommit })));
    else for (const match of matches) {
      if (match[1] !== marker.expected(release)) {
        problems.push(`${marker.path} says "${match[1]}", but the app channel is "${release.channel}"; update the docs for this channel`);
      }
    }
  }
  const releaseNotesPath = join(appRoot, RELEASE_NOTES_PATH);
  if (existsSync(releaseNotesPath)) {
    const entries = parseReleaseNotes(readFileSync(releaseNotesPath, "utf8"));
    const changelogHtml = renderChangelog(entries, release.version);
    const releasesDocPath = join(outDir, "src/content/docs/overview/releases.md");
    if (changelogHtml && existsSync(releasesDocPath)) {
      const updated = injectChangelogIntoReleasesPage(readFileSync(releasesDocPath, "utf8"), changelogHtml);
      writeFileSync(releasesDocPath, updated);
      const customCssPath = join(outDir, "src/styles/custom.css");
      if (existsSync(customCssPath)) {
        const css = readFileSync(customCssPath, "utf8");
        if (!css.includes(".release-changelog")) {
          writeFileSync(customCssPath, `${css.trimEnd()}\n${CHANGELOG_CSS}`);
        }
      }
    }
  }

  problems.push(...staleText(outDir, ["src", "public"], release));
  problems.push(...checkExamples(outDir, appRoot));
  if (problems.length) fail(`Docs are not ready for ${release.version}:\n  - ${problems.join("\n  - ")}`);

  const identity = {
    schema: 1,
    target,
    version: release.version,
    label: release.label,
    channel: release.channel,
    appCommit,
    appSurface: surface,
    reviewed: target === "production",
    docsRepository: lock.docs.repository,
    docsCommit: lock.docs.commit,
    preparedAt: now.toISOString(),
  };
  writeFileSync(join(outDir, "public/release.json"), `${JSON.stringify(identity, null, 2)}\n`);
  const headers = join(outDir, "public/_headers");
  let rules = existsSync(headers) ? `${readFileSync(headers, "utf8").trimEnd()}\n\n` : "";
  rules += "/release.json\n  Cache-Control: no-store\n";
  if (target === "staging") {
    rules += "\n/*\n  X-Robots-Tag: noindex, nofollow\n";
    writeFileSync(join(outDir, "public/robots.txt"), "User-agent: *\nDisallow: /\n");
  }
  writeFileSync(headers, rules);
  return identity;
}

/** Checks the built site: the identity file, no stale release text, and analytics policy. */
export function verifyDist(distDir, releasePath, { analyticsHost } = {}) {
  const expected = readJson(releasePath);
  const builtPath = join(distDir, "release.json");
  if (!existsSync(builtPath)) fail("The built site has no release.json");
  if (JSON.stringify(readJson(builtPath)) !== JSON.stringify(expected)) fail("The built release.json differs from the prepared identity");
  const problems = staleText(distDir, ["."], expected);
  const expectedHost = analyticsHost ? httpsUrl("/", analyticsHost).origin : null;
  if (expectedHost && expected.target !== "production") {
    problems.push(`analytics host is only allowed for production builds, not ${expected.target ?? "unknown"}`);
  }
  for (const file of walkText(distDir)) {
    const text = readFileSync(file, "utf8");
    const name = posixRelative(distDir, file);
    if (!expectedHost) {
      if (/phc_[A-Za-z0-9]+|i\.posthog\.com/.test(text)) problems.push(`${name} contains analytics code`);
      continue;
    }
    if (/phc_test_fixture/.test(text)) problems.push(`${name} contains a test analytics fixture key`);
    if (name.endsWith(".html")) {
      for (const match of text.matchAll(/<meta\s+name="tantalar-analytics"\s+content="([^"]+)"/gi)) {
        try {
          const config = JSON.parse(match[1].replaceAll("&quot;", '"').replaceAll("&#34;", '"'));
          if (config.host !== expectedHost) problems.push(`${name} analytics host is ${config.host ?? "none"}, not ${expectedHost}`);
          if (typeof config.key !== "string" || !/^phc_[A-Za-z0-9]+$/.test(config.key) || config.key === "phc_test_fixture") {
            problems.push(`${name} analytics key is missing or invalid`);
          }
        } catch {
          problems.push(`${name} tantalar-analytics meta tag is not valid JSON`);
        }
      }
    }
  }
  if (!existsSync(join(distDir, "index.html")) || !existsSync(join(distDir, "404.html"))) {
    problems.push("index.html or 404.html is missing");
  } else if (expectedHost) {
    const html = readFileSync(join(distDir, "index.html"), "utf8");
    if (!/<meta\s+name="tantalar-analytics"\s+content="([^"]+)"/i.test(html)) {
      problems.push("index.html is missing the tantalar-analytics meta tag");
    }
  }
  if (problems.length) fail(`The built site is not releasable:\n  - ${problems.join("\n  - ")}`);
  return expected;
}

export function compareSemver(a, b) {
  const parse = (v) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v ?? "");
    if (!match) fail(`Invalid version: ${v}`);
    return { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split(".") : [] };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return Math.sign(x.core[i] - y.core[i]);
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q));
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

function accessHeaders(env) {
  const id = env.CF_ACCESS_CLIENT_ID, secret = env.CF_ACCESS_CLIENT_SECRET;
  if (!id && !secret) return {};
  if (!id || !secret) fail("Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither");
  return { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
}

const unresolved = (error) => ["ENOTFOUND", "EAI_NONAME"].includes(error?.cause?.code ?? error?.code);

function httpsUrl(path, origin) {
  const url = new URL(path, origin);
  if (url.protocol !== "https:") fail(`Only https origins are allowed: ${origin}`);
  return url;
}

async function fetchLive(origin, { fetchImpl, env }) {
  const url = httpsUrl(`/release.json?check=${Date.now()}`, origin);
  try {
    return await fetchImpl(url, { redirect: "manual", cache: "no-store", headers: accessHeaders(env), signal: AbortSignal.timeout(20000) });
  } catch (error) {
    if (error instanceof DocsReleaseError) throw error;
    if (unresolved(error)) return { unresolved: true };
    fail(`Could not read ${url.origin}/release.json: ${error?.cause?.code ?? error?.message ?? error}`);
  }
}

async function readIdentity(response, origin) {
  if (response.status !== 200) fail(`${origin}/release.json returned HTTP ${response.status}`);
  let live;
  try { live = await response.json(); } catch (error) { fail(`${origin}/release.json is not JSON (${error.message})`); }
  if (live?.schema !== 1 || typeof live.version !== "string") fail(`${origin}/release.json is not a release identity`);
  return live;
}

/** Refuses to replace live docs that are newer, or the same version from another build. */
export async function guardLive(origin, candidate, { allowMissing = false, fetchImpl = fetch, env = process.env } = {}) {
  const response = await fetchLive(origin, { fetchImpl, env });
  if (response.unresolved || response.status === 404) {
    if (allowMissing) return { live: null, decision: "first deployment" };
    fail(`${origin} has no release identity. Only for the first deployment, set the DOCS_BOOTSTRAP variable to true.`);
  }
  const live = await readIdentity(response, origin);
  if (live.target !== candidate.target) fail(`${origin} serves target ${live.target}, not ${candidate.target}`);
  const order = compareSemver(live.version, candidate.version);
  if (order > 0) fail(`${origin} already serves newer docs for ${live.version}; refusing to deploy ${candidate.version}`);
  if (order === 0 && (live.appCommit !== candidate.appCommit || live.docsCommit !== candidate.docsCommit)) {
    fail(`${origin} serves ${live.version} from app ${live.appCommit} and docs ${live.docsCommit}; refusing a different build of the same version`);
  }
  return { live, decision: order === 0 ? "redeploy of the same release" : "upgrade" };
}

/** Waits until the live site serves exactly the deployed identity. */
export async function verifyLive(origin, expected, { attempts = 10, delayMs = 6000, fetchImpl = fetch, env = process.env } = {}) {
  let last = "no response";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchLive(origin, { fetchImpl, env });
      if (response.unresolved) last = "the host does not resolve";
      else {
        const live = await readIdentity(response, origin);
        if (JSON.stringify(live) === JSON.stringify(expected)) return live;
        last = `live identity is ${live.version}, app ${live.appCommit}, docs ${live.docsCommit}`;
      }
    } catch (error) {
      if (!(error instanceof DocsReleaseError)) throw error;
      last = error.message;
    }
    if (attempt < attempts) await new Promise((done) => setTimeout(done, delayMs));
  }
  fail(`${origin} does not serve the deployed docs: ${last}`);
}

/** Proves that an anonymous visitor cannot read the site, because Cloudflare Access is in front. */
export async function checkAccess(origin, { fetchImpl = fetch } = {}) {
  for (const path of ["/", "/release.json"]) {
    const url = httpsUrl(path, origin);
    let response;
    try {
      response = await fetchImpl(url, { redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(20000) });
    } catch (error) {
      fail(`Could not check access to ${url}: ${error?.cause?.code ?? error?.message ?? error}`);
    }
    const location = response.headers.get("location") ?? "";
    let accessRedirect = false;
    try {
      const login = new URL(location);
      accessRedirect = login.protocol === "https:" && login.hostname.endsWith(".cloudflareaccess.com")
        && login.pathname.startsWith("/cdn-cgi/access/login");
    } catch { /* A missing or malformed redirect cannot prove Access is active. */ }
    if ([301, 302, 303, 307, 308].includes(response.status) && accessRedirect) continue;
    fail(`${url} is not protected by Cloudflare Access (HTTP ${response.status}${location ? ` to ${location}` : ""})`);
  }
  return "protected";
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

async function main(argv) {
  const [command, ...args] = argv;
  const appRoot = resolve(option(args, "--app") ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  switch (command) {
    case "pin": console.log(readLock(appRoot).docs.commit); break;
    case "surface": console.log(surfaceHash(appRoot)); break;
    case "review": console.log(JSON.stringify(recordReview(appRoot, option(args, "--reason"), option(args, "--features-review")), null, 2)); break;
    case "check": {
      const { release, lock } = checkReview(appRoot);
      console.log(`Docs and Features reviews are current for ${release.version} with docs ${lock.docs.commit}`);
      break;
    }
    case "prepare": {
      const docs = option(args, "--docs"), out = option(args, "--out");
      if (!docs || !out) fail("prepare needs --docs and --out");
      const identity = prepare({ appRoot, docsRoot: resolve(docs), outDir: resolve(out), target: option(args, "--target"), appCommit: option(args, "--app-commit") });
      console.log(JSON.stringify(identity));
      break;
    }
    case "verify-dist": {
      const dist = option(args, "--dist"), release = option(args, "--release");
      if (!dist || !release) fail("verify-dist needs --dist and --release");
      const analyticsHost = option(args, "--analytics-host");
      const identity = verifyDist(resolve(dist), resolve(release), { analyticsHost });
      console.log(`Built docs carry ${identity.version}, app ${identity.appCommit}, docs ${identity.docsCommit}`);
      break;
    }
    case "guard-live": case "verify-live": {
      const url = option(args, "--url"), release = option(args, "--release");
      if (!url || !release) fail(`${command} needs --url and --release`);
      const candidate = readJson(resolve(release));
      if (command === "guard-live") {
        const result = await guardLive(url, candidate, { allowMissing: args.includes("--allow-missing") });
        console.log(`Deploy allowed: ${result.decision}`);
      } else {
        await verifyLive(url, candidate);
        console.log(`${url} serves ${candidate.version}, app ${candidate.appCommit}, docs ${candidate.docsCommit}`);
      }
      break;
    }
    case "check-access": {
      const url = option(args, "--url");
      if (!url) fail("check-access needs --url");
      console.log(`${url}: ${await checkAccess(url)}`);
      break;
    }
    default: fail(`Unknown command: ${command ?? ""}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof DocsReleaseError ? `docs-release: ${error.message}` : error);
    process.exitCode = 1;
  });
}
