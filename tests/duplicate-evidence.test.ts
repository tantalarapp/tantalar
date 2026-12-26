import { describe, expect, it } from "vitest";
import { duplicateGroups, duplicateReason, type DuplicateRow } from "../apps/server/src/duplicate-evidence.js";

let next = 0;
const row = (path: string, input: Partial<DuplicateRow> = {}): DuplicateRow => ({
  libraryId: "lib", fileId: `f${next++}`, path, itemKey: `existing:${next}`, versionId: "default", method: "existing", sourceHash: `h${next}`, ...input });
const movies = "/media/Movies/The Odyssey (2026)";

describe("duplicate evidence", () => {
  it("links unmatched movie siblings with one title, year and edition", () => {
    const proper = row(`${movies}/The Odyssey (2026) Bluray-2160p Proper.mkv`);
    const plain = row(`${movies}/The Odyssey (2026) 2160p.mkv`);
    expect(duplicateReason(proper, plain)).toBe("name");
    expect(duplicateReason(plain, proper)).toBe("name");
    // The imported copy and an unmatched sibling.
    expect(duplicateReason(row(`${movies}/The Odyssey (2026) WEBDL-1080p.mkv`, { itemKey: "movie-the-odyssey-2026" }), proper)).toBe("name");
    expect(duplicateReason(proper, proper)).toBeUndefined();
  });

  it("keeps editions, years, folders, libraries and versions apart", () => {
    const base = row(`${movies}/The Odyssey (2026) 2160p.mkv`);
    expect(duplicateReason(base, row(`${movies}/The Odyssey (2026) Extended 2160p.mkv`))).toBeUndefined();
    expect(duplicateReason(base, row(`${movies}/The Odyssey {edition-IMAX} (2026).mkv`))).toBeUndefined();
    expect(duplicateReason(base, row(`${movies}/The Odyssey (1997) 2160p.mkv`))).toBeUndefined();
    expect(duplicateReason(base, row(`/media/Movies/Other/The Odyssey (2026) 2160p.mkv`))).toBeUndefined();
    expect(duplicateReason(base, row(base.path.replace("2160p", "1080p"), { libraryId: "other" }))).toBeUndefined();
    expect(duplicateReason(base, row(base.path.replace("2160p", "1080p"), { versionId: "4k" }))).toBeUndefined();
    // No year is no strong name signal.
    expect(duplicateReason(row(`${movies}/The Odyssey.mkv`), row(`${movies}/The Odyssey 1080p.mkv`))).toBeUndefined();
    // Two matched items stay separate identities.
    expect(duplicateReason(row(`${movies}/The Odyssey (2026) a.mkv`, { itemKey: "movie-a" }), row(`${movies}/The Odyssey (2026) b.mkv`, { itemKey: "movie-b" }))).toBeUndefined();
  });

  it("reads the number in a title as a part of the title when the folder states the release year", () => {
    const folder = "/media/Movies/Blade Runner 2049 (2017)";
    const dated = row(`${folder}/Blade Runner 2049 (2017) 2160p.mkv`);
    expect(duplicateReason(dated, row(`${folder}/Blade Runner 2049.mkv`))).toBe("name");
    expect(duplicateReason(dated, row(`${folder}/Blade Runner 2049 Final Cut 1080p.mkv`))).toBeUndefined();
    expect(duplicateReason(dated, row(`${folder}/Blade Runner 1982.mkv`))).toBeUndefined();
  });

  it("links episodes only on the same show and exact episode numbers", () => {
    const show = "/media/TV/Show/Season 01";
    const e1 = row(`${show}/Show S01E01 720p.mkv`);
    expect(duplicateReason(e1, row(`${show}/Show.S01E01.PROPER.1080p.mkv`))).toBe("name");
    expect(duplicateReason(e1, row(`/media/TV/Show/Show - S01E01 - Pilot.mkv`))).toBe("name");
    expect(duplicateReason(e1, row(`${show}/Show S01E02 720p.mkv`))).toBeUndefined();
    expect(duplicateReason(e1, row(`${show}/Show S01E01E02 720p.mkv`))).toBeUndefined();
    expect(duplicateReason(e1, row(`${show}/Show S02E01 720p.mkv`))).toBeUndefined();
    // The same folder alone is no signal.
    expect(duplicateReason(row("/media/TV/inbox/Alpha S01E01.mkv"), row("/media/TV/inbox/Beta S01E01.mkv"))).toBeUndefined();
    expect(duplicateReason(e1, row(`${show}/Show S01E01 720p.mkv`, { itemKey: "series-show:S01E01" }))).toBe("name");
    expect(duplicateReason(row("a.mkv", { itemKey: "series-show:S01E01" }), row("b.mkv", { itemKey: "series-show:S01E01" }))).toBe("item");
    expect(duplicateReason(row("a.mkv", { itemKey: "series-show:S01E01" }), row("b.mkv", { itemKey: "series-show:S01E02" }))).toBeUndefined();
  });

  it("links a yearless unmatched copy to its matched sibling in a title folder", () => {
    const root = "/media/Movies";
    // A yearless copy beside a dated, matched file in its title folder.
    for (const [folder, dated, plainName, itemKey] of [
      ["Rv", "RV (2006) Bluray-1080p.mp4", "Rv.mp4", "movie-rv-2006"],
      ["The Revenant", "The Revenant (2015) Bluray-1080p.mp4", "The Revenant.mp4", "movie-the-revenant-2015"],
      ["Spooks The Greater Good", "Spooks The Greater Good (2015) Bluray-1080p.mp4", "Spooks The Greater Good.mp4", "movie-spooks-the-greater-good-2015"],
    ] as const) {
      const matched = row(`${root}/${folder}/${dated}`, { itemKey }), copy = row(`${root}/${folder}/${plainName}`);
      expect(duplicateReason(copy, matched), folder).toBe("name");
      const groups = duplicateGroups([matched, copy]);
      expect(groups.get(copy.fileId), folder).toMatch(/^[a-f0-9]{16}$/);
      expect(groups.get(matched.fileId), folder).toBe(groups.get(copy.fileId));
    }
    const matched = row(`${root}/Rv/RV (2006) Bluray-1080p.mp4`, { itemKey: "movie-rv-2006" });
    // Not a title folder, an edition, another title, or two unmatched files.
    expect(duplicateReason(row(`${root}/inbox/Rv.mp4`), row(`${root}/inbox/RV (2006).mp4`, { itemKey: "movie-rv-2006" }))).toBeUndefined();
    expect(duplicateReason(row(`${root}/Rv/Rv Extended.mp4`), matched)).toBeUndefined();
    expect(duplicateReason(row(`${root}/Rv/Rv Two.mp4`), matched)).toBeUndefined();
    expect(duplicateReason(row(`${root}/Rv/Rv.mp4`), row(`${root}/Rv/RV (2006).mp4`))).toBeUndefined();
    expect(duplicateReason(row(`${root}/Rv (2007)/Rv.mp4`), row(`${root}/Rv (2007)/RV (2006).mp4`, { itemKey: "movie-rv-2006" }))).toBeUndefined();
    // A folder that states two years, or two matched items, is ambiguous.
    const copy = row(`${root}/Rv/Rv.mp4`);
    expect(duplicateGroups([matched, copy, row(`${root}/Rv/RV (2021) 720p.mp4`)]).has(copy.fileId)).toBe(false);
    expect(duplicateGroups([matched, copy, row(`${root}/Rv/RV (2006) 720p.mp4`, { itemKey: "movie-rv-other" })]).has(copy.fileId)).toBe(false);
  });

  it("keeps episodes with conflicting years apart", () => {
    const office = "/media/TV_Shows/The Office (2005)/Season 6";
    expect(duplicateReason(row(`${office}/The Office - S06E01 - the office.mkv`, { itemKey: "series-the-office:S06E01" }),
      row(`${office}/The Office (2015) - S06E01 - TBA WEBDL-1080p.mkv`))).toBeUndefined();
    expect(duplicateReason(row(`${office}/The Office - S06E01.mkv`), row(`${office}/The Office (2005) - S06E01 1080p.mkv`))).toBe("name");
    expect(duplicateReason(row("/media/TV_Shows/The Office/Season 6/The Office (2015) - S06E01 - TBA WEBDL-1080p.mkv"),
      row(`${office}/The Office - S06E01.mkv`))).toBeUndefined();
  });

  it("keeps item and content signals", () => {
    expect(duplicateReason(row("/a.mkv", { itemKey: "movie-x" }), row("/b.mkv", { itemKey: "movie-x" }))).toBe("item");
    expect(duplicateReason(row("/a.mkv", { itemKey: "movie-x", method: "copy", sourceHash: "s" }), row("/b.mkv", { itemKey: "movie-y", method: "hardlink", sourceHash: "s" }))).toBe("content");
    expect(duplicateReason(row("/a.mkv", { sourceHash: "s" }), row("/b.mkv", { sourceHash: "s" }))).toBeUndefined();
  });

  it("groups rows in linear time with stable opaque IDs", () => {
    const proper = row(`${movies}/The Odyssey (2026) Bluray-2160p Proper.mkv`), plain = row(`${movies}/The Odyssey (2026) 2160p.mkv`);
    const a = row(`${movies}/The Odyssey (2026) a.mkv`, { itemKey: "movie-a" }), b = row(`${movies}/The Odyssey (2026) b.mkv`, { itemKey: "movie-b" });
    const groups = duplicateGroups([proper, plain, a, b]);
    // An ambiguous name never joins two matched items; the unmatched files still group.
    expect(groups.get(proper.fileId)).toMatch(/^[a-f0-9]{16}$/);
    expect(groups.get(plain.fileId)).toBe(groups.get(proper.fileId));
    expect(groups.has(a.fileId) || groups.has(b.fileId)).toBe(false);
    expect(duplicateGroups([plain, proper]).get(plain.fileId)).toBe(groups.get(proper.fileId));

    const rows: DuplicateRow[] = [];
    for (let index = 0; index < 8600; index++) {
      const show = Math.floor(index / 100), episode = String(index % 100 + 1).padStart(2, "0");
      rows.push(row(`/media/TV/Bench ${show}/Season 01/Bench ${show} S01E${episode}.mkv`, { itemKey: `series-bench-${show}:S01E${episode}` }));
    }
    rows.push(row(rows[0]!.path.replace(".mkv", " PROPER.mkv")));
    const started = performance.now();
    const many = duplicateGroups(rows);
    expect(performance.now() - started).toBeLessThan(2000);
    expect([...many.keys()].sort()).toEqual([rows[0]!.fileId, rows.at(-1)!.fileId].sort());
  });
});

