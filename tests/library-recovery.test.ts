import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { link, symlink, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext, PluginDefinition } from "@tantalar/plugin-sdk";

const captured = vi.hoisted(() => ({ plugin: null as PluginDefinition | null }));
vi.mock("@tantalar/plugin-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@tantalar/plugin-sdk")>(),
  runPlugin: (plugin: PluginDefinition) => { captured.plugin = plugin; },
}));
let root: string, source: string, destination: string, fingerprint: string;
let context: PluginContext;
let invoke: (operation: string, payload: Record<string, unknown>) => Promise<unknown>;

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(join(tmpdir(), "tantalar-library-recovery-"));
  source = join(root, "source.mkv");
  destination = join(root, "target.mkv");
  await writeFile(source, "unchanged bytes");
  const stat = await lstat(source);
  fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  await import("../plugins/library/src/plugin.js");
  context = { pluginId: "dev.tantalar.plugin.library", config: { importRoots: [root], sourceRoots: [root] },
    emit: vi.fn(), invoke: vi.fn(), introspectApiKey: vi.fn(), log: vi.fn(),
    storage: { get: vi.fn().mockResolvedValue(null), put: vi.fn().mockResolvedValue(undefined), delete: vi.fn() } };
  await captured.plugin!.mount(context);
  invoke = captured.plugin!.handlers!["dev.tantalar.capability.importer"]!;
  await invoke("register-existing", { itemKey: "movie", versionId: "default", path: source, quality: "720p" });
  vi.mocked(context.storage.put).mockClear();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await captured.plugin?.unmount(context);
  await rm(root, { recursive: true, force: true });
});
function recovery(operation: "rename-file" | "set-file-version", waitMs: number) {
  return invoke(operation, { recovery: true, waitMs, root, source, destination, fingerprint, path: source, versionId: "target" });
}
async function expectUnchanged() {
  expect(await readFile(source, "utf8")).toBe("unchanged bytes");
  await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await invoke("library", {})).toMatchObject({ items: [expect.objectContaining({ path: source, versionId: "default" })] });
}

it("never unlinks a source when two paths name the same directory entry", async () => {
  // A directory alias exercises the same identity check as a case-insensitive folder.
  await symlink(root, join(root, "alias"), "dir");
  await link(source, join(root, "unrelated-link.mkv"));
  const alias = join(root, "alias", "source.mkv");
  await expect(invoke("rename-file", { root, source: alias, destination: source, fingerprint })).rejects.toThrow(/same directory entry/);
  await expectUnchanged();
});

it("finishes an interrupted move with two distinct hard links", async () => {
  await link(source, destination);
  await invoke("rename-file", { root, source, destination, fingerprint });
  await expect(lstat(source)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(destination, "utf8")).toBe("unchanged bytes");
});

describe("library recovery start deadline", () => {
  it.each(["rename-file", "set-file-version"] as const)("refuses an expired %s before mutation or persistence", async operation => {
    expect(await recovery(operation, 0)).toEqual({ busy: true });
    expect(context.storage.put).not.toHaveBeenCalled();
    await expectUnchanged();
  });

  it.each(["rename-file", "set-file-version"] as const)("does not run %s when waiting ends after the deadline", async operation => {
    let release!: () => void;
    vi.mocked(context.storage.put).mockImplementationOnce(() => new Promise<void>(done => { release = done; }));
    const active = invoke("set-file-version", { path: join(root, "unrelated.mkv"), versionId: "other" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    vi.useFakeTimers();
    const waiting = recovery(operation, 80);
    await vi.advanceTimersByTimeAsync(100);
    release();
    await active;
    await vi.advanceTimersByTimeAsync(50);
    expect(await waiting).toEqual({ busy: true });
    expect(context.storage.put).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await expectUnchanged();
  });

  it.each(["rename-file", "set-file-version"] as const)("keeps the %s wait bounded after a backward wall-clock step", async operation => {
    let release!: () => void;
    vi.mocked(context.storage.put).mockImplementationOnce(() => new Promise<void>(done => { release = done; }));
    const active = invoke("set-file-version", { path: join(root, "unrelated.mkv"), versionId: "other" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    vi.useFakeTimers();
    const waiting = recovery(operation, 80);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(100);
    release();
    await active;
    await vi.advanceTimersByTimeAsync(50);
    expect(await waiting).toEqual({ busy: true });
    expect(context.storage.put).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await expectUnchanged();
  });

  it.each(["rename-file", "set-file-version"] as const)("caps a caller's %s wait budget at the recovery limit", async operation => {
    let release!: () => void;
    vi.mocked(context.storage.put).mockImplementationOnce(() => new Promise<void>(done => { release = done; }));
    const active = invoke("set-file-version", { path: join(root, "unrelated.mkv"), versionId: "other" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    vi.useFakeTimers();
    const waiting = recovery(operation, 600_000);
    await vi.advanceTimersByTimeAsync(2_100);
    release();
    await active;
    await vi.advanceTimersByTimeAsync(50);
    expect(await waiting).toEqual({ busy: true });
    expect(context.storage.put).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await expectUnchanged();
  });

  it.each(["rename-file", "set-file-version"] as const)("does not start a late %s mutation or its slow persist after queue admission", async operation => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    let release!: () => void;
    vi.mocked(context.storage.put).mockReturnValue(new Promise<void>(done => { release = done; }));
    const queued = recovery(operation, 80);
    clock.mockReturnValue(81);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(context.storage.put).not.toHaveBeenCalled();
      await expect(queued).resolves.toEqual({ busy: true });
    } finally { release(); await queued; }
    vi.useRealTimers();
    await expectUnchanged();
  });
});
