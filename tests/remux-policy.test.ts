import { describe, expect, it } from "vitest";
import { isBlurayRemux, type QualityProfile } from "@tantalar/contracts";
import { compareReleases, toCandidate } from "../apps/server/src/acquisition/comparer.js";

describe("Blu-ray remux labels", () => {
  it.each(["BluRay.REMUX", "BLU-RAY Remux", "BDRemux", "UHD.BD.REMUX", "Remux BluRay", "BluRay.HEVC.REMUX", "BluRayRemux"])("recognises %s", source => {
    expect(isBlurayRemux(`Example.2024.2160p.${source}.HDR.mkv`)).toBe(true);
  });
  it.each(["Remux", "UHD REMUX", "BluRay x265", "BDRip", "BRRip REMUX", "WEB-DL REMUX", "WEBRip BluRay REMUX",
    "BluRay REMUX encoded", "BluRay.Remux.BDRip", "BluRay.Remux.DVD", "BluRay.REMUXED", "notBDRemux", "BluRay ISO", "BDMV"])("refuses %s", source => {
    expect(isBlurayRemux(`Example.2024.1080p.${source}`)).toBe(false);
  });
  it("does not use a film title as source evidence", () => {
    expect(isBlurayRemux("Example.BDRemux.1080p")).toBe(true);
    expect(isBlurayRemux("The BluRay.2024.1080p.REMUX")).toBe(false);
    expect(isBlurayRemux("The Web.2024.1080p.BluRay.REMUX")).toBe(true);
    expect(isBlurayRemux("Series.S01E05.The.Web.1080p.BluRay.REMUX.AVC")).toBe(true);
    expect(isBlurayRemux("Example.1999.1080p.BluRay.REMUX.2024.REPACK")).toBe(true);
    expect(isBlurayRemux("Example.1999.WEB-DL.1080p.BluRay.REMUX")).toBe(false);
  });
});

const release = (title: string, mb: number) => toCandidate({
  guid: title, title, sizeBytes: mb * 1024 * 1024, kind: "nzb", categories: [], publishedAt: "2025-01-01T00:00:00Z",
  indexerId: "example", downloadUrl: "https://example.invalid/file",
});
const disc = release("Example 1080p BluRay REMUX AVC", 30000);
const encode = release("Example 1080p BluRay x265", 2000);
const profile: QualityProfile = { name: "hd", preferredQualities: ["1080p"], runtimeMinutes: 100,
  sizeDefinitions: { "1080p": { min: 0, preferred: 25, max: 40 } } };

describe("remux policy", () => {
  it("keeps the normal limit by default and does not apply it to a remux-only profile", () => {
    const candidates = [encode, disc];
    expect(compareReleases({ candidates, profile }).rankedGuids).toEqual([encode.release.guid]);
    expect(compareReleases({ candidates, profile: { ...profile, remuxOnly: true, preferredVideoCodec: "hevc" } }))
      .toMatchObject({ rankedGuids: [disc.release.guid], rejected: [{ guid: encode.release.guid, reason: "bluray_remux_required" }] });
    for (const installedQuality of ["1080p", "2160p", "unknown"]) {
      expect(compareReleases({ candidates, profile: { ...profile, remuxOnly: true, installedQuality, upgradeAllowed: true } }).winnerGuid).toBeNull();
    }
  });
  it("does not need an episode runtime for an unbounded remux rule", () => {
    const { runtimeMinutes: _, ...withoutDuration } = profile;
    const compare = (settings: QualityProfile) => compareReleases({ candidates: [disc], profile: settings });
    const open = { min: 0, preferred: null, max: null };
    expect(compare({ ...withoutDuration, remuxOnly: true }).winnerGuid).toBe(disc.release.guid);
    expect(compare({ ...withoutDuration, remuxSizeDefinitions: { "1080p": open } }).winnerGuid).toBe(disc.release.guid);
    expect(compare({ ...withoutDuration, remuxSizeDefinitions: { "1080p": { ...open, max: 400 } } }).reasons).toContain("no_qualifying_release");
    expect(compare({ ...withoutDuration, sizeDefinitions: { "1080p": open } }).winnerGuid).toBeNull();
  });
  it("uses each source's target and limit in either input order", () => {
    const limit = release("Example 1080p BDRemux", 45000);
    const rules = { ...profile, remuxSizeDefinitions: { "1080p": { min: 100, preferred: 300, max: 400 } } };
    for (const candidates of [[disc, encode, limit], [limit, encode, disc]]) {
      expect(compareReleases({ candidates, profile: rules }).rankedGuids).toEqual([disc.release.guid, encode.release.guid]);
    }
  });
});
