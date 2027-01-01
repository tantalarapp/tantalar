import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error The release script is plain JavaScript without declarations.
import * as docsRelease from "../scripts/docs-release.mjs";

const {
  checkAccess, checkExamples, checkReview, compareSemver, guardLive, injectChangelogIntoReleasesPage,
  parseReleaseNotes, prepare, readLock, recordReview, renderChangelog, surfaceHash, verifyDist, verifyLive,
} = docsRelease;

const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "tantalar-docs-release-")); temporary.push(dir); return dir; };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const commitAll = (root: string) => { git(root, "add", "-A"); git(root, "commit", "-qm", "fixture"); return git(root, "rev-parse", "HEAD"); };
const APP_COMMIT = "a".repeat(40);

const IMAGE = "ghcr.io/tantalarapp/tantalar:${TANTALAR_IMAGE_TAG:?set TANTALAR_IMAGE_TAG}";
function makeDocs(overrides: Record<string, string> = {}) {
  const root = tempDir();
  git(root, "init", "-q");
  const files: Record<string, string> = {
    "package.json": "{}\n",
    "src/content/docs/overview/releases.md": "These docs cover the latest alpha only. The current application version is **0.0.1-alpha.1** (0.0.1 Alpha).\n",
    "src/content/docs/install/docker.md": "Put your version in place of `0.0.1-alpha.1`:\n\n```sh\nexport TANTALAR_IMAGE_TAG=0.0.1-alpha.1\ncurl --fail http://127.0.0.1:8790/healthz\n```\n",
    "src/components/Banner.astro": '<aside class="alpha-banner">Alpha · Latest documentation · Expect changes.</aside>\n',
    "public/examples/compose.sqlite.yml": `services:\n  tantalar:\n    image: ${IMAGE}\n    ports:\n      - "127.0.0.1:8790:8790"\n`,
    ...overrides,
  };
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return { root, commit: commitAll(root) };
}
function makeApp(docsCommit: string, { version = "0.0.2-alpha.1", channel = "alpha" } = {}) {
  const root = tempDir();
  git(root, "init", "-q");
  write(root, "package.json", `${JSON.stringify({ version, tantalarRelease: { label: "0.0.2 Alpha", channel } }, null, 2)}\n`);
  write(root, "Dockerfile", "FROM node:22\nEXPOSE 8790\n");
  write(root, "docker/compose.sqlite.yml", "services:\n  tantalar:\n    image: tantalar:${TANTALAR_IMAGE_TAG:-0.0.2-alpha.1}\n");
  write(root, "apps/server/src/http.ts", 'app.get("/healthz", handler);\n');
  write(root, "docs-site/docs-lock.json", `${JSON.stringify({ docs: { repository: "tantalarapp/tantalar-docs", commit: docsCommit }, review: null }, null, 2)}\n`);
  commitAll(root);
  return root;
}
const FEATURES = "unchanged: The release changes the installer packaging only.";
const REVIEW = "Docs checked against this release; no change needed.";

