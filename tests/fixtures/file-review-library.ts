/**
 * An invented movie library with file issues over many pages, for the tests of Review all fixes and for its demo server.
 * All files are small text files in the given folder.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LibraryRepository, MediaCatalogRepository } from "@tantalar/db";
import type { Kernel } from "../../apps/server/src/kernel.js";

const FIRST = ["Amber", "Broken", "Crimson", "Distant", "Eastern", "Fallen", "Golden", "Hidden", "Iron", "Jagged", "Last", "Midnight", "Northern", "Paper", "Quiet", "Silver"];
const SECOND = ["Anchor", "Bridge", "Canyon", "Doorway", "Echo", "Forest", "Garden", "Harbour", "Island", "Junction", "Kingdom", "Lantern", "Meadow", "Orchard", "Parade", "River"];

export interface ReviewLibrary {
  libraryId: string;
  root: string;
  /** File ids by group. `name`, `folder` and `both` can move. All other groups stay in place. */
  ids: Record<"name" | "folder" | "both" | "correct" | "duplicate" | "shared" | "occupied" | "subtitle", string[]>;
}

export async function createReviewLibrary({ container }: Pick<Kernel, "container">, libraries: LibraryRepository, catalog: MediaCatalogRepository, root: string, counts = { name: 170, folder: 20, both: 50, correct: 6 }): Promise<ReviewLibrary> {
  await mkdir(root, { recursive: true });
  const libraryId = (await libraries.create({ name: "Movies", kind: "movie", rootPath: root })).id;
  const movies = container.resolve("dev.tantalar.capability.automation.movies");
  const ids: ReviewLibrary["ids"] = { name: [], folder: [], both: [], correct: [], duplicate: [], shared: [], occupied: [], subtitle: [] };
  let next = 0;
  const movie = async (title?: string, year?: number, externalId?: string) => {
    const index = next++;
    const named = { title: title ?? `${FIRST[index % 16]} ${SECOND[Math.floor(index / 16) % 16]}`, year: year ?? 1960 + index % 60 };
    const { movieId } = await movies.invoke("add-movie", { ...named, monitored: false, ...(externalId ? { provider: "tmdb", externalId } : {}) }) as { movieId: string };
    return { ...named, movieId, label: `${named.title} (${named.year})` };
  };
  const add = async (group: keyof ReviewLibrary["ids"], movieId: string, path: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `video ${path}`);
    ids[group].push((await catalog.put({ libraryId, itemKey: movieId, path: join(root, path), quality: "1080p", method: "existing", sourceHash: path })).record.fileId);
  };
  for (let index = 0; index < counts.name; index++) { const { movieId, label } = await movie(); await add("name", movieId, `${label}/${label} Bluray-1080p.mkv`); }
  for (let index = 0; index < counts.folder; index++) { const { movieId, label, title } = await movie(); await add("folder", movieId, `${title}/${label} 1080p.mkv`); }
  for (let index = 0; index < counts.both; index++) { const { movieId, label, title } = await movie(); await add("both", movieId, `${title}/${label} WEBDL-1080p.mkv`); }
  for (let index = 0; index < counts.correct; index++) { const { movieId, label } = await movie(); await add("correct", movieId, `${label}/${label} 1080p.mkv`); }

  // Two copies of one movie.
  const copies = await movie("The Cartographer and the Extraordinary Voyage Beyond the Seventh Lighthouse", 2014);
  await add("duplicate", copies.movieId, `${copies.label}/first copy.mkv`);
  await add("duplicate", copies.movieId, `${copies.label}/second copy.mkv`);
  // Two different movies with the same title and year share one target.
  await add("shared", (await movie("Signal Zero", 2003, "990000001")).movieId, "signal one.mkv");
  await add("shared", (await movie("Signal Zero", 2003, "990000002")).movieId, "signal two.mkv");
  // A file that the catalog does not know has the target name.
  const occupied = await movie("Winter Station", 1999);
  await add("occupied", occupied.movieId, `${occupied.label}/${occupied.label} DVD.mkv`);
  await writeFile(join(root, occupied.label, `${occupied.label} 1080p.mkv`), "other video");
  // A rename would leave the subtitle behind.
  const subtitle = await movie("Copper Valley", 2008);
  await add("subtitle", subtitle.movieId, `${subtitle.label}/${subtitle.label} DVD.mkv`);
  await writeFile(join(root, subtitle.label, `${subtitle.label} DVD.en.srt`), "subtitle");
  return { libraryId, root, ids };
}
