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
//   node scripts/docs-release.mjs review --reason "<what the docs review found>"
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

export const LOCK_PATH = "docs-site/docs-lock.json";
export const DOCS_REPOSITORY = "tantalarapp/tantalar-docs";
export const IMAGE_REPOSITORY = "ghcr.io/tantalarapp/tantalar";
export const TARGETS = ["production", "staging"];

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
  if (problems.length) {
    fail(`Docs review is not current: ${problems.join("; ")}. Review the docs against this release, then run: node scripts/docs-release.mjs review --reason "<finding>"`);
  }
  return { release, lock, surface };
}

export function recordReview(appRoot, reason) {
  if (typeof reason !== "string" || reason.trim().length < 10) fail("Give --reason with 10 or more characters");
  const lock = readLock(appRoot);
  const release = appRelease(appRoot);
  lock.review = { version: release.version, docsCommit: lock.docs.commit, appSurface: surfaceHash(appRoot), reason: reason.trim() };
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

function staleText(root, dirs, release) {
  const problems = [];
  // The guides can name this release, or only its line: "0.1.0 Alpha" for 0.1.0 alpha.20261225.1307.
  const label = release.label.toLowerCase(), labels = [label, label.replace(/( [a-z]+)[.\d]+$/, "$1")];
  for (const dir of dirs) {
    if (!existsSync(join(root, dir))) continue;
    for (const file of walkText(join(root, dir))) {
      const text = readFileSync(file, "utf8");
      const name = posixRelative(root, file);
      for (const match of text.matchAll(VERSION_TEXT)) if (match[0] !== release.version) problems.push(`${name} names version ${match[0]}`);
      for (const match of text.matchAll(LABEL_TEXT)) if (!labels.includes(match[0].toLowerCase())) problems.push(`${name} names release ${match[0]}`);
    }
  }
  return problems;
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
    case "review": console.log(JSON.stringify(recordReview(appRoot, option(args, "--reason")), null, 2)); break;
    case "check": {
      const { release, lock } = checkReview(appRoot);
      console.log(`Docs review is current for ${release.version} with docs ${lock.docs.commit}`);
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