describe("docs lock and review", () => {
  it("refuses a floating or short docs pin", () => {
    for (const commit of ["main", "534357f", "HEAD"]) {
      const app = makeApp(commit);
      expect(() => readLock(app)).toThrow(/full 40-character docs commit/);
    }
  });

  it("requires a separate Features finding before recording or publishing a review", () => {
    const app = makeApp(makeDocs().commit);
    for (const finding of [undefined, "", "checked the catalogue", "updated: <what changed on Features>", "unchanged: short", "updated:          ",
      "updated: see abc1234", "updated: see " + "a".repeat(40), "updated: source under /example/catalogue"]) {
      expect(() => recordReview(app, REVIEW, finding)).toThrow(/features-review/);
    }
    expect(readLock(app).review).toBeNull();
    recordReview(app, REVIEW, "updated: Documented HDR/DV profiles in 0.1.1-alpha.20261231.1678.");
    const { lock } = checkReview(app);
    delete lock.review.features;
    write(app, "docs-site/docs-lock.json", JSON.stringify(lock));
    expect(() => checkReview(app)).toThrow(/Features/);
  });

  it("needs a review for this exact version, docs commit and source", () => {
    const docs = makeDocs();
    const app = makeApp(docs.commit);
    expect(() => checkReview(app)).toThrow(/Docs review is not current/);
    expect(() => recordReview(app, "ok")).toThrow(/10 or more/);
    recordReview(app, REVIEW, FEATURES);
    expect(checkReview(app).surface).toMatch(/^sha256:[0-9a-f]{64}$/);

    write(app, "apps/server/src/http.ts", 'app.get("/healthz", changed);\n');
    expect(() => checkReview(app)).toThrow(/app surface/);
    recordReview(app, REVIEW, FEATURES);

    const lock = JSON.parse(readFileSync(join(app, "docs-site/docs-lock.json"), "utf8"));
    lock.docs.commit = "b".repeat(40);
    write(app, "docs-site/docs-lock.json", JSON.stringify(lock));
    expect(() => checkReview(app)).toThrow(/review is for docs/);

    const app2 = makeApp(docs.commit);
    recordReview(app2, REVIEW, FEATURES);
    write(app2, "package.json", JSON.stringify({ version: "0.0.2-alpha.2", tantalarRelease: { label: "0.0.2 Alpha", channel: "alpha" } }));
    expect(() => checkReview(app2)).toThrow(/review is for version 0.0.2-alpha.1, not 0.0.2-alpha.2/);
  });

  it("ignores test files and build output in the source hash", () => {
    const docs = makeDocs();
    const app = makeApp(docs.commit);
    const before = surfaceHash(app);
    write(app, "apps/server/src/http.test.ts", "test\n");
    write(app, "apps/web/dist/index.html", "built\n");
    commitAll(app);
    expect(surfaceHash(app)).toBe(before);
  });

  it("gives one hash for a Git checkout and the same tree without Git metadata", () => {
    const app = makeApp(makeDocs().commit);
    write(app, "apps/web/src/untracked.ts", "not committed\n");
    const checkout = surfaceHash(app);
    rmSync(join(app, "apps/web/src/untracked.ts"));
    rmSync(join(app, ".git"), { recursive: true, force: true });
    expect(surfaceHash(app)).toBe(checkout);
  });
});

