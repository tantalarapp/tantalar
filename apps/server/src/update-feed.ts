/**
 * The signed release file. Each release has one `update.json`:
 *
 *   {"keyId":"tantalar-release-v1","signature":"<base64 Ed25519>","release":"<JSON text>"}
 *
 * The signature covers the UTF-8 bytes of `release`. It names the version, its
 * notes, and the size and SHA-256 of each download. So a changed release page,
 * or a changed download, cannot install anything. SHA256SUMS cannot do this: it
 * comes from the same place as the files.
 *
 * The server and packaging/ use this file. It has no dependencies, because the
 * Linux helper runs it as root.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { open, rm, statfs } from "node:fs/promises";
import type { ReleaseNotes } from "@tantalar/contracts";

/**
 * Trusted keys. The private half of `tantalar-release-v1` signs each release in
 * the release workflow (secret RELEASE_SIGNING_KEY). The spare is only offline.
 * It keeps updates possible when the first key is lost or must be replaced.
 */
export const RELEASE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  "tantalar-release-v1": "MCowBQYDK2VwAyEA4XY3KXcjl3nvC7eRTXe/BpDUCiBr1yjrjwmiBEVulMs=",
  "tantalar-release-spare-v1": "MCowBQYDK2VwAyEAANm73Vh+ZVBPYa5pLO+Kb72keLd3XC6KYHj0S5TI1sY=",
});

const REPOSITORY = "https://github.com/tantalarapp/tantalar";
export const FEED_NAME = "update.json";
const MAX_FEED_BYTES = 512 * 1024;
/** No download is this large. A signed size above it is a mistake in the release. */
const MAX_FILE_BYTES = 2 * 1024 ** 3;

export interface Release {
  readonly format: 1;
  readonly imageDigest?: string;
  readonly version: string;
  readonly label: string;
  readonly publishedAt: string;
  /** This version first, then older ones. */
  readonly notes: readonly ReleaseNotes[];
  readonly files: Readonly<Record<string, { readonly size: number; readonly sha256: string }>>;
}

/** A problem with a message that the person can read. */
export class UpdateError extends Error {}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** The unpacked program is at most 3.2 times as large as its download. The rest is reserve. */
export const UNPACKED = 4;

/** Stop before a download that cannot be installed. */
export async function requireFreeSpace(folder: string, bytes: number): Promise<void> {
  const volume = await statfs(folder);
  const free = volume.bavail * volume.bsize;
  if (free < bytes) throw new UpdateError(`The update needs ${Math.ceil(bytes / 1e6)} MB of free disk space, and only ${Math.floor(free / 1e6)} MB is free. Nothing was changed.`);
}

/** The order of two versions by semver.org, section 11. Below zero when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => {
    const match = SEMVER.exec(version);
    if (!match) throw new UpdateError(`"${version}" is not a version.`);
    return { numbers: match.slice(1, 4).map(Number), pre: match[4]?.split(".") ?? [] };
  }) as [{ numbers: number[]; pre: string[] }, { numbers: number[]; pre: string[] }];
  for (let i = 0; i < 3; i++) if (left.numbers[i] !== right.numbers[i]) return left.numbers[i]! - right.numbers[i]!;
  if (!left.pre.length || !right.pre.length) return right.pre.length - left.pre.length;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const [x, y] = [left.pre[i], right.pre[i]];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const [xNumber, yNumber] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumber && yNumber) return Number(x) - Number(y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4_000;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 200 && value.every(isText);
export const isVersion = (value: unknown): value is string => typeof value === "string" && SEMVER.test(value);

/** Read a release file. It throws unless a trusted key signed it. */
export function readRelease(text: string, keys: Readonly<Record<string, string>> = RELEASE_KEYS): Release {
  const damaged = new UpdateError("The release information is damaged. Nothing was changed.");
  let envelope: unknown;
  try { envelope = JSON.parse(text); } catch { throw damaged; }
  if (!isObject(envelope) || typeof envelope.release !== "string" || typeof envelope.signature !== "string" || typeof envelope.keyId !== "string") throw damaged;
  const key = Object.hasOwn(keys, envelope.keyId) ? keys[envelope.keyId] : undefined;
  if (!key || !verify(null, Buffer.from(envelope.release), createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), Buffer.from(envelope.signature, "base64"))) {
    throw new UpdateError("The release information does not come from Tantalar. Nothing was changed.");
  }
  // The signature proves the origin. These checks find a mistake in the release itself.
  let release: unknown;
  try { release = JSON.parse(envelope.release); } catch { throw damaged; }
  if (!isObject(release) || release.format !== 1 || !isVersion(release.version) || !isText(release.label)
    || (release.imageDigest !== undefined && (typeof release.imageDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(release.imageDigest)))
    || typeof release.publishedAt !== "string" || Number.isNaN(Date.parse(release.publishedAt))
    || !Array.isArray(release.notes) || !release.notes.every((notes) => isObject(notes) && isVersion(notes.version) && isText(notes.label) && isTextList(notes.changes)
      && (notes.details === undefined || (Array.isArray(notes.details) && notes.details.every((group) => isObject(group) && isText(group.group) && isTextList(group.changes)))))
    || !isObject(release.files) || !Object.entries(release.files).every(([name, file]) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && isObject(file)
      && Number.isSafeInteger(file.size) && Number(file.size) > 0 && Number(file.size) <= MAX_FILE_BYTES && typeof file.sha256 === "string" && /^[0-9a-f]{64}$/.test(file.sha256))) throw damaged;
  return release as unknown as Release;
}

