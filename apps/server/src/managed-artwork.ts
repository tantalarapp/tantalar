import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import { PluginDocumentStore, type Db } from "@tantalar/db";
import { imageDemuxer, reencodeImage } from "./user-avatar.js";

/**
 * Artwork that an administrator uploaded for a managed title.
 *
 * Custom artwork wins over a manual artwork link and over provider artwork in
 * Control, Media and Jellyfin. Uploads are decoded and encoded again as JPEG:
 * the stored copy never keeps SVG, metadata, animation or the original bytes.
 * The documents are in the database, so configuration backups include them.
 */
export type ArtworkVariant = "poster" | "backdrop";
export type ManagedKind = "movie" | "series";

export const MANAGED_ARTWORK_OWNER = "dev.tantalar.core.managed-artwork";
/** Largest accepted upload before decoding. */
export const MANAGED_ARTWORK_UPLOAD_BYTES = 8 * 1024 * 1024;
/** Base64 length of the largest upload. */
export const MANAGED_ARTWORK_BASE64_LENGTH = Math.ceil(MANAGED_ARTWORK_UPLOAD_BYTES / 3) * 4;

const FILTERS: Record<ArtworkVariant, string> = {
  // Keep the aspect ratio. Media crops artwork to its frame when it shows it.
  poster: "scale=w='min(1000,iw)':h='min(1500,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
  backdrop: "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
};

interface StoredArtwork {
  readonly contentType: "image/jpeg";
  readonly data: string;
}

const docKey = (kind: ManagedKind, id: string, variant: ArtworkVariant) => `${kind}:${id}:${variant}`;
const versionOf = (updatedAt: string) => createHash("sha256").update(updatedAt).digest("hex").slice(0, 12);

export class ArtworkUploadError extends Error {}

/** Decode the upload and encode one JPEG frame that fits the variant. */
export async function normalizeManagedArtwork(image: string, variant: ArtworkVariant): Promise<Buffer> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image) || image.length % 4 !== 0) throw new ArtworkUploadError("The image data is not valid.");
  const bytes = Buffer.from(image, "base64");
  if (bytes.length > MANAGED_ARTWORK_UPLOAD_BYTES) throw new ArtworkUploadError("Choose an image smaller than 8 MB.");
  const format = imageDemuxer(bytes);
  if (!format) throw new ArtworkUploadError("Choose a JPEG, PNG or WebP image.");
  try {
    return await reencodeImage(bytes, format, `${FILTERS[variant]},format=yuvj420p`, ["-c:v", "mjpeg", "-q:v", "3"], 4 * 1024 * 1024);
  } catch {
    throw new ArtworkUploadError("Tantalar could not read this image. Choose a JPEG, PNG or WebP image under 16 megapixels.");
  }
}

export class ManagedArtworkStore {
  readonly #db: Kysely<Db>;
  readonly #documents: PluginDocumentStore;

  constructor(db: Kysely<Db>) {
    this.#db = db;
    this.#documents = new PluginDocumentStore(db);
  }

  /** The image bytes, or null when the title has no custom image for the variant. */
  async read(kind: ManagedKind, id: string, variant: ArtworkVariant): Promise<{ body: Buffer; contentType: string } | null> {
    const row = await this.#documents.get(MANAGED_ARTWORK_OWNER, docKey(kind, id, variant));
    const doc = row?.doc as Partial<StoredArtwork> | null | undefined;
    if (!doc || doc.contentType !== "image/jpeg" || typeof doc.data !== "string") return null;
    return { body: Buffer.from(doc.data, "base64"), contentType: doc.contentType };
  }

  async write(kind: ManagedKind, id: string, variant: ArtworkVariant, jpeg: Buffer): Promise<void> {
    const doc: StoredArtwork = { contentType: "image/jpeg", data: jpeg.toString("base64") };
    await this.#documents.put(MANAGED_ARTWORK_OWNER, docKey(kind, id, variant), doc);
  }

  /** Remove one variant, or both when no variant is given. */
  async remove(kind: ManagedKind, id: string, variant?: ArtworkVariant): Promise<boolean> {
    let removed = false;
    for (const value of variant ? [variant] : (["poster", "backdrop"] as const)) {
      removed = (await this.#documents.delete(MANAGED_ARTWORK_OWNER, docKey(kind, id, value))) || removed;
    }
    return removed;
  }

  /**
   * A short version for each stored image, keyed by `kind:id:variant`.
   * It reads only the keys and dates, never the image data. Clients add the
   * version to artwork addresses, so a browser cache cannot show an old image.
   */
  async versions(): Promise<ReadonlyMap<string, string>> {
    const rows = await this.#db.selectFrom("plugin_documents").select(["docKey", "updatedAt"])
      .where("pluginId", "=", MANAGED_ARTWORK_OWNER).execute();
    return new Map(rows.map(row => [row.docKey, versionOf(row.updatedAt)]));
  }
}

/** The version of one stored image in a `versions()` map, if any. */
export function customArtworkVersion(versions: ReadonlyMap<string, string>, kind: ManagedKind, id: string, variant: ArtworkVariant): string | undefined {
  return versions.get(docKey(kind, id, variant));
}

/** Adds `v=<version>` to an artwork address when the image is custom. */
export function versionedArtworkUrl(url: string, version: string | undefined): string {
  return version ? `${url}${url.includes("?") ? "&" : "?"}v=${version}` : url;
}