describe("prepare", () => {
  it("stamps a disposable copy from the pinned commit with a machine-readable identity", () => {
    const docs = makeDocs();
    const app = makeApp(docs.commit);
    recordReview(app, REVIEW, FEATURES);
    write(docs.root, "src/content/docs/install/docker.md", "local edit that must not ship\n");
    const out = join(tempDir(), "site");
    const identity = prepare({ appRoot: app, docsRoot: docs.root, outDir: out, target: "production", appCommit: APP_COMMIT, now: new Date(0) });
    expect(identity).toMatchObject({ schema: 1, target: "production", version: "0.0.2-alpha.1", channel: "alpha", appCommit: APP_COMMIT, docsCommit: docs.commit, reviewed: true });
    expect(identity.appSurface).toBe(surfaceHash(app));
    expect(readFileSync(join(out, "src/content/docs/install/docker.md"), "utf8")).toContain("in place of `0.0.2-alpha.1`:\n\n```sh\nexport TANTALAR_IMAGE_TAG=0.0.2-alpha.1\n");
    expect(readFileSync(join(out, "src/content/docs/overview/releases.md"), "utf8")).toContain("The current application version is **0.0.2-alpha.1**.");
    expect(JSON.parse(readFileSync(join(out, "public/release.json"), "utf8"))).toEqual(identity);
    expect(readFileSync(join(out, "public/_headers"), "utf8")).toContain("/release.json\n  Cache-Control: no-store");
    // The docs checkout is never modified.
    expect(readFileSync(join(docs.root, "src/content/docs/install/docker.md"), "utf8")).toBe("local edit that must not ship\n");
  });

  it("marks staging as an unreleased, unindexed preview without a review", () => {
    const docs = makeDocs();
    const app = makeApp(docs.commit);
    const out = join(tempDir(), "site");
    const identity = prepare({ appRoot: app, docsRoot: docs.root, outDir: out, target: "staging", appCommit: APP_COMMIT });
    expect(identity).toMatchObject({ target: "staging", reviewed: false, appSurface: surfaceHash(app) });
    expect(readFileSync(join(out, "src/content/docs/overview/releases.md"), "utf8")).toContain(`(unreleased preview of app commit ${APP_COMMIT.slice(0, 12)})`);
    expect(readFileSync(join(out, "public/_headers"), "utf8")).toContain("X-Robots-Tag: noindex, nofollow");
    expect(readFileSync(join(out, "public/robots.txt"), "utf8")).toContain("Disallow: /");
  });

  it("fails closed on an unreviewed, unpinned, stale or wrong-channel docs tree", () => {
    const docs = makeDocs();
    const run = (app: string, docsRoot = docs.root, target = "production") =>
      prepare({ appRoot: app, docsRoot, outDir: join(tempDir(), "site"), target, appCommit: APP_COMMIT });

    const unreviewed = makeApp(docs.commit);
    expect(() => run(unreviewed)).toThrow(/Docs review is not current/);
    recordReview(unreviewed, REVIEW, FEATURES);
    write(unreviewed, "apps/server/src/http.ts", 'app.get("/healthz", other);\n');
    expect(() => run(unreviewed)).toThrow(/app surface/);

    const moved = makeApp(docs.commit);
    write(docs.root, "extra.md", "new\n");
    commitAll(docs.root);
    expect(() => run(moved, docs.root, "staging")).toThrow(/not the pinned/);

    const stale = makeDocs({ "src/content/docs/use/upgrade.md": "Upgrade from 0.0.1-alpha.1 or 0.0.1 Alpha first.\n" });
    expect(() => run(makeApp(stale.commit), stale.root, "staging")).toThrow(/names version 0\.0\.1-alpha\.1[\s\S]*names release 0\.0\.1 Alpha/);

    const fresh = makeDocs();
    expect(() => run(makeApp(fresh.commit, { channel: "beta" }), fresh.root, "staging")).toThrow(/says "alpha", but the app channel is "beta"/);

    const unmarked = makeDocs({ "src/content/docs/install/docker.md": "No install command.\n" });
    expect(() => run(makeApp(unmarked.commit), unmarked.root, "staging")).toThrow(/has no stamp marker/);

    expect(() => run(makeApp(fresh.commit), fresh.root, "preview")).toThrow(/--target must be/);
  });

  it("checks examples, local URLs and variables against the app", () => {
    const docs = makeDocs({
      "public/examples/compose.sqlite.yml": "services:\n  tantalar:\n    image: ghcr.io/someone/else:latest\n    ports:\n      - \"127.0.0.1:8790:9999\"\n    environment:\n      TANTALAR_UNKNOWN: 1\n",
      "public/examples/compose.extra.yml": "services: {}\n",
      "src/content/docs/install/check.md": "curl http://127.0.0.1:8790/statusz\nSee https://github.com/tantalarapp/tantalar/blob/main/docs/missing.md\n",
    });
    const app = makeApp(docs.commit);
    const problems = checkExamples(docs.root, app).join("\n");
    expect(problems).toContain("compose.sqlite.yml uses image ghcr.io/someone/else:latest");
    expect(problems).toContain("maps container port 9999");
    expect(problems).toContain("uses TANTALAR_UNKNOWN");
    expect(problems).toContain("compose.extra.yml has no app counterpart");
    expect(problems).toContain("uses /statusz, which the app server does not serve");
    expect(problems).toContain("links to docs/missing.md");
    expect(checkExamples(makeDocs().root, app)).toEqual([]);
  });
});

