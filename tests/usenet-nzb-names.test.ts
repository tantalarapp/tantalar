import { describe, expect, it } from "vitest";
import { nzbOutputFileName, parseNzb } from "../plugins/usenet-native/src/engine.js";

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

describe("quoted file names in NZB subjects", () => {
  it.each([
    [`"Grey's.Anatomy.S01E01.1080p.mkv" yEnc (1/50)`, "Grey's.Anatomy.S01E01.1080p.mkv"],
    [`[01/30] - "Grey's.Anatomy.S01E01.part01.rar" yEnc (1/50)`, "Grey's.Anatomy.S01E01.part01.rar"],
    [`"file.part01.rar" - "Movie.2020.1080p.WEB.h264" yEnc (1/50)`, "file.part01.rar"],
    [`"Movie.2020.1080p.WEB.h264" - "file.part01.rar" yEnc (1/50)`, "file.part01.rar"],
    [`Ocean's Eleven - "file.mkv" yEnc (1/50)`, "file.mkv"],
    [`"Ocean's Eleven" - "file.mkv" yEnc (1/50)`, "file.mkv"],
  ])("reads the name between the double quotes of %s", (subject, name) => {
    expect(nzbOutputFileName(subject)).toBe(name);
  });

  it("accepts a multipart release with an apostrophe in its name", () => {
    const file = (part: string) => `<file subject="${xml(`[1/3] - "Grey's.Anatomy.S01E01.${part}" yEnc (1/1)`)}"><segments><segment bytes="1" number="1">${part}@x</segment></segments></file>`;
    expect(parseNzb(`<nzb>${file("part01.rar")}${file("part02.rar")}${file("par2")}</nzb>`).files.map(f => f.fileName))
      .toEqual(["Grey's.Anatomy.S01E01.part01.rar", "Grey's.Anatomy.S01E01.part02.rar", "Grey's.Anatomy.S01E01.par2"]);
  });

  it("ignores an unsafe part after the file name", () => {
    expect(nzbOutputFileName(`"safe.mkv" "../evil.mkv" yEnc (1/1)`)).toBe("safe.mkv");
  });

  it("still accepts single quotes, a name without an extension and quotes in a longer subject", () => {
    expect(nzbOutputFileName(`poster 'movie.mkv' yEnc (1/50)`)).toBe("movie.mkv");
    expect(nzbOutputFileName(`"3f9a0c" yEnc (1/50)`)).toBe("3f9a0c");
    expect(nzbOutputFileName(`poster "movie.mkv" 700 MB yEnc (1/50)`)).toBe("movie.mkv");
  });

  it.each([`"../Grey's.mkv" yEnc (1/1)`, `"Grey's/file.mkv" yEnc (1/1)`, `"/etc/Grey's.mkv" yEnc (1/1)`, `"Grey's\\file.mkv" yEnc (1/1)`, `"../evil.mkv" "safe.mkv" yEnc (1/1)`])(
    "refuses %s, which leaves the job folder", subject => {
      expect(() => nzbOutputFileName(subject)).toThrow(/unsafe output filename/);
    });
});

describe("file names in NZB subjects without quotes", () => {
  it.each([
    ["Show.S01E01.1080p.mkv yEnc (1/50)", "Show.S01E01.1080p.mkv"],
    ["[01/10] - Show.S01E01.1080p.mkv yEnc (1/50)", "Show.S01E01.1080p.mkv"],
    ["file.mkv (1/50) 1.2GB", "file.mkv"],
    ["file.mkv yEnc (1/50) 1.2 GB", "file.mkv"],
    ["My yEnc test.mkv (1/2)", "My yEnc test.mkv"],
    ["My yEnc test.mkv yEnc (1/2)", "My yEnc test.mkv"],
    ["file.mkv yEnc", "file.mkv"],
    ["(01/10) Show.S01E01.1080p.mkv (1/50)", "Show.S01E01.1080p.mkv"],
    ["Posted by me [01/10] - Show.S01E01.part01.rar yEnc (1/50) 734003200", "Show.S01E01.part01.rar"],
    ["[01/10] - Grey's Anatomy S01E01.mkv yEnc (1/50)", "Grey's Anatomy S01E01.mkv"],
  ])("reads the file name of %s", (subject, name) => {
    expect(nzbOutputFileName(subject)).toBe(name);
  });

  it("keeps a plain name, also with spaces or with yEnc in it", () => {
    expect(nzbOutputFileName("Show S01E01.mkv (1/50)")).toBe("Show S01E01.mkv");
    expect(nzbOutputFileName("movie.zip")).toBe("movie.zip");
    expect(nzbOutputFileName("My.yEnc.Test.mkv yEnc (1/50)")).toBe("My.yEnc.Test.mkv");
  });

  it.each(["../escape.mkv yEnc (1/1)", "[01/10] - ../escape.mkv yEnc (1/1)", "[01/10] - folder/file.mkv yEnc (1/1)", "folder/[01/10] ../file.mkv yEnc (1/1)", "[01/10] yEnc (1/1)"])(
    "refuses %s, which has no safe file name", subject => {
      expect(() => nzbOutputFileName(subject)).toThrow(/unsafe output filename/);
    });
});

const SEGMENTS = '<segments><segment bytes="10" number="1">a@example.invalid</segment></segments>';

it.each([
  ["files without an end", '<file subject="a.mkv">', 40_000, ""],
  ["file tags without an end", "<file ", 20_000, ""],
  ["subjects without an end", '<file subject="a.mkv ', 1_000, ""],
  ["segments without an end", "<segment ", 20_000, "</file>"],
])("refuses a damaged NZB with many %s quickly", (_name, part, count, end) => {
  const started = performance.now();
  expect(() => parseNzb(`<nzb><file subject="a.mkv">${part.repeat(count)}${end}`)).toThrow(/^nzb /);
  expect(performance.now() - started).toBeLessThan(500);
}, 120_000);

it.each([
  ["without a name in quotes", `${"x(1/1)".repeat(20_000)}.z`],
  ["with a name in quotes", `"a.mkv" ${"(1/1)".repeat(20_000)}\nx`],
])("refuses an NZB with a very long subject %s quickly", (_name, subject) => {
  const started = performance.now();
  expect(() => parseNzb(`<nzb><file subject="${subject.replaceAll('"', "&quot;")}">${SEGMENTS}</file></nzb>`)).toThrow("nzb contains a subject that is too long");
  expect(performance.now() - started).toBeLessThan(500);
}, 120_000);

it("reads a subject with a tag end in it, and skips a file that has no subject", () => {
  const parsed = parseNzb(`<nzb><file poster="a < b" date="1">${SEGMENTS}</file><files/>
    <file poster="p" subject="A > B &quot;one.mkv&quot; (1/1)" date="1"><groups><group>alt.test</group></groups>${SEGMENTS}</file>
    <file subject="two.par2">${SEGMENTS}</file></nzb>`);
  expect(parsed.name).toBe('A > B "one.mkv"');
  expect(parsed.files.map(file => [file.subject, file.fileName, file.groups, file.segments.length])).toEqual([
    ['A > B "one.mkv" (1/1)', "one.mkv", ["alt.test"], 1], ["two.par2", "two.par2", [], 1]]);
});
