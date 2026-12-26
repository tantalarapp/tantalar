/**
 * A failed read is not an empty document. A plugin that starts empty after a
 * failed read replaces the saved document at its next save.
 */
import { expect, it, vi } from "vitest";
import type { PluginContext, PluginDefinition } from "@tantalar/plugin-sdk";

const loaded = vi.hoisted(() => ({ plugin: undefined as PluginDefinition | undefined }));
vi.mock("@tantalar/plugin-sdk", async importOriginal => ({
  ...await importOriginal<object>(),
  definePlugin: (definition: PluginDefinition) => definition,
  runPlugin: (definition: PluginDefinition) => { loaded.plugin = definition; },
}));

type Handler = (operation: string, payload: Record<string, unknown>) => Promise<unknown>;

const movie = { fileId: "f1", itemKey: "movie-one", title: "One", kind: "movie", libraryId: "lib", container: "mkv", subtitles: [], sizeBytes: 5 };
const restoreCatalog = async (call: Handler) => {
  await call("restore-entries", { reset: true, final: true, entries: [movie] });
  await call("set-viewer", { userId: "u1", libraries: ["lib"] });
};

const cases = [
  {
    name: "serving",
    load: () => import("../plugins/serving/src/plugin.js"),
    save: async (call: Handler) => {
      await restoreCatalog(call);
      await call("set-resume", { userId: "u1", fileId: "f1", positionMs: 300_000, durationMs: 1_000_000 });
    },
    // The kernel restores the catalog at each start. That alone saves the document.
    nextSave: restoreCatalog,
    saved: { resumes: [expect.objectContaining({ userId: "u1", fileId: "f1", positionMs: 300_000 })] },
  },
  {
    name: "movies",
    load: () => import("../plugins/movies/src/plugin.js"),
    save: (call: Handler) => call("add-movie", { title: "One", year: 2001 }),
    nextSave: (call: Handler) => call("add-movie", { title: "Two", year: 2002 }),
    saved: { movies: expect.arrayContaining([expect.objectContaining({ title: "One" })]) },
  },
  {
    name: "series",
    load: () => import("../plugins/series/src/plugin.js"),
    save: (call: Handler) => call("add-series", { name: "One", seasons: 1, episodesPerSeason: 1 }),
    nextSave: (call: Handler) => call("add-series", { name: "Two", seasons: 1, episodesPerSeason: 1 }),
    saved: { shows: expect.arrayContaining([expect.objectContaining({ name: "One" })]) },
  },
  {
    name: "library",
    load: () => import("../plugins/library/src/plugin.js"),
    save: (call: Handler) => call("set-scheme", { name: "one", episodeTemplate: "{series}/{title}", movieTemplate: "{title}" }),
    nextSave: (call: Handler) => call("set-scheme", { name: "two", episodeTemplate: "{series}/{title}", movieTemplate: "{title}" }),
    saved: { schemes: expect.arrayContaining([expect.objectContaining({ name: "one" })]) },
  },
];

it.each(cases)("keeps the saved $name document when the first read fails", async ({ load, save, nextSave, saved }) => {
  const documents = new Map<string, string>();
  let failReads = false;
  const context = {
    config: {},
    emit: async () => undefined,
    log: () => undefined,
    storage: {
      get: async (key: string) => {
        if (failReads) throw new Error("database is locked");
        const doc = documents.get(key);
        return doc === undefined ? null : { doc: JSON.parse(doc), updatedAt: "" };
      },
      put: async (key: string, doc: unknown) => { documents.set(key, JSON.stringify(doc)); },
      delete: async (key: string) => documents.delete(key),
    },
  } as unknown as PluginContext;
  /** Each start is a new process: no state stays in the module. */
  const start = async () => {
    vi.resetModules();
    await load();
    const plugin = loaded.plugin!;
    await plugin.mount!(context);
    return { plugin, call: Object.values(plugin.handlers!)[0] as unknown as Handler };
  };
  const savedDocuments = () => [...documents.values()].map((doc) => JSON.parse(doc) as unknown);

  const first = await start();
  await save(first.call);
  await first.plugin.unmount?.(context);
  expect(savedDocuments()).toContainEqual(expect.objectContaining(saved));

  failReads = true;
  const failed = await start().catch((error: Error) => error);
  if (!(failed instanceof Error)) {
    await nextSave(failed.call);
    await failed.plugin.unmount?.(context);
  }
  expect(savedDocuments()).toContainEqual(expect.objectContaining(saved));
  expect(failed).toEqual(new Error("database is locked"));

  failReads = false;
  const recovered = await start();
  await nextSave(recovered.call);
  await recovered.plugin.unmount?.(context);
  expect(savedDocuments()).toContainEqual(expect.objectContaining(saved));
});

it.each(cases.filter(({ name }) => name !== "serving").map((entry) => ({ ...entry, list: { movies: "movies", series: "shows", library: "items" }[entry.name]! })))(
  "keeps the other records of the saved $name document when one is damaged", async ({ load, save, nextSave, saved, list }) => {
    let document: Record<string, unknown[]> | undefined;
    const log = vi.fn();
    const context = {
      config: {}, emit: async () => undefined, log,
      storage: {
        get: async () => document ? { doc: structuredClone(document), updatedAt: "" } : null,
        put: async (_key: string, doc: unknown) => { document = JSON.parse(JSON.stringify(doc)); },
        delete: async () => true,
      },
    } as unknown as PluginContext;
    const start = async () => {
      vi.resetModules();
      await load();
      await loaded.plugin!.mount!(context);
      return Object.values(loaded.plugin!.handlers!)[0] as unknown as Handler;
    };
    await save(await start());
    expect(document).toMatchObject(saved);
    document![list]!.unshift(null);

    await nextSave(await start());
    expect(document).toMatchObject(saved);
    expect(document![list]).not.toContain(null);
    expect(log).toHaveBeenCalledWith("error", expect.stringContaining("damaged"));
  });

it("starts serving with the default playback policy when the saved one is no longer valid", async () => {
  const resume = { userId: "u1", fileId: "f1", itemKey: "movie-one", positionMs: 300_000, durationMs: 1_000_000, updatedAt: "2026-12-24T00:00:00.000Z" };
  const saved = { entries: [movie], viewers: [{ userId: "u1", libraries: ["lib"] }], resumes: [resume], playbackPolicy: { maxConcurrentTranscodes: -1 } };
  const context = {
    config: {}, emit: async () => undefined, log: () => undefined,
    storage: { get: async () => ({ doc: saved, updatedAt: "" }), put: async () => undefined, delete: async () => true },
  } as unknown as PluginContext;
  vi.resetModules();
  await import("../plugins/serving/src/plugin.js");
  await loaded.plugin!.mount!(context);
  const call = Object.values(loaded.plugin!.handlers!)[0] as unknown as Handler;
  expect(await call("resume-point", { userId: "u1", fileId: "f1" })).toMatchObject({ resumePoint: { positionMs: 300_000 } });
  expect(await call("playback-policy", {})).toMatchObject({ policy: { maxConcurrentTranscodes: 2 } });
  await loaded.plugin!.unmount!(context);
});