describe("built site", () => {
  const site = (release: object, files: Record<string, string>) => {
    const dist = tempDir();
    for (const [path, text] of Object.entries({ "index.html": "<h1>Docs</h1>", "404.html": "<h1>404</h1>", ...files })) write(dist, path, text);
    write(dist, "release.json", JSON.stringify(release));
    const releasePath = join(tempDir(), "release.json");
    writeFileSync(releasePath, JSON.stringify(release));
    return { dist, releasePath };
  };
  const release = { schema: 1, version: "0.0.2-alpha.1", label: "0.0.2 Alpha" };

  it("accepts a clean build and refuses stale text, analytics or a changed identity", () => {
    const clean = site(release, {});
    expect(verifyDist(clean.dist, clean.releasePath)).toEqual(release);
    const stale = site(release, { "install/index.html": "tag 0.0.1-alpha.1" });
    expect(() => verifyDist(stale.dist, stale.releasePath)).toThrow(/names version 0\.0\.1-alpha\.1/);
    const dated = { schema: 1, version: "0.1.0-alpha.20261225.1307", label: "0.1.0 alpha.20261225.1307" };
    const names = (text: string) => { const built = site(dated, { "install/index.html": text }); return () => verifyDist(built.dist, built.releasePath); };
    for (const current of ["Tantalar 0.1.0 Alpha", "Tantalar 0.1.0 alpha.20261225.1307."]) expect(names(current)).not.toThrow();
    for (const old of ["0.0.1 Alpha", "0.0.1 alpha.1", "0.1.0 alpha.20261220.1200", "0.1.0 Alpha.20261220.1200", "0.1.0 alpha.20261225.13"]) expect(names(`Tantalar ${old}.`), old).toThrow(/names release/);
    const tracked = site(release, { "_astro/a.js": "init('phc_realKey')" });
    expect(() => verifyDist(tracked.dist, tracked.releasePath)).toThrow(/analytics/);
    const changed = site(release, {});
    writeFileSync(changed.releasePath, JSON.stringify({ ...release, version: "0.0.2-alpha.2" }));
    expect(() => verifyDist(changed.dist, changed.releasePath)).toThrow(/differs/);
  });

  it("validates production analytics when an analytics host is required", () => {
    const prod = { ...release, target: "production" };
    const staging = { ...release, target: "staging" };
    const host = "https://analytics.example.test";
    const meta = (payload: object) => `<meta name="tantalar-analytics" content="${JSON.stringify(payload).replaceAll('"', "&quot;")}"><h1>Docs</h1>`;

    const ok = site(prod, {
      "index.html": meta({ key: "phc_prodSampleKey123", host }),
      "_astro/module.js": "const DEFAULT_HOST='https://i.posthog.com';",
    });
    expect(verifyDist(ok.dist, ok.releasePath, { analyticsHost: host })).toEqual(prod);

    const missing = site(prod, {});
    expect(() => verifyDist(missing.dist, missing.releasePath, { analyticsHost: host })).toThrow(/missing the tantalar-analytics meta tag/);

    const fixture = site(prod, { "index.html": meta({ key: "phc_test_fixture", host }) });
    expect(() => verifyDist(fixture.dist, fixture.releasePath, { analyticsHost: host })).toThrow(/fixture/);

    const wrongHost = site(prod, { "index.html": meta({ key: "phc_prodSampleKey123", host: "https://other.example.test" }) });
    expect(() => verifyDist(wrongHost.dist, wrongHost.releasePath, { analyticsHost: host })).toThrow(/analytics host is/);

    const stagingWithAnalytics = site(staging, { "index.html": meta({ key: "phc_prodSampleKey123", host }) });
    expect(() => verifyDist(stagingWithAnalytics.dist, stagingWithAnalytics.releasePath, { analyticsHost: host })).toThrow(/only allowed for production/);
  });
});

