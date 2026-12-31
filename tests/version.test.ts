import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatListenAddress,
  formatStartupBanner,
  getVersionMetadata,
  TANTALAR_RELEASE,
} from "../apps/server/src/version.js";

const root = new URL("../", import.meta.url);

describe("Tantalar release version", () => {
  it("reports exact supplied build metadata and rejects a version mismatch", () => {
    expect(
      getVersionMetadata({
        TANTALAR_BUILD_VERSION: TANTALAR_RELEASE.version,
        TANTALAR_BUILD_COMMIT: "0123456789abcdef",
        TANTALAR_BUILD_DATE: "2026-08-24T19:00:00Z",
      }),
    ).toMatchObject({
      version: TANTALAR_RELEASE.version,
      label: TANTALAR_RELEASE.label,
      build: {
        version: TANTALAR_RELEASE.version,
        commit: "0123456789abcdef",
        builtAt: "2026-08-24T19:00:00Z",
      },
    });
    expect(() => getVersionMetadata({ TANTALAR_BUILD_VERSION: `${TANTALAR_RELEASE.version}-mismatch` })).toThrow(
      "does not match application version",
    );
    expect(
      formatStartupBanner("http://127.0.0.1:8790", {
        TANTALAR_BUILD_VERSION: TANTALAR_RELEASE.version,
        TANTALAR_BUILD_COMMIT: "0123456789abcdef",
      }),
    ).toBe(
      `Tantalar ${TANTALAR_RELEASE.label} (${TANTALAR_RELEASE.version}; 0123456789abcdef) listening on http://127.0.0.1:8790\n`,
    );
    expect(formatListenAddress("http://127.0.0.1:8790", "0.0.0.0")).toBe("http://0.0.0.0:8790");
    expect(formatListenAddress("http://127.0.0.1:8790", "::")).toBe("http://[::]:8790");
    expect(
      formatStartupBanner("http://127.0.0.1:8790", {
        TANTALAR_BUILD_VERSION: TANTALAR_RELEASE.version,
        TANTALAR_BUILD_COMMIT: "0123456789abcdef",
      }, "0.0.0.0"),
    ).toBe(
      `Tantalar ${TANTALAR_RELEASE.label} (${TANTALAR_RELEASE.version}; 0123456789abcdef) listening on http://0.0.0.0:8790\n`,
    );
  });

  it("passes the deterministic repository consistency check", () => {
    expect(
      execFileSync(process.execPath, ["scripts/version.mjs", "check"], {
        cwd: root,
        encoding: "utf8",
      }),
    ).toContain(`${TANTALAR_RELEASE.label} (${TANTALAR_RELEASE.version}, ${TANTALAR_RELEASE.channel})`);
  });

  it("updates every derived release marker through the bump command", () => {
    const fixture = mkdtempSync(join(tmpdir(), "tantalar-version-"));
    const files = [
      "package.json",
      "apps/server/package.json",
      "apps/web/package.json",
      "Dockerfile",
      "docker/compose.sqlite.yml",
      "docker/compose.postgres.yml",
      "README.md",
      "docs/release.md",
      "docs/deploy.md",
      "scripts/version.mjs",
    ];

    try {
      for (const file of files) {
        const target = join(fixture, file);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(new URL(file, root), target);
      }
      // The real notes have no section "Unreleased" directly after a version is set.
      writeFileSync(join(fixture, "docs/release-notes.md"), "# Release notes\n\n## Unreleased\n\n### Changes\n\n- Speed: faster.\n");
      execFileSync(
        process.execPath,
        ["scripts/version.mjs", "set", "0.0.2-alpha.20270101.9", "0.02 alpha.20270101.9", "alpha"],
        { cwd: fixture },
      );
      expect(
        execFileSync(process.execPath, ["scripts/version.mjs", "check"], {
          cwd: fixture,
          encoding: "utf8",
        }),
      ).toContain("0.02 alpha.20270101.9 (0.0.2-alpha.20270101.9, alpha)");
      const text = (file: string) => readFileSync(join(fixture, file), "utf8");
      expect(text("README.md")).toContain("# Tantalar 0.0.2 Alpha\n");
      expect(text("docs/deploy.md")).toContain("Current release: **0.0.2 Alpha** (`0.0.2-alpha.20270101.9`).");
      const headings = () => readFileSync(join(fixture, "docs/release-notes.md"), "utf8").split("\n").filter(line => line.startsWith("## "));
      expect(headings()[0]).toBe("## 0.0.2-alpha.20270101.9 · 0.02 alpha.20270101.9");
      expect(headings()).not.toContain("## Unreleased");
      execFileSync(process.execPath, ["scripts/version.mjs", "set", "0.0.2-alpha.20270101.9", "0.0.2 alpha.20270101.9", "alpha"], { cwd: fixture });
      expect(headings()[0]).toBe("## 0.0.2-alpha.20270101.9 · 0.0.2 alpha.20270101.9");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
