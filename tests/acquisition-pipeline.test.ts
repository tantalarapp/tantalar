/**
 * Download clients (fixture + qBittorrent/SABnzbd adapters),
 * release-comparison engine, grab-decision pipeline with event tracing,
 * private-tracker announce safety + seed goals, and the VPN kill switch.
 * No real trackers, usenet providers, or external downloads are used.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Kysely } from "kysely";
import { migrate, openDatabase, PluginDocumentStore, type Db } from "@tantalar/db";
import {
  EventTypes,
  DownloadClientError,
  parseQualityLabel,
  isCinemaRecording,
  isProperOrRepack,
  validateDownloadRequest,
  type ComparisonVerdict,
  type DownloadStatus,
} from "@tantalar/contracts";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import { Scheduler } from "../apps/server/src/scheduler.js";
import { Supervisor } from "../apps/server/src/supervisor.js";
import { GrabPipeline } from "../apps/server/src/acquisition/pipeline.js";
import { createVpnHandlers } from "../plugins/vpn-manager/src/plugin.js";

const VPN_BINDING_CAP = "dev.tantalar.capability.vpn-binding";
import { compareReleases, queueBlockKey, releaseSourceRef, toCandidate } from "../apps/server/src/acquisition/comparer.js";
import { runConformanceSuite } from "@tantalar/testkit";

const policy = {
  initialBackoffMs: 100,
  maxBackoffMs: 500,
  backoffMultiplier: 2,
  windowMs: 10_000,
  maxRestartsInWindow: 5,
};

let db: Kysely<Db>;
let bus: EventBus;
let container: ServiceContainer;
let supervisor: Supervisor;
let dir: string;
let pipeline: GrabPipeline;

const FIXTURE_CLIENT = "node " + resolve("plugins/fixture-download-client/dist/plugin.js");
const FIXTURE_TRACKER = "node " + resolve("plugins/fixture-tracker/dist/plugin.js");
const QBIT_ENTRY = "node " + resolve("plugins/qbittorrent/dist/plugin.js");
const SAB_ENTRY = "node " + resolve("plugins/sabnzbd/dist/plugin.js");

function manifestFor(id: string, capability: string, command: string) {
  return {
    id,
    version: "0.1.0",
    protocolVersion: 1,
    provides: [capability],
    requires: ["dev.tantalar.capability.event.emit", "dev.tantalar.capability.log"],
    subscriptions: [],
    entry: { command },
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "tantalar-acquisition-pipeline-"));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  bus = new EventBus(db);
  container = new ServiceContainer();
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.event.emit", invoke: async () => ({ ok: true }) });
  container.register({ pluginId: "core", capability: "dev.tantalar.capability.log", invoke: async () => ({ ok: true }) });
  supervisor = new Supervisor({
    bus,
    container,
    scheduler: new Scheduler(db, 100_000),
    documents: new PluginDocumentStore(db),
    restartPolicy: policy,
    healthIntervalMs: 500,
    resolveEntry: (m) => {
      const [cmd, ...rest] = m.entry.command.split(" ");
      const configJson = (m as unknown as { __config?: Record<string, unknown> }).__config;
      return {
        command: cmd ?? "node",
        args: rest.filter(Boolean),
        env: (configJson ? { TANTALAR_PLUGIN_CONFIG: JSON.stringify(configJson) } : {}) as Record<string, string>,
      };
    },
  });
  pipeline = new GrabPipeline({ bus, container });
});

afterAll(async () => {
  try {
    await supervisor.stopAll();
    await db.destroy();
  } finally { cleanupTempDirectories(); }
});

async function mount(id: string, capability: string, command: string, config?: Record<string, unknown>) {
  const m = manifestFor(id, capability, command);
  if (config) Object.assign(m, { __config: config });
  const rt = await supervisor.mount(m, config ?? {});
  expect(rt.state).toBe("healthy");
}

// ---- Shared fixture release builders ------------------------------------------

function release(overrides: Partial<Parameters<typeof toCandidate>[0]> & { guid: string; title: string }) {
  return toCandidate({
    kind: "torrent",
    downloadUrl: `https://fixture.invalid/${overrides.guid}`,
    sizeBytes: 1024,
    publishedAt: new Date().toISOString(),
    categories: [],
    indexerId: "dev.tantalar.plugin.fixture-indexer",
    seeders: 50,
    ...overrides,
  });
}

const BASE_PROFILE = {
  name: "hd",
  preferredQualities: ["1080p"],
};

// ---- 1. Comparison engine behavior suite ---------------------------------------

describe("release comparison engine (deep module, external behavior)", () => {
  it("picks the best quality available", () => {
    const out = compareReleases({
      candidates: [release({ guid: "a", title: "Show 720p" }), release({ guid: "b", title: "Show 1080p" })],
      profile: BASE_PROFILE,
    }) as ComparisonVerdict;
    expect(out.winnerGuid).toBe("b");
    expect(out.reasons).toContain("best_quality_available");
  });

  it("uses a codec preference after resolution and proper status without rejecting other codecs", () => {
    const avc = release({ guid: "avc", title: "Show 1080p x264", seeders: 90 });
    const unspecified = release({ guid: "other", title: "Show 1080p" });
    const hevc = release({ guid: "hevc", title: "Show 1080p H.265", kind: "nzb", sizeBytes: 2048 });
    const candidates = [avc, unspecified, hevc];
    const profile = { ...BASE_PROFILE, preferredVideoCodec: "hevc" as const };
    expect(compareReleases({ candidates, profile: BASE_PROFILE }).rankedGuids).toEqual(["avc", "other", "hevc"]);
    expect(compareReleases({ candidates, profile }).rankedGuids).toEqual(["hevc", "avc", "other"]);
    expect(compareReleases({ candidates, profile, blacklistedGuids: ["hevc"] }).winnerGuid).toBe("avc");
    expect(compareReleases({ candidates, profile: { ...profile, installedQuality: "1080p", upgradeAllowed: true } }).rankedGuids).toEqual([]);
    for (const title of ["Show 2160p AVC", "Show 1080p PROPER AVC"]) {
      const better = release({ guid: "better", title });
      expect(compareReleases({ candidates: [...candidates, better], profile: {
        ...profile, preferredQualities: ["2160p", "1080p"],
      } }).winnerGuid).toBe("better");
    }
  });

  it("does not prefer a torrent over Usenet because of its seeders, and keeps one order for each input order", () => {
    const seeded = release({ guid: "seeded", title: "Show 1080p", seeders: 500, sizeBytes: 4_000 });
    const usenet = release({ guid: "usenet", title: "Show 1080p", kind: "nzb", seeders: undefined, sizeBytes: 3_000 });
    const quiet = release({ guid: "quiet", title: "Show 1080p", seeders: 1, sizeBytes: 1_000 });
    const larger = release({ guid: "larger", title: "Show 1080p", kind: "nzb", seeders: undefined, sizeBytes: 5_000 });
    const ranked = (...candidates: Array<typeof seeded>) => compareReleases({ candidates, profile: BASE_PROFILE }).rankedGuids;
    expect(ranked(seeded, usenet)).toEqual(["usenet", "seeded"]);
    expect(ranked(larger, seeded)).toEqual(["seeded", "larger"]);
    // More seeders still win between two torrents.
    expect(ranked(quiet, seeded)).toEqual(["seeded", "quiet"]);
    const order = ["usenet", "seeded", "quiet", "larger"];
    expect(ranked(seeded, usenet, quiet, larger)).toEqual(order);
    expect(ranked(quiet, larger, usenet, seeded)).toEqual(order);
    expect(ranked(usenet, quiet, seeded, larger)).toEqual(order);
    // Quality comes first for both kinds.
    const low = release({ guid: "low", title: "Show 720p", kind: "nzb", seeders: undefined, sizeBytes: 1 });
    expect(compareReleases({ candidates: [low, quiet], profile: { name: "hd", preferredQualities: ["1080p", "720p"] } }).rankedGuids).toEqual(["quiet", "low"]);
  });

  it("prefers proper/repack upgrades when allowed", () => {
    const out = compareReleases({
      candidates: [release({ guid: "orig", title: "Show 1080p" }), release({ guid: "proper", title: "Show 1080p PROPER" })],
      profile: { ...BASE_PROFILE, preferProperRepack: true },
    }) as ComparisonVerdict;
    expect(out.winnerGuid).toBe("proper");
    expect(out.reasons).toContain("proper_repack_upgrade");
  });

  it("distinguishes a missing seeder count from a low count", () => {
    const out = compareReleases({
      candidates: [release({ guid: "unknown", title: "Show 1080p", seeders: undefined })],
      profile: { ...BASE_PROFILE, minSeeders: 10 },
    }) as ComparisonVerdict;
    expect(out.assessments[0]).toMatchObject({
      guid: "unknown",
      accepted: false,
      reasons: ["seeders_not_reported"],
    });
  });

  it.each([["uhd", ["2160p", "1080p"]], ["uhd", ["2160p"]], ["hd", ["1080p", "720p"]],
    ["uhd", ["2160p", "1080p", "720p", "480p"]], ["any", ["2160p"]], ["any", ["2160p", "1080p"]], ["custom", ["2160p", "1080p", "720p", "480p"]]])("rejects cinema recordings for %s %j", (name, preferredQualities) => {
    const out = compareReleases({
      candidates: [
        release({ guid: "hdts", title: "Fixture.Movie.2026.1080p.HDTS.x264-GRP" }),
        release({ guid: "cam", title: "Fixture.Movie.2026.2160p.CAM.x265-GRP" }),
      ],
      profile: { name, preferredQualities },
    }) as ComparisonVerdict;
    expect(out.winnerGuid).toBeNull();
    expect(out.rankedGuids).toEqual([]);
    for (const row of out.assessments!) expect(row).toMatchObject({ accepted: false, reasons: expect.arrayContaining(["cinema_recording_not_allowed"]) });
  });

  it("keeps the 1080p fallback of a UHD profile for a real release", () => {
    const out = compareReleases({
      candidates: [release({ guid: "cam", title: "Movie 2026 2160p HDCAM" }), release({ guid: "web", title: "Movie 2026 1080p WEB-DL", seeders: 1 })],
      profile: { name: "uhd", preferredQualities: ["2160p", "1080p"] },
    }) as ComparisonVerdict;
    expect(out.winnerGuid).toBe("web");
  });

  it("ranks a cinema recording last for Any and never installs it over a file", () => {
    const candidates = [release({ guid: "cam", title: "Movie 2026 2160p CAM PROPER" }), release({ guid: "dvd", title: "Movie 2026 480p DVDRip", seeders: 1 })];
    const profile = { name: "any", preferredQualities: ["2160p", "1080p", "720p", "480p"], upgradeAllowed: true, cutoff: "2160p" };
    expect(compareReleases({ candidates, profile }).rankedGuids).toEqual(["dvd", "cam"]);
    expect(compareReleases({ candidates, profile: { name: "any", preferredQualities: [] } }).rankedGuids).toEqual(["dvd", "cam"]);
    const proper = [release({ guid: "proper", title: "Movie 2026 1080p WEB-DL PROPER" }), release({ guid: "hdts", title: "Movie 2026 1080p HDTS" })];
    expect(compareReleases({ candidates: proper, profile }).reasons).toContain("best_quality_available");
    expect(compareReleases({ candidates, profile: { ...profile, installedQuality: "720p" } }).rejected)
      .toContainEqual({ guid: "cam", reason: "not_quality_upgrade" });
  });

  it("rejects a release whose source a queue removal blocked, and only that release", () => {
    const out = compareReleases({
      candidates: [
        release({ guid: "same-title-blocked", title: "M 1080p" }),
        release({ guid: "same-title-other", title: "M 1080p" }),
      ],
      profile: BASE_PROFILE,
      itemKey: "movie:one",
      blacklistedGuids: [queueBlockKey("movie:one", releaseSourceRef("https://fixture.invalid/same-title-blocked"))],
    }) as ComparisonVerdict;
    expect(out.rejected).toEqual([{ guid: "same-title-blocked", reason: "blacklisted_release" }]);
    expect(out.winnerGuid).toBe("same-title-other");
  });

  it("reports every policy and ranking reason for every candidate", () => {
    const out = compareReleases({
      candidates: [
        release({ guid: "winner", title: "Show 1080p", sizeBytes: 900, seeders: 50, language: "en" }),
        release({ guid: "eligible", title: "Show 1080p", sizeBytes: 950, seeders: 20, language: "en" }),
        release({ guid: "blocked", title: "Show 720p", sizeBytes: 2_000, seeders: 1, language: "de" }),
      ],
      profile: {
        ...BASE_PROFILE,
        maxSizeBytes: 1_000,
        minSeeders: 10,
        preferredLanguages: ["en"],
      },
      blacklistedGuids: ["blocked"],
    }) as ComparisonVerdict;

    expect(out.assessments).toEqual([
      {
        guid: "winner",
        accepted: true,
        reasons: ["size_within_limits", "seeders_sufficient", "preferred_quality", "language_allowed", "best_quality_available"],
      },
      {
        guid: "eligible",
        accepted: true,
        reasons: ["size_within_limits", "seeders_sufficient", "preferred_quality", "language_allowed", "eligible_lower_ranked"],
      },
      {
        guid: "blocked",
        accepted: false,
        reasons: ["blacklisted_release", "size_exceeds_limit", "seeders_below_minimum", "quality_below_profile", "language_not_allowed"],
      },
    ]);
    expect(out.rejected).toEqual([{ guid: "blocked", reason: "blacklisted_release" }]);
  });

  it("returns no_qualifying_release for an empty candidate set", () => {
    const out = compareReleases({ candidates: [], profile: BASE_PROFILE }) as ComparisonVerdict;
    expect(out.winnerGuid).toBeNull();
    expect(out.reasons).toContain("no_qualifying_release");
  });

  it("parses quality labels and proper/repack flags from titles", () => {
    expect(parseQualityLabel("Movie 2160p BluRay")).toBe("2160p");
    expect(parseQualityLabel("Movie WEBRip")).toBe("unknown");
    expect(isProperOrRepack("Show S01 REPACK")).toBe(true);
    expect(isProperOrRepack("Show S01")).toBe(false);
  });

  it.each([
    "fixture.movie.2026.1080p.hdts.x264-grp", "Movie 2026 HD-TS 1080p", "Movie.2026.1080p.TS.x264", "Movie.2026.CAM.1080p",
    "Movie.2026.HDCAM.x264", "Movie.2026.HQCAM.1080p", "Movie.2026.HQ.CAM.1080p", "Movie.2026.CAMRip", "Movie.2026.TELESYNC.1080p", "Movie.2026.1080p.TeleCine",
    ...["HDTSv2", "HDCAMv2", "TSv2", "CAMv2", "HDTS2", "TCRip", "Tele-Sync", "Tele-Cine", "HDTelesync", "TS-WEB", "CAM-WEB", "WEB-TS", "TS.HDRip", "CAM.Rip.WEB-DL"]
      .map(source => `Fixture.Movie.2026.1080p.${source}.x264-GRP`),
    "Spider-Man.2099.Web.2026.1080p.CAM.x264", "Movie.2026.1080p.TS", "Movie.2026.NEW.CAM.1080p.x264-TS",
    "Movie.2026.1080p.HDTC", "Movie.2026.PreDVD.720p", "Movie [2026] [1080p] [HDTS]", "Movie.2026.1080p.HDTS-WEB",
  ])("detects the cinema recording %s", title => expect(isCinemaRecording(title)).toBe(true));

  it.each([
    "Cam.2018.1080p.WEB-DL.x264", "Cam 2018 1080p", "Movie.2026.2160p.WEB-DL.DTS-HD.MA", "Movie.2026.1080p.BluRay.DTS.x264-TS", "Show.S01E02.1080p.HDTV.ts",
    "Modern.Family.S04E12.Cam.and.Mitchell.1080p.AMZN.DDP5.1.H264", "Show.S01E05.The.Cam.1080p.x264", "1984.The.Cam.2020.1080p.x264",
    "Show.S01E02.1080p.x264.ts", "Movie.2026.1080p.DSR.x264.ts", "Movie.2026.1080p.x264-TS", "Show.S01E02.1080p.AMZN.DDP5.1.H264-TS",
    "Movie.2026.1080p.UHD.x265-TS", "Movie.2026.1080p.HEVC.x265-TC", "Modern.Family.S04E12.The.New.Cam.1080p.WEB-DL.x264", "Mr.P.DVD.2020.1080p.WEB-DL",
    "Movie.2026.1080p.WEB-DL.H.264.DDP5.1-TS", "Movie.2026.1080p.BluRay.ts",
    "Camera.2026.1080p", "Movie.2026.1080p.DVDRip", "Show.S01E05.The.Cam.1080p.WEB.h264", "Movie.2026.1080p",
  ])("does not mark %s as a cinema recording", title => expect(isCinemaRecording(title)).toBe(false));
});

// ---- 2. Fixture download client over the process boundary ----------------------

describe("fixture download-client (normalized states)", () => {
  const CLIENT_ID = "dev.tantalar.plugin.fixture-download-client";

  it("runs an NZB job through queued → downloading → completed with events", async () => {
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    const provider = container.resolve("dev.tantalar.capability.download-client");
    const add = (await provider.invoke("add", {
      itemKey: "ep-1",
      title: "Fixture Show S01E01 1080p WEB-DL",
      kind: "nzb",
      sourceUrl: "https://fixture.invalid/nzb/0001.nzb",
      correlationId: "corr-nzb-1",
    })) as DownloadStatus;
    expect(add.state).toBe("downloading"); // fixture advances 50% per tick
    const fin = (await provider.invoke("advance", {})) as { downloads: DownloadStatus[] };
    expect(fin.downloads.find((d) => d.itemKey === "ep-1")?.state).toBe("completed");

    const corr = await bus.read({ correlationId: "corr-nzb-1" });
    const types = corr.map((e) => e.type);
    expect(types).toContain(EventTypes.DownloadProgress);
    expect(types).toContain(EventTypes.DownloadCompleted);
    await supervisor.unmount(CLIENT_ID);
  });

  it("validates requests against the neutral schema across the boundary", async () => {
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    const provider = container.resolve("dev.tantalar.capability.download-client");
    await expect(
      provider.invoke("add", { itemKey: "", title: "x", kind: "nzb", sourceUrl: "u" }),
    ).rejects.toThrow(/itemKey/);
    await expect(provider.invoke("status", { downloadId: "nope" })).rejects.toThrow(/unknown download/);
    await supervisor.unmount(CLIENT_ID);
  });
});

// ---- 3. qBittorrent / SABnzbd adapters (tests/qbittorrent-client.test.ts and tests/sabnzbd-client.test.ts have the rest) -------

describe("qBittorrent and SABnzbd first-party plugins", () => {
  it("maps qBittorrent states onto the normalized schema end to end", async () => {
    await mount(
      "dev.tantalar.plugin.qbittorrent",
      "dev.tantalar.capability.download-client",
      QBIT_ENTRY,
      { transport: "memory" },
    );
    const provider = container.resolve("dev.tantalar.capability.download-client");
    const status = (await provider.invoke("add", {
      itemKey: "q-ep",
      title: "Q Show 1080p",
      kind: "torrent",
      sourceUrl: "magnet:?xt=urn:btih:qbitfixture",
    })) as DownloadStatus;
    expect(status.state).toBe("queued");
    expect(status.itemKey).toBe("q-ep");
    const paused = (await provider.invoke("pause", { downloadId: status.downloadId })) as Record<string, unknown>;
    expect(paused.paused).toBe(true);
    const listed = (await provider.invoke("list", {})) as { downloads: DownloadStatus[] };
    expect(listed.downloads[0]?.state).toBe("paused");
    await supervisor.unmount("dev.tantalar.plugin.qbittorrent");
  }, 30_000);

  it("gives the reason of a failed download that the client reports", async () => {
    // SABnzbd moves a failed download from its queue to its history.
    const server = createServer((request, response) => {
      const url = new URL(request.url!, "http://127.0.0.1");
      const slot = { nzo_id: "SABnzbd_nzo_1", name: "tantalar-0a1b2c3d S Show", status: "Failed", fail_message: "Repair failed, not enough repair blocks (12 short)", bytes: 256 };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(url.pathname === "/api/v2/torrents/info" ? [{ hash: "q1", name: "Q", state: "missingFiles", progress: 0.5, size: 100, tags: "q1" }]
        : url.searchParams.get("mode") === "history" ? { history: { slots: [slot] } } : { queue: { slots: [] } }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const capability = "dev.tantalar.capability.download-client";
    const status = async (id: string, entry: string, downloadId: string) => {
      await mount(id, capability, entry, { baseUrl });
      try {
        return await container.resolve(capability).invoke("status", { downloadId }).catch((error: Error) => ({ refused: error.message }));
      } finally { await supervisor.unmount(id); }
    };
    try {
      expect(await status("dev.tantalar.plugin.sabnzbd", SAB_ENTRY, "tantalar-0a1b2c3d:s-ep"))
        .toMatchObject({ state: "failed", error: "SABnzbd: Repair failed, not enough repair blocks (12 short)" });
      // qBittorrent gives a state and no text.
      expect(await status("dev.tantalar.plugin.qbittorrent", QBIT_ENTRY, "q1"))
        .toMatchObject({ state: "failed", error: "qBittorrent: missingFiles" });
    } finally { await new Promise(done => server.close(done)); }
  }, 30_000);
});

// ---- 4. Grab decision pipeline --------------------------------------------------

describe("grab decision pipeline (every step is an event)", () => {
  const CLIENT_ID = "dev.tantalar.plugin.fixture-download-client";

  it("auto-grabs a qualifying release through verdict → decision → dispatch → queued", async () => {
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    const corr = "corr-grab-auto";
    const result = await pipeline.decide({
      itemKey: "movie-1",
      mode: "automatic",
      correlationId: corr,
      candidates: [release({ guid: "win", title: "Movie 2024 1080p BluRay" }), release({ guid: "lose", title: "Movie 2024 720p" })],
      profile: BASE_PROFILE,
    });
    expect(result.grabbed).toBe(true);
    expect(result.verdict.winnerGuid).toBe("win");
    expect(result.download?.state).toBeDefined();

    const events = await bus.read({ correlationId: corr });
    const types = events.map((e) => e.type);
    expect(types.sort()).toEqual(
      [
        EventTypes.ComparisonVerdict,
        EventTypes.GrabDecision,
        EventTypes.DispatchGateChecked,
        EventTypes.ClientDispatch,
        EventTypes.DownloadQueued,
        EventTypes.DownloadProgress,
      ].sort(),
    );
    await supervisor.unmount(CLIENT_ID);
  });

  it("blocks automatic grabs with no qualifying candidate", async () => {
    const corr = "corr-grab-none";
    const result = await pipeline.decide({
      itemKey: "movie-2",
      mode: "automatic",
      correlationId: corr,
      candidates: [release({ guid: "big", title: "Movie 1080p", sizeBytes: 9_999_999 })],
      profile: { ...BASE_PROFILE, maxSizeBytes: 100 },
    });
    expect(result.grabbed).toBe(false);
    expect(result.blockedReason).toBe("no_qualifying_release");
    const events = await bus.read({ correlationId: corr });
    expect(events.map((e) => e.type).sort()).toEqual(
      [EventTypes.ComparisonVerdict, EventTypes.GrabDecision].sort(),
    );
  });

  it("supports interactive picking but rejects picks outside the candidate set", async () => {
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    const picked = await pipeline.decide({
      itemKey: "movie-3",
      mode: "interactive",
      chosenGuid: "lose",
      correlationId: "corr-grab-inter",
      candidates: [release({ guid: "win", title: "M 1080p" }), release({ guid: "lose", title: "M 1080p alt" })],
      profile: BASE_PROFILE,
    });
    expect(picked.grabbed).toBe(true);
    expect(picked.download?.itemKey).toBe("movie-3");
    await expect(
      pipeline.decide({
        itemKey: "movie-4",
        mode: "interactive",
        chosenGuid: "ghost",
        candidates: [release({ guid: "win", title: "M 1080p" })],
        profile: BASE_PROFILE,
      }),
    ).rejects.toThrow(/not among candidates/);
    await supervisor.unmount(CLIENT_ID);
  });

  it("blacklists failed downloads so later comparisons reject them", async () => {
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    await pipeline.handleFailure("movie-x", "bad-guid");
    const result = await pipeline.decide({
      itemKey: "movie-x",
      mode: "automatic",
      correlationId: "corr-blacklist",
      candidates: [
        release({ guid: "bad-guid", title: "M 2160p" }),
        release({ guid: "ok", title: "M 1080p" }),
      ],
      profile: BASE_PROFILE,
    });
    expect(result.grabbed).toBe(true);
    expect(result.verdict.winnerGuid).toBe("ok");
    expect(result.verdict.rejected).toContainEqual({ guid: "bad-guid", reason: "blacklisted_release" });
    await supervisor.unmount(CLIENT_ID);
  });
});

// ---- 5. Private tracker announce safety + seed goals ----------------------------

describe("private tracker rules plugin (announce guard + seed goals)", () => {
  const TRACKER_ID = "dev.tantalar.plugin.fixture-tracker";

  it("allows announce URLs on declared hosts only, fuzzed", async () => {
    await mount(TRACKER_ID, "dev.tantalar.capability.tracker.rules", FIXTURE_TRACKER);
    const provider = container.resolve("dev.tantalar.capability.tracker.rules");

    const good = (await provider.invoke("check-announce", {
      downloadUrl: "https://tracker.fixture.invalid/dl/0001?passkey=SECRET123",
      trackerId: TRACKER_ID,
    })) as { allowed: boolean; reason: string };
    expect(good.allowed).toBe(true);
    expect(good.reason).toBe("host_allowed");

    const evilHosts = [
      "https://evil.example.com/dl?announce=https://tracker.fixture.invalid.evil.com/x",
      "https://tracker-fixture.invalid/dl",
      "https://tracker.fixture.invalid.attacker.io/dl",
      "file:///etc/passwd",
      "",
    ];
    for (const url of evilHosts) {
      const v = (await provider.invoke("check-announce", { downloadUrl: url, trackerId: TRACKER_ID })) as {
        allowed: boolean;
        reason: string;
      };
      expect(v.allowed).toBe(false);
    }

    // Passkeys never surface in results or in any event payload.
    const rows = await bus.read({ typePrefix: "dev.tantalar.event.tracker.announce.checked" });
    for (const row of rows) {
      const text = JSON.stringify(row.payload);
      expect(text).not.toContain("SECRET123");
      expect(text).not.toContain("tracker.fixture.invalid");
    }
    await supervisor.unmount(TRACKER_ID);
  });
});
// ---- 6. VPN manager: binding + fail-closed kill switch ---------------------------

describe("VPN manager (per-client tunnel binding, kill switch)", () => {
  const VPN_ID = "dev.tantalar.plugin.vpn-manager";
  const CLIENT_ID = "dev.tantalar.plugin.fixture-download-client";

  it("stores blocked WireGuard intent, keeps OpenVPN disabled, and unbinds explicitly", async () => {
    await mount(VPN_ID, "dev.tantalar.capability.vpn-binding", "node " + resolve("plugins/vpn-manager/dist/plugin.js"), {
      profiles: [
        { profileId: "wg-main", protocol: "wireguard", endpointHost: "vpn1.fixture.invalid" },
        { profileId: "ovpn-backup", protocol: "openvpn", endpointHost: "vpn2.fixture.invalid" },
      ],
    });
    const vpn = container.resolve("dev.tantalar.capability.vpn-binding");
    const bound = (await vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: "wg-main" })) as Record<string, unknown>;
    expect(bound).toMatchObject({ profileId: "wg-main", applied: false, blocked: true });
    await expect(vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: "ovpn-backup" })).rejects.toThrow(/openvpn apply is disabled/);
    const unbound = (await vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: null })) as Record<string, unknown>;
    expect(unbound.profileId).toBeNull();
    await expect(vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: "ghost" })).rejects.toThrow(/unknown vpn profile/);
    await supervisor.unmount(VPN_ID);
  });

  it("fail-closed gate rejects caller-forged health and remains blocked", async () => {
    await mount(VPN_ID, "dev.tantalar.capability.vpn-binding", "node " + resolve("plugins/vpn-manager/dist/plugin.js"), {
      profiles: [{ profileId: "wg-main", protocol: "wireguard", endpointHost: "vpn1.fixture.invalid" }],
    });
    const vpn = container.resolve("dev.tantalar.capability.vpn-binding");
    await vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: "wg-main" });

    // Not yet reported → blocked (fail closed).
    let check = (await vpn.invoke("pre-dispatch-check", { clientId: CLIENT_ID })) as { allowDispatch: boolean };
    expect(check.allowDispatch).toBe(false);

    await expect(vpn.invoke("health-report", { profileId: "wg-main", health: "degraded" })).rejects.toThrow(/runtime-internal/);
    check = (await vpn.invoke("pre-dispatch-check", { clientId: CLIENT_ID })) as { allowDispatch: boolean };
    expect(check.allowDispatch).toBe(false);

    await expect(vpn.invoke("health-report", { profileId: "wg-main", health: "healthy" })).rejects.toThrow(/runtime-internal/);
    check = (await vpn.invoke("pre-dispatch-check", { clientId: CLIENT_ID })) as { allowDispatch: boolean };
    expect(check.allowDispatch).toBe(false);
    await supervisor.unmount(VPN_ID);
  });

  it("kill switch blocks the grab pipeline while trusted lifecycle control is absent", async () => {
    await mount(VPN_ID, "dev.tantalar.capability.vpn-binding", "node " + resolve("plugins/vpn-manager/dist/plugin.js"), {
      profiles: [{ profileId: "wg-main", protocol: "wireguard", endpointHost: "vpn1.fixture.invalid" }],
    });
    await mount(CLIENT_ID, "dev.tantalar.capability.download-client", FIXTURE_CLIENT);
    const vpn = container.resolve("dev.tantalar.capability.vpn-binding");
    // Regression: the pipeline must consult the DOWNLOAD
    // CLIENT's plugin id, not the release's indexerId. Bind the actual client.
    await vpn.invoke("set-binding", { clientId: CLIENT_ID, profileId: "wg-main" });

    // Tunnel down → grab blocked BEFORE any client dispatch happens.
    await expect(
      pipeline.decide({
        itemKey: "ks-movie",
        mode: "automatic",
        correlationId: "corr-ks-blocked",
        candidates: [release({ guid: "k1", title: "KS Movie 1080p" })],
        profile: BASE_PROFILE,
      }),
    ).rejects.toThrow(/kill switch/);

    // No dispatch/queued event may exist for the correlation.
    const blockedEvents = await bus.read({ correlationId: "corr-ks-blocked" });
    expect(blockedEvents.map((e) => e.type)).not.toContain(EventTypes.ClientDispatch);
    expect(blockedEvents.map((e) => e.type)).not.toContain(EventTypes.DownloadQueued);
    // But the block itself was traced.
    expect(blockedEvents.map((e) => e.type)).toContain(EventTypes.TunnelHealthChanged);

    await expect(vpn.invoke("health-report", { profileId: "wg-main", health: "healthy" })).rejects.toThrow(/runtime-internal/);
    await expect(pipeline.decide({
      itemKey: "ks-movie",
      mode: "automatic",
      correlationId: "corr-ks-still-blocked",
      candidates: [release({ guid: "k1", title: "KS Movie 1080p" })],
      profile: BASE_PROFILE,
    })).rejects.toThrow(/kill switch/);
    await supervisor.unmount(CLIENT_ID);
    await supervisor.unmount(VPN_ID);
  });

  it("kill-switch ORDERING: block fires for the bound client before unbind/fallback (observable NetControl seam)", async () => {
    // Drive the exact handler logic vpn-manager runs, injecting a recording
    // NetControl so call order is directly observable.
    const calls: string[] = [];
    const recordingNet = {
      bind: async (clientId: string) => void calls.push(`bind:${clientId}`),
      unbind: async (clientId: string) => void calls.push(`unbind:${clientId}`),
      block: async (clientId: string) => void calls.push(`block:${clientId}`),
    };
    const core = createVpnHandlers({ netControl: recordingNet });
    core.loadProfiles([{ profileId: "wg-main", protocol: "wireguard", endpointHost: "vpn1.fixture.invalid" }]);
    const vpn = core.handlers[VPN_BINDING_CAP] as unknown as {
      (op: string, payload: Record<string, unknown>): Promise<unknown>;
    };

    await vpn("set-binding", { clientId: CLIENT_ID, profileId: "wg-main" });
    await core.trustedHealthReport("wg-main", "healthy");
    expect(calls).toEqual([`bind:${CLIENT_ID}`, `bind:${CLIENT_ID}`]);

    // Tunnel loss: block for the BOUND CLIENT must be the FIRST net action,
    // before any unbind/fallback could occur.
    calls.length = 0;
    await core.trustedHealthReport("wg-main", "down");
    expect(calls[0]).toBe(`block:${CLIENT_ID}`);
    expect(calls).not.toContain(`unbind:${CLIENT_ID}`);

    // Explicit disable path: unbind is explicit operator action, never a
    // fallback side effect of tunnel loss.
    calls.length = 0;
    await vpn("set-binding", { clientId: CLIENT_ID, profileId: null });
    expect(calls).toEqual([`unbind:${CLIENT_ID}`]);
  });
});

// ---- 7. Conformance for every new plugin -----------------------------------------

describe("conformance suites (plugin testkit against the download, tracker and VPN plugins)", () => {
  const dirs = [
    "plugins/fixture-download-client",
    "plugins/fixture-tracker",
    "plugins/qbittorrent",
    "plugins/sabnzbd",
    "plugins/vpn-manager",
  ];
  for (const d of dirs) {
    it(`passes conformance: ${d}`, async () => {
      const report = await runConformanceSuite({ packageDir: resolve(d) });
      expect(report.failed).toBe(0);
      expect(report.passed).toBeGreaterThan(5);
    }, 60_000);
  }
});

// ---- Schema sanity kept close to the suite ----------------------------------------

describe("download-request schema validation", () => {
  it("accepts valid and rejects malformed requests", () => {
    expect(validateDownloadRequest({ itemKey: "a", title: "T", kind: "torrent", sourceUrl: "magnet:?x" }).kind).toBe("torrent");
    expect(() => validateDownloadRequest({ itemKey: "a", title: "", kind: "nzb", sourceUrl: "u" })).toThrow(DownloadClientError);
    expect(() => validateDownloadRequest({ itemKey: "a", title: "T", kind: "usenet", sourceUrl: "u" })).toThrow(/kind/);
  });
});
