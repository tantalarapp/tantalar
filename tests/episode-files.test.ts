/** The file status of an episode follows the count of missing episodes in the header. */
import { expect, it } from "vitest";
import { episodesWithFiles } from "../apps/server/src/episode-files.js";

const episode = (episodeKey: string, more: object = {}) => ({ episodeKey, title: episodeKey, airDate: "2020-01-01", ...more });
const statuses = (rows: ReturnType<typeof episodesWithFiles>) => Object.fromEntries(rows.map(row => [row.episodeKey, row.fileStatus]));

it("calls only an aired episode of the provider missing", () => {
  const rows = episodesWithFiles([
    episode("S01E01"), episode("S01E02", { local: true }), episode("S01E03"), episode("S01E04", { airDate: undefined }), episode("S01E05", { airDate: "2020" }),
    episode("S01E06", { airDate: "2020-06-01" }), episode("S01E07", { airDate: "2020-06-02" }), episode("S01E08"),
  ], [{ episodeKey: "S01E08" }], "2020-06-01", new Set(["S01E03"]));
  expect(statuses(rows)).toEqual({ S01E01: "missing", S01E02: "none", S01E03: "none", S01E04: "none", S01E05: "none", S01E06: "missing", S01E07: "upcoming", S01E08: "available" });
});

it("puts a file with several episodes in each listed one, and gives it one row of its own when none is listed", () => {
  const partly = { episodeKey: "S02E03-E04" }, unknown = { episodeKey: "S02E10-E11" };
  const rows = episodesWithFiles([episode("S02E03"), episode("S02E12")], [partly, unknown], "2020-06-01");
  expect(rows.map(row => [row.episodeKey, row.files, row.notListed])).toEqual([["S02E03", [partly], undefined], ["S02E10-E11", [unknown], true], ["S02E12", [], undefined]]);
});

it("shows the files of a series without episodes", () => {
  expect(episodesWithFiles([], [{ episodeKey: "S01E02" }, { episodeKey: "S01E01" }], "2020-06-01").map(row => row.episodeKey)).toEqual(["S01E01", "S01E02"]);
});