/** TANTALAR_DOWNLOAD_URL replaces the address, as in install.sh. The signature still decides. */
export function releaseAddress(name: string, version?: string, env: NodeJS.ProcessEnv = process.env): string {
  const other = env["TANTALAR_DOWNLOAD_URL"]?.replace(/\/+$/, "");
  if (other) return `${other}/${name}`;
  // A download uses its own version, so a release in the same minute cannot mix two versions.
  return version ? `${REPOSITORY}/releases/download/v${version}/${name}` : `${REPOSITORY}/releases/latest/download/${name}`;
}
export const releasePage = (version: string): string => `${REPOSITORY}/releases/tag/v${version}`;

async function request(url: string, signal: AbortSignal): Promise<Response> {
  let response: Response;
  // No version, no system and no identity: the request says only that some Tantalar asks.
  try { response = await fetch(url, { signal, headers: { "user-agent": "Tantalar" } }); }
  catch { throw new UpdateError("The update server did not answer. Check the internet connection and try again."); }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new UpdateError(response.status === 404 ? "There is no release to read yet." : `The update server answered with an error (${response.status}). Try again later.`);
  }
  return response;
}

/** The newest release. It can be the installed version or an older one. */
export async function fetchRelease(options: { keys?: Readonly<Record<string, string>>; env?: NodeJS.ProcessEnv } = {}): Promise<Release> {
  const response = await request(releaseAddress(FEED_NAME, undefined, options.env), AbortSignal.timeout(20_000));
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body!) {
      size += chunk.length;
      if (size > MAX_FEED_BYTES) throw new UpdateError("The release information is damaged. Nothing was changed.");
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof UpdateError ? error : new UpdateError("The connection to the update server stopped. Try again.");
  }
  return readRelease(Buffer.concat(chunks).toString("utf8"), options.keys);
}

/**
 * Save one file of a release at `target`. A file that is not exactly the signed
 * one is deleted, and this throws. `target` must not exist.
 */
export async function downloadReleaseFile(release: Release, name: string, target: string,
  onProgress: (percent: number) => void = () => undefined, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const expected = Object.hasOwn(release.files, name) ? release.files[name] : undefined;
  if (!expected) throw new UpdateError(`Tantalar ${release.version} has no download for this computer.`);
  const hash = createHash("sha256");
  let size = 0;
  let percent = -1;
  // A file that is already there is not ours: this throws, and the file stays.
  const file = (await open(target, "wx", 0o600)).createWriteStream();
  const failed = new Promise<never>((_resolve, reject) => file.once("error", reject));
  failed.catch(() => undefined);
  // A large file on a slow line needs hours. Only a line that stands still stops the download.
  const stalled = new AbortController();
  let timer = setTimeout(() => stalled.abort(), 60_000);
  try {
    const response = await request(releaseAddress(name, release.version, env), stalled.signal);
    for await (const chunk of response.body!) {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), 60_000);
      size += chunk.length;
      if (size > expected.size) break;
      hash.update(chunk);
      if (!file.write(chunk)) await Promise.race([new Promise<void>((resolve) => file.once("drain", () => resolve())), failed]);
      const now = Math.floor((size / expected.size) * 100);
      if (now !== percent) onProgress(percent = now);
    }
    await Promise.race([new Promise<void>((resolve) => file.end(() => resolve())), failed]);
    if (size !== expected.size || hash.digest("hex") !== expected.sha256) {
      throw new UpdateError("The download is damaged, or it does not come from Tantalar. Nothing was changed. Try again later.");
    }
  } catch (error) {
    // Windows deletes a file only after it is closed.
    if (!file.closed) await new Promise<void>((resolve) => file.once("close", () => resolve()).destroy());
    await rm(target, { force: true });
    if (error instanceof UpdateError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new UpdateError("The disk is full. Nothing was changed.");
    if ((error as NodeJS.ErrnoException).syscall) throw error;
    throw new UpdateError("The download stopped. Nothing was changed. Try again.");
  } finally {
    clearTimeout(timer);
  }
}