describe("conservative duplicate names", () => {
  it.each([
    ["The Daily Show - 2024-01-15 - Guest A", "The Daily Show - 2024-01-16 - Guest B"],
    ["Doctor Who (2005) - 1x01 - Rose", "Doctor Who (2005) - 1x02 - End"],
    ["Show (2005) - S01E00", "Show (2005) - S02E00"],
    ["Show (2005) - S01E01-E10", "Show (2005) - S01E11-E20"],
    ["Doctor.Who.2005.S01E01", "Doctor.Who.2024.S01E01"],
    ["Show {tmdb-123} S01E01", "Show {tmdb-456} S01E01"],
    ["LOTR (2001) CD1", "LOTR (2001) CD2"],
    ["LOTR (2001) Disc 1", "LOTR (2001) Disc 2"],
    ["LOTR (2001) Part 1", "LOTR (2001) Part 2"],
  ])("separates %s from %s", (a, b) => {
    const pair = [row(`/lib/inbox/${a}.mkv`), row(`/lib/inbox/${b}.mkv`)] as const;
    expect(duplicateReason(...pair)).toBeUndefined();
    expect(duplicateGroups(pair).size).toBe(0);
  });

  it("does not call a trailer or an extra a duplicate of its film", () => {
    const dir = "/m/Inception (2010)", itemKey = "movie-inception-2010";
    const film = row(`${dir}/Inception (2010).mkv`, { itemKey });
    expect(duplicateGroups([film, row(`${dir}/Inception (2010)-trailer.mkv`), row(`${dir}/Extras/Inception (2010).mkv`)]).size).toBe(0);
    // Earlier versions could give the trailer the match of the film.
    expect(duplicateGroups([film, row(`${dir}/Inception (2010)-trailer.mkv`, { itemKey })]).size).toBe(0);
    expect(duplicateReason(film, row(`${dir}/Inception (2010) 2160p.mkv`))).toBe("name");
  });

  it("uses explicit episode years before folder years", () => {
    const dir = "/TV/The Office (2005)/Season 6";
    expect(duplicateReason(row(`${dir}/The Office - S06E01.mkv`, { itemKey: "series-office:S06E01" }),
      row(`${dir}/The.Office.2015.S06E01.mkv`))).toBeUndefined();
  });

  it("keeps edition evidence after resolution and counts each tag once", () => {
    expect(duplicateReason(row("/Rv/RV (2006) Bluray-1080p.mp4", { itemKey: "movie-rv-2006" }),
      row("/Rv/Rv 1080p Extended.mp4"))).toBeUndefined();
    expect(duplicateReason(row("/Rv/RV (2006) {edition-Extended}.mp4"), row("/Rv/RV {edition-Extended} (2006).mp4"))).toBe("name");
  });

  it("normalizes title folder separators like file names", () => {
    expect(duplicateReason(row("/The.Revenant/The.Revenant.2015.mp4", { itemKey: "movie-the-revenant" }),
      row("/The.Revenant/The.Revenant.mp4"))).toBe("name");
  });
});
