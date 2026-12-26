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
