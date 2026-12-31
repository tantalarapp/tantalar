import { describe, expect, it } from "vitest";
import { renderMediaName } from "@tantalar/contracts";
import { releaseNameParts } from "../apps/server/src/release-name.js";

describe("facts of a release name", () => {
  it.each([
    ["The.Italian.Job.1969.1080p.BluRay.x264-GRP", { codec: "H264", releaseGroup: "GRP" }],
    ["The.French.Dispatch.2021.MULTi.2160p.WEB-DL.DDP5.1.H.265-GRP.mkv", { codec: "HEVC", language: "Multi", releaseGroup: "GRP" }],
    ["Alien.1979.Theatrical.1080p.Blu-Ray", { edition: "Theatrical" }],
    ["Show.S02E03.The.German.Affair.1080p.WEB-DL.AV1", { codec: "AV1" }],
    ["Show.S02E03.1080p.WEB.H264.GERMAN.SUBS-GRP", { codec: "H264", releaseGroup: "GRP" }],
    ["Movie.2020.1080p.BluRay.DTS-HD", {}],
    ["Example.2024.1080p.HVC1", { codec: "HEVC" }],
    ["Example.2024.1080p.AVC1", { codec: "H264" }],
    ["Example.2024.1080p.x.265", { codec: "HEVC" }],
    ["Example.2024.1080p-HEVC", { codec: "HEVC" }],
    ["Example.2024.1080p.x264.HEVC", {}],
    ["Example.2024.1080p.HEVC.AV1", {}],
    ["Example.2024.1080p.HEVC.x.266", {}],
    ["Example.2024.1080p.DDP5.1x264", { codec: "H264" }],
    ["Example.2024.1080p.x 265", { codec: "HEVC" }],
    ["AVC.2024.1080p", {}],
    ["Spider-Man", {}],
    ["1917.2019.1080p.x264-GRP[ettv]", { codec: "H264", releaseGroup: "GRP" }],
  ])("reads %s", (title, parts) => {
    expect(releaseNameParts(title)).toEqual(parts);
  });
});

describe("a file name with values that are not known", () => {
  const values = { title: "(500) Days - A Story", year: "", quality: "unknown", codec: "", group: "", language: "", edition: "", series: "Show", seasonPad2: "01" };
  it.each([
    ["{title} ({year})", "(500) Days - A Story"],
    ["{title} ({year}) {quality}", "(500) Days - A Story unknown"],
    ["{title} [{quality}] [{codec} {language}]", "(500) Days - A Story"],
    ["{series} [{codec} S{seasonPad2}] - {group}", "Show [S01]"],
    ["{series} {codec} - S{seasonPad2}", "Show - S01"],
    ["{series} - {codec} - S{seasonPad2}", "Show - S01"],
    ["{series}.{year}.S{seasonPad2}-{group}", "Show.S01"],
    ["{codec}", "unknown"],
  ])("renders %s", (template, name) => {
    expect(renderMediaName(template, values)).toBe(name);
  });

  it("does not change a name when all values are known", () => {
    expect(renderMediaName("{title}  ({year}) - {codec} ", { title: "A: B", year: "2020", codec: "H264" })).toBe("A  B  (2020) - H264 ");
  });
});
