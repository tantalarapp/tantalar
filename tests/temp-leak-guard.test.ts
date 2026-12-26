import { expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import setup from "./support/temp-leak-guard.js";

it("Vitest workers inherit this run's temporary directory", () => {
  expect(basename(tmpdir())).toMatch(/^tantalar-run-/);
  for (const key of ["TMPDIR", "TEMP", "TMP"]) expect(process.env[key]).toBe(tmpdir());
});

it("isolates parallel runs and restores the parent temporary directory", () => {
  const parent = tmpdir();
  const peer = mkdtempSync(join(parent, "tantalar-peer-"));
  const teardown = setup();
  const run = tmpdir();
  try {
    expect(run).not.toBe(parent);
    expect(dirname(run)).toBe(parent);
    writeFileSync(join(peer, "another-run.txt"), "Not owned by this run");
    teardown();
    expect(existsSync(run)).toBe(false);
    expect(tmpdir()).toBe(parent);
    expect(existsSync(peer)).toBe(true);
  } finally {
    rmSync(peer, { recursive: true, force: true });
    if (existsSync(run) && run !== parent) teardown();
  }
});

it("reports a deliberate leak and removes the run directory even on failure", () => {
  const parent = tmpdir();
  const teardown = setup();
  const run = tmpdir();
  try {
    expect(run).not.toBe(parent);
    const leaked = join(run, "deliberate-leak.txt");
    writeFileSync(leaked, "Leak detection regression");
    expect(teardown).toThrow(leaked);
    expect(existsSync(run)).toBe(false);
    expect(tmpdir()).toBe(parent);
  } finally {
    if (existsSync(run) && run !== parent) {
      rmSync(join(run, "deliberate-leak.txt"), { force: true });
      teardown();
    }
  }
});
