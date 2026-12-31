/**
 * Targeted tests for Jellyfin quality scaling, transcoded subtitle filtering,
 * unmatched movie presentation, interactive foreign-country release rejection,
 * and site-file self-address SSRF protection.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LookupFunction } from "node:net";
import { migrate, openDatabase, ReleaseDecisionStore } from "@tantalar/db";
import { ServiceContainer } from "../apps/server/src/container.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import { searchManagedReleases } from "../apps/server/src/acquisition/managed-search.js";
import { isOverridable } from "../apps/server/src/acquisition/override.js";
import { checkPublicUrl, fetchSitePage, isLocalHostAddress, localHostAddresses } from "../plugins/indexer-torznab-newznab/src/site-net.js";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Jellyfin quality scaling, transcoded subtitles, and unmatched movies", () => {
  it("scales transcoded video down on smaller bitrate/height, omits embedded subtitles when transcoding, and labels unmatched movies", async () => {
    const openSessionCalls: Array<Record<string, unknown>> = [];
    const fakeServing = {
      resolveLibraryAccess: async () => ["lib-movies"],
      invoke: async (op: string, payload: Record<string, unknown>) => {
        if (op === "set-viewer") return { revision: "rev-1" };
        if (op === "authorize") return { allowed: true };
        if (op === "browse") {
          return {
            items: [
              {
                fileId: "file-matched",
                itemKey: "movie-harbour-2024",
                kind: "movie",
                libraryId: "lib-movies",
                title: "Harbour Light",
                year: 2024,
                container: "mkv",
                videoCodec: "h264",
                audioCodec: "aac",
                durationMs: 5_400_000,
              },
              {
                fileId: "file-unmatched",
                itemKey: "existing:raw-clip-1",
                kind: "movie",
                libraryId: "lib-movies",
                title: "Unknown Capture",
                container: "mp4",
                videoCodec: "h264",
                audioCodec: "aac",
                durationMs: 1_800_000,
              },
            ],
          };
        }
        if (op === "subtitle-inventory") {
          return {
            tracks: [
              { trackId: "ext-eng", lang: "eng", format: "srt", source: "external" },
            ],
          };
        }
        if (op === "open-session") {
          openSessionCalls.push(payload);
          return { sessionId: `sess-${openSessionCalls.length}`, segmentMs: 4_000, durationMs: 5_400_000 };
        }
        if (op === "session-state") {
          return { closed: false, userId: "u1", workerAlive: true, transcodeComplete: false };
        }
        return {};
      },
      enrichItems: async (rows: Array<Record<string, unknown>>) => rows.map((row) =>
        row.itemKey === "movie-harbour-2024"
          ? { ...row, title: "Harbour Light", year: 2024, overview: "Matched plot summary." }
          : row,
      ),
    };

    const app = await buildJellyfinServer({
      protocol: "jellyfin",
      settings: { serverName: "Fixture", reportedVersion: "10.10.0" },
      identity: { serverId: "a".repeat(32), serverName: "Fixture", idKey: "k".repeat(32), reportedVersion: "10.10.0" },
      media: {
        resolvePath: async (fileId: string) =>
          fileId === "file-matched" ? "/media/movies/Harbour Light (2024)/Harbour Light (2024).mkv" : null,
        mediaRoots: async () => ["/media/movies"],
      },
      deviceTokens: {
        authenticateToken: async (token: string) =>
          token === "tok"
            ? { user: { userId: "u1", username: "viewer", role: "viewer" as const }, record: { id: "d1", deviceId: "d1", deviceName: "TV", client: "Jellyfin", version: "1.0" } }
            : null,
      } as never,
      source: {
        libraries: async () => [{ id: "lib-movies", name: "Movies", rootPath: "/media/movies", kind: "movie" as const, enabled: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }],
        catalog: async () => [
          {
            fileId: "file-matched",
            libraryId: "lib-movies",
            itemKey: "movie-harbour-2024",
            versionId: "default",
            path: "/media/movies/Harbour Light (2024)/Harbour Light (2024).mkv",
            quality: "1080p",
            method: "existing" as const,
            sourceHash: "h1",
            importedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            fileId: "file-unmatched",
            libraryId: "lib-movies",
            itemKey: "existing:raw-clip-1",
            versionId: "default",
            path: "/media/movies/Unknown Capture.mp4",
            quality: "unknown",
            method: "existing" as const,
            sourceHash: "h2",
            importedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        serving: () => fakeServing,
        probe: (fileId) => ({
          durationMs: fileId === "file-matched" ? 5_400_000 : 1_800_000,
          sizeBytes: 4_000_000_000,
          bitrateKbps: 10_000,
          streams: [
            { index: 0, type: "video", codec: "h264", width: 1920, height: 1080, isDefault: true, isForced: false },
            { index: 1, type: "audio", codec: "aac", language: "eng", isDefault: true, isForced: false },
            { index: 2, type: "subtitle", codec: "subrip", language: "fra", isDefault: false, isForced: false, isText: true },
          ],
        }),
      },
    });

    try {
      const headers = { "x-emby-token": "tok" };
      const items = (await app.inject({ method: "GET", url: "/Items?Recursive=true&IncludeItemTypes=Movie", headers })).json().Items as Array<Record<string, unknown>>;
      const matched = items.find((item) => item.Name === "Harbour Light")!;
      const unmatched = items.find((item) => item.Name === "Unknown Capture")!;

      // Unmatched film is explicitly labeled as unmatched and does not pretend to be a matched film.
      expect(unmatched.Tags).toEqual(["Unmatched"]);
      expect(String(unmatched.Overview)).toMatch(/unmatched library file/i);
      expect(unmatched.ProviderIds).toEqual({});
      expect(matched.Tags).toBeUndefined();
      expect(matched.Overview).toBe("Matched plot summary.");

      // Direct play keeps both embedded and external subtitles.
      const directInfo = (await app.inject({
        method: "POST",
        url: `/Items/${matched.Id}/PlaybackInfo`,
        headers: { ...headers, "content-type": "application/json" },
        payload: {},
      })).json();
      const directSubtitles = (directInfo.MediaSources[0].MediaStreams as Array<Record<string, unknown>>).filter((s) => s.Type === "Subtitle");
      expect(directSubtitles.map((s) => s.DeliveryMethod).sort()).toEqual(["Embed", "External"]);

      // Transcoding at smaller quality (1.5 Mbps) omits embedded subtitles and propagates VideoBitrate to master.m3u8.
      const transcodeInfo = (await app.inject({
        method: "POST",
        url: `/Items/${matched.Id}/PlaybackInfo`,
        headers: { ...headers, "content-type": "application/json" },
        payload: { MaxStreamingBitrate: 1_500_000, PlaySessionId: "small-quality" },
      })).json();
      const source = transcodeInfo.MediaSources[0] as Record<string, unknown>;
      expect(source.SupportsDirectPlay).toBe(false);
      expect(source.SupportsTranscoding).toBe(true);
      expect(String(source.TranscodingUrl)).toContain("VideoBitrate=1500000");
      const transcodeSubtitles = (source.MediaStreams as Array<Record<string, unknown>>).filter((s) => s.Type === "Subtitle");
      expect(transcodeSubtitles).toHaveLength(1);
      expect(transcodeSubtitles[0]).toMatchObject({ DeliveryMethod: "External", Language: "eng" });

      // Fetching TranscodingUrl opens an HLS session with scaled-down maxVideoHeight (480p for 1500 kbps) and maxBitrateKbps.
      const master = await app.inject({ method: "GET", url: String(source.TranscodingUrl) });
      expect(master.statusCode).toBe(200);
      expect(openSessionCalls).toHaveLength(1);
      expect(openSessionCalls[0]!.capabilities).toMatchObject({
        maxBitrateKbps: 1_500,
        maxVideoHeight: 480,
      });
      expect(master.body).toContain("BANDWIDTH=1500000");
    } finally {
      await app.close();
    }
  });
});

describe("manual release search foreign-country rejection", () => {
  it("keeps foreign-country series releases visible in interactive search but marks them rejected instead of Accepted", async () => {
    const dir = await makeTempDir("tantalar-country-search-");
    const db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
    await migrate(db);
    const decisions = new ReleaseDecisionStore(db);
    const container = new ServiceContainer();

    container.register({
      pluginId: "dev.tantalar.plugin.series",
      capability: "dev.tantalar.capability.automation.series",
      invoke: async (op) => {
        if (op === "get-series") {
          return {
            seriesId: "series-harbour-desk",
            name: "Harbour Desk",
            year: 2020,
            originCountry: ["US"],
            monitored: true,
            minimumAvailability: "released",
            profile: { name: "hd", preferredQualities: ["1080p", "720p"] },
            episodes: [{ episodeKey: "S01E01", airDate: "2020-01-01", monitored: true }],
          };
        }
        return { ok: true };
      },
    });
    container.register({
      pluginId: "dev.tantalar.plugin.fixture-indexer",
      capability: "dev.tantalar.capability.indexer",
      invoke: async (op) => {
        if (op === "search") {
          return {
            indexerId: "fixture",
            releases: [
              {
                guid: "rel-uk",
                title: "Harbour.Desk.UK.S01E01.1080p.WEB-DL",
                indexerId: "fixture",
                downloadUrl: "https://releases.example.test/uk.nzb",
                kind: "nzb",
                sizeBytes: 1_500_000_000,
                publishedAt: "2026-01-01T00:00:00.000Z",
                categories: [5000],
              },
              {
                guid: "rel-us",
                title: "Harbour.Desk.US.S01E01.720p.WEB-DL",
                indexerId: "fixture",
                downloadUrl: "https://releases.example.test/us.nzb",
                kind: "nzb",
                sizeBytes: 900_000_000,
                publishedAt: "2026-01-01T00:00:00.000Z",
                categories: [5000],
              },
            ],
          };
        }
        return { ok: true };
      },
    });

    try {
      const interactive = await searchManagedReleases(container, decisions, "series", "series-harbour-desk", "interactive", "S01E01");
      expect(interactive.candidates.map((c) => c.release.guid).sort()).toEqual(["rel-uk", "rel-us"]);

      const ukAssessment = interactive.verdict.assessments?.find((a) => a.guid === "rel-uk");
      const usAssessment = interactive.verdict.assessments?.find((a) => a.guid === "rel-us");
      expect(ukAssessment).toEqual({ guid: "rel-uk", accepted: false, reasons: ["release_is_from_another_country"] });
      expect(usAssessment?.accepted).toBe(true);
      expect(interactive.verdict.winnerGuid).toBe("rel-us");
      expect(interactive.verdict.rankedGuids).toEqual(["rel-us"]);

      const ukCandidate = interactive.candidates.find((c) => c.release.guid === "rel-uk")!;
      expect(isOverridable(interactive.context.profile, ukCandidate, ukAssessment)).toBe(true);
    } finally {
      await db.destroy();
    }
  });
});

describe("site-file self-address SSRF guard", () => {
  it("refuses literal and DNS-resolved addresses matching this host's own bound public IP", async () => {
    const serverPublicIp = "203.0.113.42";
    const hostIps = new Set([serverPublicIp, "2001:db8::42"]);

    expect(isLocalHostAddress(serverPublicIp, hostIps)).toBe(true);
    expect(isLocalHostAddress(`::ffff:${serverPublicIp}`, hostIps)).toBe(true);
    expect(isLocalHostAddress("2001:db8::42%eth0", hostIps)).toBe(true);
    expect(isLocalHostAddress("198.51.100.99", hostIps)).toBe(false);

    // Local interface collection includes at least one loopback address on every host.
    expect(localHostAddresses().size).toBeGreaterThan(0);

    // Direct literal public IP belonging to this server is refused.
    await expect(checkPublicUrl(`https://${serverPublicIp}/api`, undefined, hostIps)).rejects.toThrow(/not on the public internet/i);

    // Hostname resolving to this server's public IP is refused by both checkPublicUrl and fetchSitePage.
    const selfLookup = ((_host: string, options: unknown, cb: unknown) => {
      const done = (typeof options === "function" ? options : cb) as (err: null, addr: unknown, family?: number) => void;
      if (typeof options === "object" && options && (options as { all?: boolean }).all) {
        done(null, [{ address: serverPublicIp, family: 4 }]);
      } else {
        done(null, serverPublicIp, 4);
      }
    }) as LookupFunction;

    await expect(checkPublicUrl("https://self.example.test/page", selfLookup, hostIps)).rejects.toThrow(/not on the public internet/i);
    await expect(fetchSitePage({ url: "https://self.example.test/page", headers: [] }, selfLookup, hostIps)).rejects.toThrow(/not on the public internet/i);

    // Another unrelated public IP passes checkPublicUrl.
    const otherPublicLookup = ((_host: string, options: unknown, cb: unknown) => {
      const done = (typeof options === "function" ? options : cb) as (err: null, addr: unknown, family?: number) => void;
      if (typeof options === "object" && options && (options as { all?: boolean }).all) {
        done(null, [{ address: "198.51.100.99", family: 4 }]);
      } else {
        done(null, "198.51.100.99", 4);
      }
    }) as LookupFunction;
    await expect(checkPublicUrl("https://other.example.test/page", otherPublicLookup, hostIps)).resolves.toBeUndefined();
  });
});
