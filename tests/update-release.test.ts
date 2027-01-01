/** scripts/update-feed.mjs: the notes and the signature of a release. */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";
import { readRelease } from "../apps/server/src/update-feed.js";
import { TANTALAR_RELEASE } from "../apps/server/src/version.js";
// @ts-expect-error The script has no types.
import { describeFiles, makeFeed, notesFor, parseNotes, signingKey, verifyFeed } from "../scripts/update-feed.mjs";
// @ts-expect-error The script has no types.
import { checkSection, readSections, releaseBody } from "../scripts/release-notes.mjs";

const root = new URL("../", import.meta.url);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keys = { test: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const markdown = `# Release notes

- A rule for writers.

## Unreleased

### Changes

- Not for this release.

## 1.1.0 · 1.1

### Changes

- **Scans:** see [the guide](https://example.org/guide), or run \`scan\`
  again.

## 1.0.0 · 1.0

### Changes

- First version.
`;
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "tantalar-update-release-"));
  writeFileSync(join(folder, "Tantalar-mac.dmg"), "mac");
  writeFileSync(join(folder, "SHA256SUMS"), "sums");
});
afterAll(cleanupTempDirectories);

describe("release notes", () => {
  it("gives this version and the older ones as plain text, without the unreleased points", () => {
    expect(notesFor(markdown, "1.1.0")).toEqual([
      { version: "1.1.0", label: "1.1", changes: ["Scans: see the guide (https://example.org/guide), or run scan again."] },
      { version: "1.0.0", label: "1.0", changes: ["First version."] },
    ]);
    expect(notesFor(markdown, "1.0.0")).toHaveLength(1);
  });
  it("keeps at most 20 older versions", () => {
    const many = Array.from({ length: 30 }, (_, i) => `## 1.0.${30 - i} · v${30 - i}\n### Changes\n- Point.\n`).join("\n");
    expect(notesFor(many, "1.0.29").map((entry: { version: string }) => entry.version)).toEqual(Array.from({ length: 21 }, (_, i) => `1.0.${29 - i}`));
  });
  it.each([
    ["a version without a section", markdown, "1.2.0", "no section for 1.2.0"],
    ["an empty section", "## 1.2.0 · 1.2\n\n### Changes\n", "1.2.0", "no \"Changes\" for 1.2.0"],
    ["a wrong heading", "## 1.2.0\n", "1.2.0", "write \"## 1.2.0\""],
    ["an unknown list", "## 1.2.0 · 1.2\n### Fixes\n- One.\n", "1.2.0", "\"Fixes\" is not known"],
    ["text outside a point", "## 1.2.0 · 1.2\n### Changes\nOne.\n", "1.2.0", "is not a point"],
    ["a point outside a list", "## 1.2.0 · 1.2\n- Warning: one.\n### Changes\n- One.\n", "1.2.0", "is not a point"],
    ["two sections of one version", "## 1.2.0 · 1.2\n### Changes\n- One.\n## 1.2.0 · 1.2\n### Changes\n- Two.\n", "1.2.0", "two sections for 1.2.0"],
  ])("stops the release for %s", (_name, text, version, reason) => expect(() => notesFor(text, version)).toThrow(reason));
  it("reads the notes of this repository", () => {
    const text = readFileSync(new URL("docs/release-notes.md", root), "utf8");
    // The next release gets these points. This is the same change as in version.mjs.
    const [next] = parseNotes(text.replace("## Unreleased", "## 9.9.9 · Next"));
    expect(next.changes.length).toBeGreaterThan(0);
    for (const point of next.changes) expect(point).not.toMatch(/\*\*|`|\]\(/);
  });
});

describe("full changelog", () => {
  const point = "Queue order: Drag a download to a new place.";
  const notes = (details = `#### Downloads\n\n- ${point}\n- Codec: Shows \`AV1\`.\n\n#### Phones\n\n- Menu: Opens faster.\n`, changes = "- Downloads: Move them.") =>
    `## 1.2.0 · 1.2\n\n### Changes\n\n${changes}\n\n### Full changelog\n\n${details}\n${markdown.slice(markdown.indexOf("## 1.1.0"))}`;
  const section = (text: string) => readSections(text)[0];

  it("is part of the notes of a version, and older versions stay without one", () => {
    const [next, older] = notesFor(notes(), "1.2.0");
    expect(next).toEqual({ version: "1.2.0", label: "1.2", changes: ["Downloads: Move them."], details: [
      { group: "Downloads", changes: [point, "Codec: Shows AV1."] }, { group: "Phones", changes: ["Menu: Opens faster."] },
    ] });
    expect(older).not.toHaveProperty("details");
  });
  it("is closed below the short list in the text of the GitHub release", () => {
    expect(releaseBody(section(notes()))).toBe(`### Changes

- Downloads: Move them.

<details>
<summary>Full changelog</summary>

#### Downloads

- ${point}
- Codec: Shows \`AV1\`.

#### Phones

- Menu: Opens faster.

</details>
`);
    // An older release keeps the text that it had.
    expect(releaseBody(readSections(markdown)[1])).toBe("### Changes\n\n- First version.\n");
  });
  it("leaves the short list to a reader that knows only the list Changes", () => {
    // tantalar.app reads the release text in this way.
    const list = releaseBody(section(notes())).split(/^### Changes\s*$/m)[1]!.split(/^#/m)[0]!;
    expect([...list.matchAll(/^- (.+?)\s*$/gm)].map(([, text]) => text)).toEqual(["Downloads: Move them."]);
  });
  it.each([
    ["no full changelog", markdown.slice(markdown.indexOf("## 1.1.0")), 'no "Full changelog"'],
    ["more than 6 short points", notes(undefined, Array.from({ length: 7 }, (_, i) => `- Topic ${i}: Text.`).join("\n")), "7 points"],
    ["a point without a topic", notes("#### Downloads\n- Faster.\n"), "does not start with a topic"],
    ["a topic two times", notes("#### Downloads\n- Speed: One.\n- Speed: Two.\n"), "is there two times"],
    ["an empty group", notes("#### Downloads\n#### Phones\n- Menu: Faster.\n"), 'group "Downloads" is empty'],
    ["a bare host", notes("#### Downloads\n- Speed: Use server.example.org.\n"), "has a link"],
    ["a link", notes("#### Downloads\n- Speed: See [this](https://example.org).\n"), "has a link"],
    ["a tag that closes the list", notes("#### Downloads\n- Speed: Faster.</details>\n"), "has an HTML tag"],
    ["a name that GitHub notifies", notes("#### Downloads\n- Speed: Thanks to @someone.\n"), "has an @ name"],
    ["an issue number", notes("#### Downloads\n- Speed: Solves #12.\n"), "has an issue number"],
    ["an issue of another repository", notes("#### Downloads\n- Speed: Solves someone/thing#12.\n"), "has an issue number"],
    ["a short IPv6 address", notes("#### Downloads\n- Speed: From 2001:db8::1.\n"), "has a network address"],
    ["too many points for an installed copy", notes(`#### Downloads\n${Array.from({ length: 201 }, (_, n) => `- Topic ${n}: Faster.\n`).join("")}`), "more than 200 points"],
    ["a point that is too long for an installed copy", notes(`#### Downloads\n- Speed: ${"x".repeat(4_000)}\n`), "longer than 4000 characters"],
    ["a commit", notes("#### Downloads\n- Speed: Since 1a2b3c4d.\n"), "has a commit ID"],
    ["an address", notes("#### Downloads\n- Speed: From 192.0.2.10.\n"), "has a network address"],
    ["a path", notes("#### Downloads\n- Speed: Reads /data/films now.\n"), "has a file path"],
  ])("stops a release with %s", (_name, text, reason) => expect(() => checkSection(section(text))).toThrow(reason));
  it("accepts ordinary words with numbers and signs", () => {
    expect(() => checkSection(section(notes("#### Movies and series\n- Filters: Show 1080p and 2160p, HDR10+ or a 50/50 mix, from 20261231.\n- API keys: Import from `@tantalar/plugin-sdk`.\n")))).not.toThrow();
  });
  it.each([
    ["text before the first group", "#### Downloads", "- Speed: Faster.\n"],
    ["two groups with one name", "two groups", "#### A\n- One: 1.\n#### A\n- Two: 2.\n"],
  ])("refuses %s", (_name, _hint, details) => expect(() => readSections(notes(details))).toThrow(/is not a point|two groups/));
  it("leaves the full changelog of the oldest versions out of a release file that gets too large", () => {
    const long = Array.from({ length: 15 }, (_, i) => ({ version: `1.0.${15 - i}`, label: "v", changes: ["Short: Stays."], details: [{ group: "All", changes: Array.from({ length: 100 }, (_, n) => `Topic ${n}: ${"x".repeat(300)}`) }] }));
    const feed = makeFeed({ release: { format: 1, version: "1.0.15", label: "v", publishedAt: "2027-01-02T03:04:05Z", notes: long, files: {} }, ...signingKey(pem, keys), keys });
    expect(Buffer.byteLength(feed)).toBeLessThanOrEqual(256 * 1024);
    const read = readRelease(feed, keys).notes;
    expect(read.map(entry => entry.changes)).toEqual(long.map(entry => entry.changes));
    const kept = read.map(entry => Boolean(entry.details));
    expect(kept[0]).toBe(true);
    expect(kept.at(-1)).toBe(false);
    expect(kept).toEqual([...kept].sort().reverse());
  });
  it("refuses a damaged full changelog, as an installed copy does", () => {
    const release = { format: 1, version: "1.0.0", label: "v", publishedAt: "2027-01-02T03:04:05Z", notes: [{ version: "1.0.0", label: "v", changes: ["One."], details: [{ group: "All", changes: "One." }] }], files: {} };
    expect(() => makeFeed({ release, ...signingKey(pem, keys), keys })).toThrow("damaged");
  });
});

describe("signature", () => {
  const release = async () => ({ format: 1, version: "1.1.0", label: "1.1", publishedAt: "2027-01-02T03:04:05Z", notes: notesFor(markdown, "1.1.0"), files: await describeFiles(folder) });

  it("makes a file that an installed copy accepts, with a key in PEM or base64", async () => {
    for (const text of [pem, privateKey.export({ type: "pkcs8", format: "der" }).toString("base64")]) {
      const feed = makeFeed({ release: await release(), ...signingKey(text, keys), keys });
      expect(readRelease(feed, keys)).toEqual(await release());
      expect(JSON.parse(feed).keyId).toBe("test");
    }
    expect((await release()).files["Tantalar-mac.dmg"]).toEqual({ size: 3, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
  it("finds a changed, a missing and an unsigned file, and another version", async () => {
    writeFileSync(join(folder, "update.json"), makeFeed({ release: await release(), ...signingKey(pem, keys), keys }));
    await expect(verifyFeed(folder, "1.1.0", keys)).resolves.toMatchObject({ version: "1.1.0" });
    await expect(verifyFeed(folder, "1.1.1", keys)).rejects.toThrow("is for 1.1.0");
    writeFileSync(join(folder, "extra.txt"), "new");
    await expect(verifyFeed(folder, "1.1.0", keys)).rejects.toThrow("extra.txt is not the file");
    writeFileSync(join(folder, "Tantalar-mac.dmg"), "cam");
    await expect(verifyFeed(folder, "1.1.0", keys)).rejects.toThrow("Tantalar-mac.dmg is not the file");
  });
  it("refuses a value that installed copies cannot read", async () => {
    expect(() => makeFeed({ release: { format: 2 }, ...signingKey(pem, keys), keys })).toThrow("damaged");
  });
});

describe("command", () => {
  const run = (args: string[], key?: string) => {
    const result = spawnSync(process.execPath, ["scripts/update-feed.mjs", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...(key === undefined ? {} : { TEST_KEY: key }) } });
    return { code: result.status, text: result.stdout + result.stderr };
  };
  it("stops for a key that installed copies do not know, and never prints it", () => {
    for (const key of [undefined, "", "not a key", pem]) {
      const { code, text } = run([folder, "--key-env", "TEST_KEY"], key);
      expect(code).toBe(1);
      // The notes of the present version stop it first until the release has a section.
      expect(text).toMatch(new RegExp(`signing key|release-notes.md has no section for ${TANTALAR_RELEASE.version}`));
      if (key) expect(text).not.toContain(key);
    }
    expect(existsSync(join(folder, "update.json"))).toBe(false);
    expect(() => signingKey(pem)).toThrow("does not belong to a key in RELEASE_KEYS");
    expect(() => signingKey("")).toThrow("missing or not readable");
  });
  it("explains a wrong call", () => expect(run([]).text).toContain("Usage"));
});