describe("live checks", () => {
  const candidate = { schema: 1, target: "production", version: "0.0.2-alpha.1", appCommit: APP_COMMIT, docsCommit: "d".repeat(40) };
  const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
  const origin = "https://docs.example.test";

  it("orders versions by SemVer precedence", () => {
    expect(compareSemver("0.0.2-alpha.10", "0.0.2-alpha.9")).toBe(1);
    expect(compareSemver("0.0.2-alpha.1", "0.0.2")).toBe(-1);
    expect(compareSemver("0.0.2-beta", "0.0.2-alpha.5")).toBe(1);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
  });

  it("refuses to replace newer docs or another build of the same version", async () => {
    await expect(guardLive(origin, candidate, { fetchImpl: json({ ...candidate, version: "0.0.2-alpha.2" }) })).rejects.toThrow(/newer docs/);
    await expect(guardLive(origin, candidate, { fetchImpl: json({ ...candidate, appCommit: "b".repeat(40) }) })).rejects.toThrow(/different build/);
    await expect(guardLive(origin, candidate, { fetchImpl: json({ ...candidate, target: "staging" }) })).rejects.toThrow(/target staging/);
    await expect(guardLive(origin, candidate, { fetchImpl: json(candidate) })).resolves.toMatchObject({ decision: "redeploy of the same release" });
    await expect(guardLive(origin, candidate, { fetchImpl: json({ ...candidate, version: "0.0.1-alpha.1" }) })).resolves.toMatchObject({ decision: "upgrade" });
  });

  it("fails closed when the live identity is missing, broken or unreachable", async () => {
    const notFound = json({}, 404);
    await expect(guardLive(origin, candidate, { fetchImpl: notFound })).rejects.toThrow(/DOCS_BOOTSTRAP/);
    await expect(guardLive(origin, candidate, { fetchImpl: notFound, allowMissing: true })).resolves.toMatchObject({ decision: "first deployment" });
    const unresolved = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
    await expect(guardLive(origin, candidate, { fetchImpl: unresolved })).rejects.toThrow(/DOCS_BOOTSTRAP/);
    const reset = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); };
    await expect(guardLive(origin, candidate, { fetchImpl: reset, allowMissing: true })).rejects.toThrow(/ECONNRESET/);
    await expect(guardLive(origin, candidate, { fetchImpl: json({}, 500), allowMissing: true })).rejects.toThrow(/HTTP 500/);
    await expect(guardLive(origin, candidate, { fetchImpl: async () => new Response("<html>"), allowMissing: true })).rejects.toThrow(/not JSON/);
    await expect(guardLive(origin, candidate, { fetchImpl: json({ hello: 1 }) })).rejects.toThrow(/not a release identity/);
    await expect(guardLive("http://docs.example.test", candidate, { fetchImpl: json(candidate) })).rejects.toThrow(/Only https/);
  });

  it("verifies the exact live identity after deployment", async () => {
    await expect(verifyLive(origin, candidate, { fetchImpl: json(candidate), attempts: 1 })).resolves.toEqual(candidate);
    await expect(verifyLive(origin, candidate, { fetchImpl: json({ ...candidate, docsCommit: "e".repeat(40) }), attempts: 2, delayMs: 0 }))
      .rejects.toThrow(/does not serve the deployed docs/);
    const headers: Record<string, string>[] = [];
    const capture = async (_url: URL, init: RequestInit) => { headers.push(init.headers as Record<string, string>); return new Response(JSON.stringify(candidate)); };
    await verifyLive(origin, candidate, { fetchImpl: capture, attempts: 1, env: { CF_ACCESS_CLIENT_ID: "id", CF_ACCESS_CLIENT_SECRET: "secret" } });
    expect(headers[0]).toEqual({ "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" });
    await expect(verifyLive(origin, candidate, { fetchImpl: capture, attempts: 1, env: { CF_ACCESS_CLIENT_ID: "id" } })).rejects.toThrow(/both/);
  });

  it("deploys staging only behind Cloudflare Access", async () => {
    const redirect = (location: string) => async () => new Response(null, { status: 302, headers: { location } });
    await expect(checkAccess(origin, { fetchImpl: redirect("https://team.cloudflareaccess.com/cdn-cgi/access/login") })).resolves.toBe("protected");
    await expect(checkAccess(origin, { fetchImpl: async () => new Response(null, { status: 403 }) })).rejects.toThrow(/not protected/);
    await expect(checkAccess(origin, { fetchImpl: async () => new Response("<html>") })).rejects.toThrow(/not protected/);
    await expect(checkAccess(origin, { fetchImpl: redirect("https://evil.example/cloudflareaccess.com") })).rejects.toThrow(/not protected/);
    const unresolved = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
    await expect(checkAccess(origin, { fetchImpl: unresolved })).rejects.toThrow(/ENOTFOUND/);
  });
});

