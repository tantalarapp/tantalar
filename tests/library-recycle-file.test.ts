import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFileSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, PluginDefinition } from "@tantalar/plugin-sdk";

const captured = vi.hoisted(() => ({ plugin: null as PluginDefinition | null }));
vi.mock("@tantalar/plugin-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@tantalar/plugin-sdk")>(),
  runPlugin: (plugin: PluginDefinition) => { captured.plugin = plugin; },
}));
/** The recycle folder is on another disk, so rename(2) fails. `change` runs at the start of the copy. */
const otherDisk = vi.hoisted(() => ({ on: false, change: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const renameSync: typeof fs.renameSync = (from, to) => {
    if (otherDisk.on && String(from).includes(".tantalar-recycle") !== String(to).includes(".tantalar-recycle")) {
      otherDisk.change?.();
      throw Object.assign(new Error("EXDEV: cross-device link not permitted, rename"), { code: "EXDEV" });
    }
    fs.renameSync(from, to);
  };
  return { ...fs, renameSync, default: { ...fs, renameSync } };
});
let root: string, extra: string, keep: string;
let context: PluginContext;
let invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>;
const fingerprint = async (path: string) => { const s = await lstat(path, { bigint: true }); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`; };

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(join(tmpdir(), "tantalar-recycle-file-"));
  extra = join(root, "extra.mkv");
  keep = join(root, "keep.mkv");
  await writeFile(extra, "extra bytes");
  await writeFile(keep, "kept bytes");
  await import("../plugins/library/src/plugin.js");
  context = { pluginId: "dev.tantalar.plugin.library", config: { importRoots: [root], sourceRoots: [root] },
    emit: vi.fn(), invoke: vi.fn(), introspectApiKey: vi.fn(), log: vi.fn(),
    storage: { get: vi.fn().mockResolvedValue(null), put: vi.fn().mockResolvedValue(undefined), delete: vi.fn() } };
  await captured.plugin!.mount(context);
  invoke = captured.plugin!.handlers!["dev.tantalar.capability.importer"]!;
  await invoke("register-existing", { itemKey: "movie", versionId: "default", path: keep, quality: "720p" });
  await invoke("register-existing", { itemKey: "movie", versionId: "default", path: extra, quality: "720p" });
});
afterEach(async () => {
  Object.assign(otherDisk, { on: false, change: undefined });
  await captured.plugin?.unmount(context);
  await rm(root, { recursive: true, force: true });
});

it("moves the reviewed file into the bin and forgets its library record", async () => {
  const result = await invoke("recycle-file", { root, path: extra, fingerprint: await fingerprint(extra), keepPath: keep, keepFingerprint: await fingerprint(keep) }) as { entryId: string };
  expect(await readFile(join(root, ".tantalar-recycle", result.entryId, "file"), "utf8")).toBe("extra bytes");
  await expect(lstat(extra)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await invoke("library", {})).toEqual({ items: [expect.objectContaining({ path: keep })] });
});

it("keeps both files when the kept file changed or names the same file", async () => {
  const reviewed = await fingerprint(keep);
  await writeFile(keep, "other bytes");
  await expect(invoke("recycle-file", { root, path: extra, fingerprint: await fingerprint(extra), keepPath: keep, keepFingerprint: reviewed })).rejects.toThrow(/changed since preview/);
  await expect(invoke("recycle-file", { root, path: extra, fingerprint: await fingerprint(extra), keepPath: extra, keepFingerprint: await fingerprint(extra) })).rejects.toThrow(/same file/);
  expect(await readFile(extra, "utf8")).toBe("extra bytes");
  expect(await readdir(root)).not.toContain(".tantalar-recycle");
});

it("moves the file back when the library state cannot be saved", async () => {
  vi.mocked(context.storage.put).mockRejectedValueOnce(new Error("disk full"));
  await expect(invoke("recycle-file", { root, path: extra, fingerprint: await fingerprint(extra), keepPath: keep, keepFingerprint: await fingerprint(keep) })).rejects.toThrow(/disk full/);
  expect(await readFile(extra, "utf8")).toBe("extra bytes");
  expect(await readdir(join(root, ".tantalar-recycle"))).toEqual([]);
  // The latest record of the version is the extra file again.
  expect(await invoke("library", {})).toEqual({ items: [expect.objectContaining({ path: extra })] });
});

describe("recycle folder on another disk", () => {
  const recycle = async () => invoke("recycle-file", { root, path: extra, fingerprint: await fingerprint(extra), keepPath: keep, keepFingerprint: await fingerprint(keep) }) as Promise<{ entryId: string }>;
  const bin = () => readdir(join(root, ".tantalar-recycle"));
  beforeEach(() => { otherDisk.on = true; });

  it("moves the reviewed file into the bin and forgets its library record", async () => {
    const { entryId } = await recycle();
    expect(await readdir(join(root, ".tantalar-recycle", entryId))).toEqual(["entry.json", "file"]);
    expect(await readFile(join(root, ".tantalar-recycle", entryId, "file"), "utf8")).toBe("extra bytes");
    await expect(lstat(extra)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await invoke("library", {})).toEqual({ items: [expect.objectContaining({ path: keep })] });
  });

  it.each([{ changed: "kept" }, { changed: "reviewed" }])("keeps both files when the $changed file changes during the copy", async ({ changed }) => {
    const path = changed === "kept" ? keep : extra;
    otherDisk.change = () => appendFileSync(path, " and more");
    await expect(recycle()).rejects.toThrow(/changed since preview/);
    expect(await readFile(extra, "utf8")).toMatch(/^extra bytes/);
    expect(await readFile(keep, "utf8")).toMatch(/^kept bytes/);
    expect(await bin()).toEqual([]);
  });

  it("keeps the file when the library state cannot be saved", async () => {
    vi.mocked(context.storage.put).mockRejectedValueOnce(new Error("disk full"));
    await expect(recycle()).rejects.toThrow(/disk full/);
    expect(await readFile(extra, "utf8")).toBe("extra bytes");
    expect(await bin()).toEqual([]);
    expect(await invoke("library", {})).toEqual({ items: [expect.objectContaining({ path: extra })] });
  });
});
