/**
 * Quality of existing library files.
 *
 * A scan records one clear resolution label from the file name, for new
 * files and for unchanged files catalogued earlier: `2160p` for
 * `Violent Night (2022) Bluray-2160p.mkv`. Ambiguous names stay
 * unknown, so the upgrade safeguard still refuses to replace them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import { migrate, openDatabase, LibraryRepository, MediaCatalogRepository, type Db, type MediaCatalogRecord } from "@tantalar/db";
import { detectFileQuality } from "@tantalar/contracts";
import { mkdtempSync, cleanupTempDirectories } from "./support/temp-directory.js";
import { EventBus } from "../apps/server/src/events.js";
import { LibraryService } from "../apps/server/src/library.js";
import { QualitySettings, defaultQualityConfiguration, qualityUpgradeReason } from "../apps/server/src/quality-settings.js";
import { compareReleases } from "../apps/server/src/acquisition/comparer.js";

const VIOLENT_NIGHT = "Violent Night (2022) Bluray-2160p.mkv";

let db: Kysely<Db>;
let dir: string;
let mediaCatalog: MediaCatalogRepository;
let service: LibraryService;
const upserts: MediaCatalogRecord[] = [];

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-quality-")));
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(dir, "t.db") });
  await migrate(db);
  mediaCatalog = new MediaCatalogRepository(db);
  service = new LibraryService({
    bus: new EventBus(db),
    libraries: new LibraryRepository(db),
    mediaCatalog,
    onCatalogUpsert: async (record) => { upserts.push(record); },
  });
});
afterAll(async () => {
  await db.destroy();
  cleanupTempDirectories();
});

async function library(name: string, files: string[]) {
  const root = join(dir, name);
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "video");
  }
  mkdirSync(root, { recursive: true });
  return service.create({ name, rootPath: root, kind: "movie" });
}
const byName = async (libraryId: string) => new Map((await service.catalogList(libraryId)).map(row => [row.path.split("/").pop()!, row]));

describe("detectFileQuality", () => {
  it("accepts one clear resolution label in the file name", () => {
    expect(detectFileQuality(VIOLENT_NIGHT)).toBe("2160p");
    expect(detectFileQuality(`Violent Night (2022)/${VIOLENT_NIGHT}`)).toBe("2160p");
    expect(detectFileQuality("Film.2026.1080p.WEB-DL.x264.mkv")).toBe("1080p");
    expect(detectFileQuality("film_720p_bluray.MP4")).toBe("720p");
    expect(detectFileQuality("Film 2160p UHD BluRay.mkv")).toBe("2160p");
    expect(detectFileQuality("Film 4K/Film 2160p.mkv")).toBe("2160p");
    expect(detectFileQuality("Film 2160p/Film 2160p HDR.mkv")).toBe("2160p");
  });

  it("returns unknown for missing, conflicting or ambiguous labels", () => {
    expect(detectFileQuality("Violent Night (2022).mkv")).toBe("unknown");
    expect(detectFileQuality("Film 2160p 1080p.mkv")).toBe("unknown");
    expect(detectFileQuality("Film 4K Remastered 1080p.mkv")).toBe("unknown");
    expect(detectFileQuality("Film UHD.mkv")).toBe("unknown");
    expect(detectFileQuality("Film 4K.mkv")).toBe("unknown");
    expect(detectFileQuality("Film 1080p60.mkv")).toBe("unknown");
    for (const name of ["Film.2019.1080p.UHDRip.x265-GRP.mkv", "Film.2019.1080p.4KRip.mkv", "Film.2019.UHDBD.1080p.mkv", "Film.2019.UltraHD.1080p.mkv", "Film.2019.Ultra.HD.1080p.mkv", "Film.2019.4K60.1080p.mkv"]) {
      expect(detectFileQuality(name)).toBe("unknown");
    }
    expect(detectFileQuality("Film x2160p.mkv")).toBe("unknown");
    expect(detectFileQuality("Film (2022) 1080p/Film 2160p.mkv")).toBe("unknown");
    expect(detectFileQuality("Film 4K/Film 1080p.mkv")).toBe("unknown");
    // A label only in the folder name is not evidence about this file.
    expect(detectFileQuality("Film (2022) 2160p/Film.mkv")).toBe("unknown");
  });
});

describe("library scan quality", () => {
  it("records a clear label for a new file and keeps ambiguous files unknown", async () => {
    const lib = await library("Movies-1080p", [
      `Violent Night (2022)/${VIOLENT_NIGHT}`,
      "Ambiguous (2020)/Ambiguous (2020) 4K Remastered 1080p.mkv",
      "Plain (2019)/Plain (2019).mkv",
    ]);
    const result = await service.rescan(lib.id);
    expect(result).toMatchObject({ checked: 3, discovered: 3, errors: [] });
    const rows = await byName(lib.id);
    // The library root name contains 1080p. Only the path inside the root counts.
    expect(rows.get(VIOLENT_NIGHT)).toMatchObject({ quality: "2160p", method: "existing" });
    expect(rows.get("Ambiguous (2020) 4K Remastered 1080p.mkv")?.quality).toBe("unknown");
    expect(rows.get("Plain (2019).mkv")?.quality).toBe("unknown");
  });

  it("fills an unchanged unknown row on the next scan and never overwrites a recorded quality", async () => {
    const lib = await library("Existing", [
      `Violent Night (2022)/${VIOLENT_NIGHT}`,
      "Imported (2021)/Imported (2021) 2160p.mkv",
      "Ambiguous (2020)/Ambiguous (2020) 2160p 1080p.mkv",
    ]);
    await service.rescan(lib.id);
    // Rows as an older version catalogued them: all unknown. One row came from an import.
    await db.updateTable("media_catalog").set({ quality: "unknown" }).where("libraryId", "=", lib.id).execute();
    const before = await byName(lib.id);
    const imported = before.get("Imported (2021) 2160p.mkv")!;
    await db.updateTable("media_catalog").set({ method: "copy", quality: "1080p" }).where("fileId", "=", imported.fileId).execute();
    const violent = before.get(VIOLENT_NIGHT)!;
    // Identification changes the item key, not the file identity.
    await db.updateTable("media_catalog").set({ itemKey: "movie-violent-night-2022" }).where("fileId", "=", violent.fileId).execute();

    upserts.length = 0;
    const result = await service.rescan(lib.id);
    expect(result).toMatchObject({ checked: 3, discovered: 0, existing: 3, errors: [] });
    const after = await byName(lib.id);
    expect(after.get(VIOLENT_NIGHT)).toMatchObject({ fileId: violent.fileId, itemKey: "movie-violent-night-2022", quality: "2160p", importedAt: violent.importedAt });
    expect(after.get("Imported (2021) 2160p.mkv")).toMatchObject({ method: "copy", quality: "1080p" });
    expect(after.get("Ambiguous (2020) 2160p 1080p.mkv")?.quality).toBe("unknown");
    // Serving receives the updated quality during the same scan.
    expect(upserts.find(row => row.fileId === violent.fileId)?.quality).toBe("2160p");

    // A third scan writes nothing more.
    const updatedAt = after.get(VIOLENT_NIGHT)!.updatedAt;
    await service.rescan(lib.id);
    expect((await byName(lib.id)).get(VIOLENT_NIGHT)?.updatedAt).toBe(updatedAt);
  });
});

describe("Violent Night upgrade decisions", () => {
  const release = (guid: string, quality: string) => ({
    quality,
    properOrRepack: false,
    release: { guid, title: `Violent Night 2022 ${quality} BluRay`, kind: "nzb" as const, indexerId: "fixture", publishedAt: "2026-12-15", sizeBytes: 20 * 1024 ** 3, downloadUrl: `https://fixtures.invalid/${guid}` },
  });
  const candidates = [release("uhd", "2160p"), release("hd", "1080p"), release("sd", "720p")];

  it("refuses every replacement of a detected 2160p file under each default profile", async () => {
    const quality = new QualitySettings(db);
    await quality.save(defaultQualityConfiguration());
    const lib = await library("Decisions", [`Violent Night (2022)/${VIOLENT_NIGHT}`]);
    await service.rescan(lib.id);
    const [row] = await service.catalogList(lib.id);
    await db.updateTable("media_catalog").set({ itemKey: "movie-violent-night-2022" }).where("fileId", "=", row!.fileId).execute();
    const installed = await quality.installed("movie-violent-night-2022");
    expect(installed?.quality).toBe("2160p");

    for (const name of ["any", "hd", "uhd"]) {
      const profile = await quality.effective({ name, preferredQualities: [] }, "movie", 112);
      const withInstalled = { ...profile, installedQuality: installed!.quality };
      for (const candidate of candidates) expect(qualityUpgradeReason(withInstalled, "2160p", candidate.quality)).not.toBeNull();
      const verdict = compareReleases({ profile: withInstalled, candidates });
      expect(verdict.winnerGuid).toBeNull();
      expect(verdict.assessments?.every(a => a.reasons.includes("not_quality_upgrade"))).toBe(true);
      // The reason is a met cutoff or a lower resolution, not unknown quality.
      expect(qualityUpgradeReason(withInstalled, "2160p", "1080p")).not.toContain("unknown");
    }
  });

  it("permits an upgrade only when a clear detected label is below the cutoff", async () => {
    const quality = new QualitySettings(db);
    const lib = await library("Lower label", ["Violent Night (2022)/Violent Night (2022) WEB-1080p.mkv"]);
    await service.rescan(lib.id);
    const [row] = await service.catalogList(lib.id);
    expect(row?.quality).toBe("1080p");
    const uhd = { ...(await quality.effective({ name: "uhd", preferredQualities: [] }, "movie", 112)), installedQuality: row!.quality };
    expect(compareReleases({ profile: uhd, candidates }).winnerGuid).toBe("uhd");
    const hd = { ...(await quality.effective({ name: "hd", preferredQualities: [] }, "movie", 112)), installedQuality: row!.quality };
    expect(compareReleases({ profile: hd, candidates }).winnerGuid).toBeNull();
  });

  it("keeps the unknown-quality safeguard for an ambiguous existing file", async () => {
    const quality = new QualitySettings(db);
    const lib = await library("Ambiguous decisions", ["Violent Night (2022)/Violent Night (2022) 4K Remaster 1080p.mkv"]);
    await service.rescan(lib.id);
    const [row] = await service.catalogList(lib.id);
    expect(row?.quality).toBe("unknown");
    for (const name of ["any", "hd", "uhd"]) {
      const profile = { ...(await quality.effective({ name, preferredQualities: [] }, "movie", 112)), installedQuality: row!.quality };
      const verdict = compareReleases({ profile, candidates });
      expect(verdict.winnerGuid).toBeNull();
      expect(qualityUpgradeReason(profile, "unknown", "1080p")).toContain("Installed quality is unknown");
    }
  });
});