describe("release changelog integration", () => {
  it("parses release notes, extracts valid dates and topics, and skips Unreleased", () => {
    const markdown = [
      "# Release notes",
      "",
      "## Unreleased",
      "",
      "### Changes",
      "",
      "- Draft: must not appear in published docs.",
      "",
      "## 0.1.0-alpha.20261230.1478 · 0.1.0 alpha.20261230.1478",
      "",
      "### Changes",
      "",
      "- Release search: finds titles with accents and",
      "  continues cleanly on the next line.",
      "- Plugin authors: import `PublicAgent` from `@tantalar/plugin-sdk/public-agent`.",
      "",
      "## 0.1.0-alpha.20260230.1000 · 0.1.0 alpha.20260230.1000",
      "",
      "### Changes",
      "",
      "- https://example.test/docs stays intact without splitting the scheme.",
      "",
      "## 1.0.0 · First stable",
      "",
      "### Changes",
      "",
      "- Plain summary without a topic prefix.",
    ].join("\n");

    const entries = parseReleaseNotes(markdown);
    expect(entries).toEqual([
      {
        version: "0.1.0-alpha.20261230.1478",
        label: "0.1.0 alpha.20261230.1478",
        isoDate: "2026-12-30",
        displayDate: "30 Dec 2026",
        changes: [
          { topic: "Release search", text: "Finds titles with accents and continues cleanly on the next line." },
          { topic: "Plugin authors", text: "Import `PublicAgent` from `@tantalar/plugin-sdk/public-agent`." },
        ],
      },
      {
        version: "0.1.0-alpha.20260230.1000",
        label: "0.1.0 alpha.20260230.1000",
        isoDate: null,
        displayDate: null,
        changes: [
          { topic: null, text: "https://example.test/docs stays intact without splitting the scheme." },
        ],
      },
      {
        version: "1.0.0",
        label: "First stable",
        isoDate: null,
        displayDate: null,
        changes: [
          { topic: null, text: "Plain summary without a topic prefix." },
        ],
      },
    ]);
  });

  it("rejects malformed release notes headings, duplicate versions and unknown subsections", () => {
    expect(() => parseReleaseNotes("## bad-heading\n")).toThrow(/## <version> · <label>/);
    expect(() => parseReleaseNotes("## 1.0.0 · 1.0.0\n### Changes\n- A: one.\n## 1.0.0 · 1.0.0\n### Changes\n- B: two.\n")).toThrow(/two sections for 1\.0\.0/);
    expect(() => parseReleaseNotes("## 1.0.0 · 1.0.0\n### Notes\n- A: one.\n")).toThrow(/"Notes" is not known/);
    expect(() => parseReleaseNotes("## 1.0.0 · 1.0.0\nStray paragraph.\n")).toThrow(/is not a point of a list/);
  });

  it("renders structured entries, escapes unsafe HTML, and collapses older releases", () => {
    const entries = parseReleaseNotes([
      "## 0.1.0-alpha.20261230.1478 · 0.1.0 alpha.20261230.1478",
      "### Changes",
      "- Security: blocks <script>alert(1)</script> and keeps `code` plus [guide](/install/update/), [proto](//evil.example/x), and [bad](javascript:alert(1)).",
      "- Desktop: macOS builds keep their brand casing.",
      "## 0.1.0-alpha.20261229.1385 · 0.1.0 alpha.20261229.1385",
      "### Changes",
      "- Updates: live progress.",
      "## 0.1.0-alpha.20261226.1378 · 0.1.0 alpha.20261226.1378",
      "### Changes",
      "- Docker: host service helper.",
      "## 0.1.0-alpha.20261226.1374 · 0.1.0 alpha.20261226.1374",
      "### Changes",
      "- Install: desktop packages.",
    ].join("\n"));

    const html = renderChangelog(entries, "0.1.0-alpha.20261230.1478");
    expect(html).toContain('data-tantalar-changelog="true"');
    expect(html).toContain('class="release-entry release-entry--latest"');
    expect(html).toContain('<span class="release-entry__badge">Latest</span>');
    expect(html).toContain('<time class="release-entry__date" datetime="2026-12-30">30 Dec 2026</time>');
    expect(html).toContain('<span class="release-entry__topic">Security</span>');
    expect(html).toContain(">Blocks &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain(">macOS builds keep their brand casing.<");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain('<a href="/install/update/">guide</a>');
    expect(html).not.toContain('href="//evil.example');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<details class="release-changelog__archive">');
    expect(html).toContain("1 release</span>");

    const shortHtml = renderChangelog(entries.slice(0, 2), "0.1.0-alpha.20261230.1478");
    expect(shortHtml).not.toContain("<details");
  });

  it("renders the full changelog of a release closed below its short list, and nothing for an older release", () => {
    const entries = parseReleaseNotes([
      "## 1.1.0 · 1.1.0",
      "### Changes",
      "- Queue: move downloads.",
      "### Full changelog",
      "#### Downloads & queue",
      "- Codec column: shows <b>HEVC</b> or `AV1`.",
      "- Queue order: stays after a reload.",
      "#### Phones",
      "- Menu: opens faster.",
      "## 1.0.0 · 1.0.0",
      "### Changes",
      "- Install: first version.",
    ].join("\n"));
    expect(entries[0].details.map((entry: { group: string }) => entry.group)).toEqual(["Downloads & queue", "Phones"]);
    expect(entries[1]).not.toHaveProperty("details");

    const html = renderChangelog(entries, "1.1.0");
    // One closed list. An empty line would end the HTML block of the Markdown page.
    expect(html.match(/<details\b[^>]*>/g)).toEqual(['<details class="release-entry__full">']);
    expect(html).toMatch(/<summary class="release-entry__full-summary"><svg.+?<\/svg>Full changelog<\/summary>/);
    expect(html).not.toMatch(/\n\s*\n/);
    expect(html).toContain('<h4 class="release-entry__group">Downloads &amp; queue</h4>');
    expect(html).toContain("Shows &lt;b&gt;HEVC&lt;/b&gt; or <code>AV1</code>.");
    expect(html.indexOf("Move downloads.")).toBeLessThan(html.indexOf("<details"));
    expect(html.indexOf("Opens faster.")).toBeLessThan(html.indexOf("</details>"));
  });

  it("injects the changelog into overview/releases.md and keeps stale-version checks strict outside it", () => {
    const docs = makeDocs({
      "src/styles/custom.css": ":root { --tantalar-lime: #c4f000; }\n",
      "src/content/docs/overview/releases.md": [
        "---",
        "title: Versions and release notes",
        "---",
        "",
        "The current application version is **0.0.1-alpha.1** (0.0.1 Alpha). These docs cover the latest alpha only.",
        "",
        "## See which version you have",
        "",
        "Check Control.",
        "",
        "## See what changed",
        "",
        "Old placeholder.",
        "",
        "## What alpha means",
        "",
        "Make a backup first.",
        "",
      ].join("\n"),
    });
    const app = makeApp(docs.commit, { version: "0.0.2-alpha.20261230.2", channel: "alpha" });
    write(app, "docs/release-notes.md", [
      "# Release notes",
      "",
      "## 0.0.2-alpha.20261230.2 · 0.0.2 alpha.20261230.2",
      "### Changes",
      "- Playback: faster start.",
      "",
      "## 0.0.2-alpha.20261229.1 · 0.0.2 alpha.20261229.1",
      "### Changes",
      "- Install: smaller container.",
    ].join("\n"));
    commitAll(app);
    recordReview(app, REVIEW, FEATURES);

    const out = join(tempDir(), "site");
    const identity = prepare({ appRoot: app, docsRoot: docs.root, outDir: out, target: "production", appCommit: APP_COMMIT, now: new Date(0) });
    const renderedPage = readFileSync(join(out, "src/content/docs/overview/releases.md"), "utf8");
    expect(renderedPage).toContain("The current application version is **0.0.2-alpha.20261230.2**.");
    expect(renderedPage).toContain('data-tantalar-changelog="true"');
    expect(renderedPage).toContain("0.0.2-alpha.20261229.1");
    expect(renderedPage).not.toContain("Old placeholder.");
    expect(renderedPage).toContain("## See which version you have");
    expect(renderedPage.indexOf("## See what changed")).toBeLessThan(renderedPage.indexOf("## See which version you have"));
    expect(readFileSync(join(out, "src/styles/custom.css"), "utf8")).toContain(".release-changelog");

    const dist = tempDir();
    write(dist, "index.html", "<h1>Docs</h1>");
    write(dist, "404.html", "<h1>404</h1>");
    write(dist, "release.json", JSON.stringify(identity));
    const releasePath = join(tempDir(), "release.json");
    writeFileSync(releasePath, JSON.stringify(identity));
    const changelogHtml = renderChangelog(parseReleaseNotes(readFileSync(join(app, "docs/release-notes.md"), "utf8")), identity.version);
    write(dist, "overview/releases/index.html", `<main><p>Current ${identity.version}</p>${changelogHtml}</main>`);
    expect(verifyDist(dist, releasePath)).toEqual(identity);

    // A stale version outside the changelog block on overview/releases must still fail.
    write(dist, "overview/releases/index.html", `<main><p>Stale 0.0.2-alpha.20261229.1</p>${changelogHtml}</main>`);
    expect(() => verifyDist(dist, releasePath)).toThrow(/overview\/releases\/index\.html names version 0\.0\.2-alpha\.20261229\.1/);

    // A changelog marker on any other page must never bypass stale-version checks.
    write(dist, "overview/releases/index.html", `<main><p>Current ${identity.version}</p>${changelogHtml}</main>`);
    write(dist, "install/index.html", `<main>${changelogHtml}</main>`);
    expect(() => verifyDist(dist, releasePath)).toThrow(/install\/index\.html names version 0\.0\.2-alpha\.20261229\.1/);

    // Replacing an existing section preserves surrounding headings.
    expect(injectChangelogIntoReleasesPage("# Title\n\nIntro.\n\n## See which version you have\n\nA.\n", "<section>ok</section>"))
      .toContain("## See what changed\n\nAlso in **Control → System → Updates**");
  });
});

describe("production Worker configuration", () => {
  it("serves static assets only on the docs domain, with no workers.dev or preview URLs", () => {
    const text = readFileSync(new URL("../docs-site/wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const config = JSON.parse(text);
    expect(config).toMatchObject({ name: "tantalar-docs", workers_dev: false, preview_urls: false, assets: { directory: "./site" } });
    expect(config.main).toBeUndefined();
    expect(config.account_id).toBeUndefined();
    expect(config.routes).toEqual([{ pattern: "docs.tantalar.app", custom_domain: true }]);
    expect(config.env).toBeUndefined();
    expect(readLock(new URL("../", import.meta.url).pathname).docs.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});
