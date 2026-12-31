import { describe, expect, it } from "vitest";
import { qualityText, qualityTier, releaseSource } from "../src/components/QualityTag";
import { describeAutoSearch } from "../src/shell/auto-search";
import { libraryStatus } from "../src/shell/DiscoverResult";
import { discoverPrefill } from "../src/shell/discover-request";

describe("quality tags", () => {
  it("puts files, releases and profiles on one scale and keeps unknown values honest", () => {
    expect(["2160p", "UHD", "4K"].map(qualityTier)).toEqual(["uhd", "uhd", "uhd"]);
    expect(["1080p", "hd"].map(qualityTier)).toEqual(["fhd", "fhd"]);
    expect(qualityTier("720p")).toBe("hd");
    expect(qualityTier("480p")).toBe("sd");
    expect(qualityTier("any")).toBe("any");
    expect(["", null, "unknown", "Kids profile"].map(qualityTier)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
    expect(qualityText("2160")).toBe("2160p");
    expect(qualityText("uhd")).toBe("UHD");
    expect(qualityText("")).toBe("Unknown");
    expect(qualityText("Kids profile")).toBe("Kids profile");
  });

  it("reads the media source from a release name and returns null when the name has none", () => {
    expect(releaseSource("Film.2026.2160p.UHD.BluRay.REMUX.HDR-FGT")).toBe("Remux");
    expect(releaseSource("Film.2026.1080p.BluRay.x264-GRP")).toBe("Blu-ray");
    expect(releaseSource("Film.2026.2160p.AMZN.WEB-DL.DDP5.1")).toBe("WEB-DL");
    expect(releaseSource("Film.2026.1080p.WEBRip.x265")).toBe("WEBRip");
    expect(releaseSource("Show.S01E01.720p.HDTV.x264")).toBe("HDTV");
    expect(releaseSource("Show.S01E01.1080p.WEB.h264-GRP")).toBe("WEB-DL");
    expect(releaseSource("Film 2026 1080p x264")).toBeNull();
  });
});

describe("Discover", () => {
  it("reads a header search prefill from the hash", () => {
    expect(discoverPrefill("#/admin/media/discover?q=The%20Elf&type=movie")).toEqual({ query: "The Elf", kind: "movie" });
    expect(discoverPrefill("#/admin/media/discover?q=Elf&type=other")).toEqual({ query: "Elf", kind: "all" });
    expect(discoverPrefill("#/admin/media/discover?q=E")).toBeNull();
    expect(discoverPrefill("#/admin/media/discover")).toBeNull();
    expect(discoverPrefill(`#/admin/media/discover?q=${"a".repeat(300)}`)?.query).toHaveLength(200);
  });

  it("names the library status of each result", () => {
    const identity = { kind: "movie" as const, provider: "tmdb", externalId: "1" };
    expect(libraryStatus({ kind: "movie" }, undefined)).toBe("Available to add");
    expect(libraryStatus({ kind: "movie" }, { ...identity, acquisitionState: "available" })).toBe("In library");
    expect(libraryStatus({ kind: "movie" }, { ...identity, acquisitionState: "wanted" })).toBe("Managed, no file");
    expect(libraryStatus({ kind: "series" }, { ...identity, kind: "series", acquisitionState: "wanted" })).toBe("Managed, episodes missing");
  });
});

describe("automatic search notices", () => {
  const attempt = { itemKey: "movie:1", versionId: "default", searched: true } as const;

  it("names the queued release or the refusal", () => {
    expect(describeAutoSearch("Elf", "movie", { attempts: [{ ...attempt, outcome: "grabbed", release: { title: "Elf.2003.2160p.WEB-DL", quality: "2160p" } }], remaining: 0 }))
      .toEqual({ severity: "success", message: "Queued Elf.2003.2160p.WEB-DL (2160p) for Elf." });
    expect(describeAutoSearch("Elf", "movie", { refused: "unmonitored", attempts: [], remaining: 0 }).severity).toBe("warning");
    expect(describeAutoSearch("Elf", "movie", { refused: "nothing-wanted", attempts: [], remaining: 0 }).message).toMatch(/does not replace files/);
    expect(describeAutoSearch("Elf", "movie", { refused: "no-indexer" as never, attempts: [], remaining: 0 }))
      .toEqual({ severity: "error", message: "No indexer can search for Elf. Add an indexer in Acquisition → Indexers, or turn on automatic search for one." });
    expect(describeAutoSearch("Elf", "movie", { attempts: [{ ...attempt, outcome: "active" }], remaining: 0 }).message).toMatch(/already active/);
    expect(describeAutoSearch("Elf", "movie", { attempts: [{ ...attempt, outcome: "indexers-failed" }], remaining: 0 }).severity).toBe("error");
  });

  it("explains postponed episode searches without telling the user to retry", () => {
    const result = describeAutoSearch("Show", "series", {
      attempts: ["S01E01", "S01E02"].map(episodeKey => ({
        ...attempt, episodeKey, outcome: "skipped", deferred: true, reason: "Indexers paused.",
      })), remaining: 3,
    });
    expect(result.message).toContain("2 episodes waiting for the next indexer search. Indexers paused.");
    expect(result.message).not.toContain("Run Auto search again");
  });

  it("summarises a series search and the episodes left over", () => {
    const result = describeAutoSearch("Show", "series", {
      attempts: [
        { ...attempt, episodeKey: "S01E01", outcome: "grabbed", release: { title: "a", quality: "1080p" } },
        { ...attempt, episodeKey: "S01E02", outcome: "no-release" },
      ],
      remaining: 3,
    });
    expect(result).toEqual({
      severity: "success",
      message: "Show: Queued 1 episode, 1 episode without an eligible release. 3 more wanted episodes remain. Run Auto search again.",
    });
  });
});
