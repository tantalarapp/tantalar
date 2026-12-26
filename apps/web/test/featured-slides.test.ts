import { expect, it } from "vitest";
import { pickFeaturedSlides } from "../src/media/items";

const series = { kind: "series", title: "Foundation", libraryId: "tv" } as const;
const first = { ...series, fileId: "one", itemKey: "foundation/S01E01", artworkUrl: "/poster" };
const second = { ...series, fileId: "two", itemKey: "foundation/S01E02" };
const other = { ...first, title: "24", fileId: "24", itemKey: "24:S01E01" };
const resume = { fileId: second.fileId, positionMs: 60_000, durationMs: 600_000 };

it("resumes the right episode on the first slide and keeps the series poster", () => {
  const [slide] = pickFeaturedSlides([first, second, other], [resume]);
  expect(slide).toMatchObject({ item: { fileId: "two", artworkUrl: "/poster" }, resume });
});

it("keeps a series when only a later episode has artwork", () => {
  const slides = pickFeaturedSlides([other, second, first], []);
  expect(slides.map(slide => slide.item.fileId)).toEqual(["24", "one"]);
});
