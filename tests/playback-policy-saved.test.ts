/**
 * A bitrate ceiling limits direct play only when an administrator changed that
 * ceiling. An update, or a save of another setting, keeps direct play.
 */
import { expect, it, vi } from "vitest";
import type { PluginContext, PluginDefinition } from "@tantalar/plugin-sdk";

const loaded = vi.hoisted(() => ({ plugin: undefined as PluginDefinition | undefined }));
vi.mock("@tantalar/plugin-sdk", async importOriginal => ({
  ...await importOriginal<object>(),
  definePlugin: (definition: PluginDefinition) => definition,
  runPlugin: (definition: PluginDefinition) => { loaded.plugin = definition; },
}));

type Handler = (operation: string, payload: Record<string, unknown>) => Promise<any>;
const DEFAULTS = {
  preferDirectPlay: true, localBitrateKbps: 40_000, remoteBitrateKbps: 8_000, maxConcurrentTranscodes: 2, hardwareAcceleration: "auto",
  defaultAudioLanguage: "und", defaultSubtitleLanguage: "und", subtitleMode: "manual", transcodeCacheMaxBytes: 10 * 1024 ** 3, idleTimeoutMs: 60_000,
};
const film = { fileId: "large", itemKey: "movie-large", title: "Large", kind: "movie", libraryId: "lib", container: "mp4", videoCodec: "h264", audioCodec: "aac",
  subtitles: [], sizeBytes: 5, height: 1080, bitrateKbps: 25_000 };

/** Each start is a new process: no state stays in the module, only the saved document. */
async function install(document?: object) {
  let saved = document ? JSON.stringify(document) : undefined;
  const context = { config: {}, emit: async () => undefined, log: () => undefined, storage: {
    get: async () => saved === undefined ? null : { doc: JSON.parse(saved), updatedAt: "" },
    put: async (_key: string, doc: unknown) => { saved = JSON.stringify(doc); },
    delete: async () => true,
  } } as unknown as PluginContext;
  const run = async <T>(use: (call: Handler) => Promise<T>) => {
    vi.resetModules();
    await import("../plugins/serving/src/plugin.js");
    const plugin = loaded.plugin!;
    await plugin.mount!(context);
    try { return await use(Object.values(plugin.handlers!)[0] as unknown as Handler); }
    finally { await plugin.unmount!(context); }
  };
  const mode = (network = "remote") => run(async call => (await call("preview-decision", {
    fileId: "large", network, capabilities: { canPlayContainers: ["mp4"], canPlayVideo: ["h264"], canPlayAudio: ["aac"] },
  })).mode);
  return { run, mode };
}

it("plays a large file directly on an install that never saved the policy, also after a restart", async () => {
  const { run, mode } = await install();
  await run(call => call("register-entry", film));
  expect(await mode()).toBe("direct");
  expect(await mode()).toBe("direct");
});

it("plays a large file directly after an update of an install with the default policy", async () => {
  expect(await (await install({ entries: [film], playbackPolicy: DEFAULTS })).mode()).toBe("direct");
});

it("applies the ceiling after an update of an install whose administrator changed the ceiling", async () => {
  expect(await (await install({ entries: [film], playbackPolicy: { ...DEFAULTS, remoteBitrateKbps: 6_000 } })).mode()).toBe("hls");
});

it("keeps direct play after a save of another setting", async () => {
  const { run, mode } = await install({ entries: [{ ...film, bitrateKbps: 60_000 }], playbackPolicy: DEFAULTS });
  await run(call => call("set-playback-policy", { ...DEFAULTS, defaultAudioLanguage: "eng" }));
  expect([await mode("local"), await mode("remote")]).toEqual(["direct", "direct"]);
});

it("limits direct play only with the ceiling that the administrator changed, also after a restart", async () => {
  const { run, mode } = await install({ entries: [{ ...film, bitrateKbps: 60_000 }], playbackPolicy: { ...DEFAULTS, defaultAudioLanguage: "eng" } });
  await run(call => call("set-playback-policy", { ...DEFAULTS, remoteBitrateKbps: 12_000 }));
  expect([await mode("local"), await mode("remote")]).toEqual(["direct", "hls"]);
  // The mark stays when the administrator goes back to the first value.
  await run(call => call("set-playback-policy", DEFAULTS));
  expect([await mode("local"), await mode("remote")]).toEqual(["direct", "hls"]);
});
