// FFmpeg, 7-Zip and PAR2 for Tantalar. The downloads are pinned by SHA-256.
//
// Tantalar packages and images never contain these programs (ADR-0016). This
// module fetches the official builds to the user's own machine at first start.
// The launcher (packaging/launch.mjs) and the container entrypoint use it.
//
//   node packaging/tools.mjs <directory> [ffmpeg|7zip|par2 ...]
//
// Exit status 1: a download did not match its SHA-256 value, so nothing from it
// was installed. A network failure only warns, and the next start tries again.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const FFMPEG = "https://github.com/jellyfin/jellyfin-ffmpeg/releases/download/v8.1.4-1/jellyfin-ffmpeg_8.1.4-1_portable_";
const SEVENZIP = "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-";
const PAR2 = "https://github.com/animetosho/par2cmdline-turbo/releases/download/v1.5.0/par2cmdline-turbo-1.5.0-";

export const TOOLS = {
  ffmpeg: {
    label: "FFmpeg",
    version: "8.1.4-1",
    files: ["ffmpeg", "ffprobe"],
    downloads: {
      "linux-x64": [`${FFMPEG}linux64-gpl.tar.xz`, "76c57d490b07fdcba9b36f1537350a7dae02fc3680a11563b113e8a3057f3d55"],
      "linux-arm64": [`${FFMPEG}linuxarm64-gpl.tar.xz`, "78a8a7b1f7fd26fa963f90961fba5aa8d58dc944c352ede54b0629808d02dfc8"],
      "darwin-x64": [`${FFMPEG}mac64-gpl.tar.xz`, "e91cdda8946919856b37df984298dedd7ef5ee41ab1f763236179af131e23cb5"],
      "darwin-arm64": [`${FFMPEG}macarm64-gpl.tar.xz`, "351dd6c83ddf1645faf00e837160ee8f63f64b34722baf593aa10c84c6471d7f"],
      "win32-x64": [`${FFMPEG}win64-clang-gpl.zip`, "df860b3624794a7b96ceed0010d5929a5a9074172a0ba1d81ba32ee172ba7439"],
    },
  },
  "7zip": {
    label: "7-Zip",
    version: "26.06",
    files: process.platform === "win32" ? ["7z", "7z.dll"] : ["7zz"],
    // The Linux archive also has a static build. It needs no libstdc++.
    ...(process.platform === "linux" ? { packedAs: { "7zz": "7zzs" } } : {}),
    downloads: {
      "linux-x64": [`${SEVENZIP}linux-x64.tar.xz`, "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e"],
      "linux-arm64": [`${SEVENZIP}linux-arm64.tar.xz`, "edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627"],
      "darwin-x64": [`${SEVENZIP}mac-x64.tar.xz`, "3af68b124052da7fc2a246c96b0bea6a68bfee389baa788f4cead1a133445586"],
      "darwin-arm64": [`${SEVENZIP}mac.tar.xz`, "b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd"],
      "win32-x64": [`${SEVENZIP}x64.msi`, "6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f"],
    },
  },
  par2: {
    label: "PAR2",
    version: "1.5.0",
    files: ["par2"],
    downloads: {
      "linux-x64": [`${PAR2}linux-amd64.zip`, "5a9f64386813456693c2ea1fb7649436fe7544bbdf97fd73b3483dfcc8aca464"],
      "linux-arm64": [`${PAR2}linux-arm64.zip`, "3afb2f0b319fc4e6353c6d4261994757cbe3189f968a72420b4ba1d63f9c9a70"],
      "darwin-x64": [`${PAR2}macos-amd64.zip`, "3786d7c947ecb8048d688e0fdca3a4ce7e945d2bd248f54523ecc8d086e143cd"],
      "darwin-arm64": [`${PAR2}macos-arm64.zip`, "d016436356ef706c50ad5a4ee6316eef8138ab8d8177732ab97b9c2ad95b0990"],
      "win32-x64": [`${PAR2}win-x64.zip`, "873a6f25822415f432224cc6f734407ca2732004184e002960fc68ed1e99c5d7"],
    },
  },
};

export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAYS_MS = [500, 1_500];
const platform = `${process.platform}-${process.arch}`;
const executable = (name) => (process.platform === "win32" && !name.includes(".") ? `${name}.exe` : name);

/** The downloaded bytes are not the pinned release. Never install them. */
export class ChecksumError extends Error {}

/** True when this exact version of the tool is in `directory`. */
function isInstalled(directory, name, tools = TOOLS) {
  const { version, files } = tools[name];
  try {
    return readFileSync(join(directory, `.${name}-version`), "utf8") === version
      && files.every((file) => existsSync(join(directory, executable(file))));
  } catch {
    return false;
  }
}

function idleTimeoutMessage(idleTimeoutMs) {
  return idleTimeoutMs % 1000 === 0
    ? `no data for ${idleTimeoutMs / 1000} seconds`
    : `no data for ${idleTimeoutMs} ms`;
}

function isRetryableDownloadError(error) {
  if (error instanceof ChecksumError) return false;
  const status = error?.statusCode;
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  return true;
}

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

async function downloadOnce(url, sha256, target, onPercent, { idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  // Only the origin changes: the pinned hash still decides.
  const mirror = process.env.TANTALAR_TOOLS_MIRROR;
  const source = mirror ? `${mirror.replace(/\/$/, "")}/${basename(url)}` : url;
  const abort = new AbortController();
  let timer;
  let timedOut = false;
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      abort.abort(new Error(idleTimeoutMessage(idleTimeoutMs)));
    }, idleTimeoutMs);
  };
  alive();
  let response;
  try {
    response = await fetchImpl(source, { signal: abort.signal });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.statusCode = response.status;
      throw error;
    }
    const total = Number(response.headers.get("content-length")) || 0;
    const digest = createHash("sha256");
    let received = 0;
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        alive();
        digest.update(chunk);
        received += chunk.length;
        if (total > 0) onPercent(Math.floor((received * 100) / total));
        yield chunk;
      }
    }, createWriteStream(target, { mode: 0o600 }));
    const actual = digest.digest("hex");
    if (actual !== sha256) throw new ChecksumError(`${source} does not match its pinned SHA-256 value (expected ${sha256}, got ${actual}).`);
  } catch (error) {
    rmSync(target, { force: true });
    try { await response?.body?.cancel?.(); } catch { /* ignore cleanup error on stalled stream */ }
    if (timedOut) throw new Error(idleTimeoutMessage(idleTimeoutMs));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function download(url, sha256, target, onPercent, options = {}) {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await downloadOnce(url, sha256, target, onPercent, options);
      return;
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableDownloadError(error)) throw error;
      const delay = retryDelaysMs[attempt - 1] ?? retryDelaysMs.at(-1) ?? 0;
      if (delay > 0) await wait(delay);
    }
  }
}

/** Read named files from a ZIP archive. Node has no ZIP reader, and slim Linux systems have no unzip. */
export function unzip(archive, wanted) {
  const bytes = readFileSync(archive);
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a ZIP archive");
  const found = new Map();
  let at = bytes.readUInt32LE(end + 16);
  for (let left = bytes.readUInt16LE(end + 10); left > 0; left--) {
    const method = bytes.readUInt16LE(at + 10);
    const packed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const name = basename(bytes.toString("utf8", at + 46, at + 46 + nameLength));
    if (wanted.includes(name)) {
      const local = bytes.readUInt32LE(at + 42);
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + packed);
      found.set(name, method === 0 ? data : inflateRawSync(data));
    }
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return found;
}

function unpack(archive, files, work) {
  if (archive.endsWith(".zip")) {
    for (const [name, data] of unzip(archive, files)) writeFileSync(join(work, name), data);
    return work;
  }
  if (archive.endsWith(".msi")) {
    // An administrative install only unpacks. It needs no administrator rights.
    // msiexec wants the quotes around the value only: TARGETDIR="C:\My folder".
    execFileSync("msiexec", ["/a", `"${archive}"`, "/qn", `TARGETDIR="${join(work, "msi")}"`], { stdio: "ignore", windowsVerbatimArguments: true });
    return join(work, "msi", "Files", "7-Zip");
  }
  execFileSync("tar", ["-xJf", archive, "-C", work, ...files], { stdio: ["ignore", "ignore", "inherit"] });
  return work;
}

async function install(directory, name, onPercent, options = {}) {
  const tools = options.tools ?? TOOLS;
  const { version, files, downloads, packedAs = {} } = tools[name];
  const [url, sha256] = downloads[platform];
  const names = files.map((file) => ({ packed: packedAs[file] ?? executable(file), installed: executable(file) }));
  const work = mkdtempSync(join(directory, ".download-"));
  try {
    const archive = join(work, basename(url));
    await download(url, sha256, archive, onPercent, options);
    const unpacked = unpack(archive, names.map((file) => file.packed), work);
    for (const { packed, installed } of names) {
      chmodSync(join(unpacked, packed), 0o755);
      renameSync(join(unpacked, packed), join(directory, installed));
    }
    writeFileSync(join(directory, `.${name}-version`), version);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Make sure that the tools are in `directory`. Throws ChecksumError for wrong
 * bytes. Every other failure is reported and leaves the tool missing.
 */
export async function installTools(directory, names = Object.keys(TOOLS), report = () => undefined, options = {}) {
  const tools = options.tools ?? TOOLS;
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    // For example a container without root that keeps its database elsewhere.
    report({ type: "warning", message: `The media tools could not be installed: ${error.message}` });
    return;
  }
  for (const name of names) {
    const { label, downloads } = tools[name];
    if (isInstalled(directory, name, tools)) continue;
    if (!downloads[platform]) {
      report({ type: "warning", message: `${label} has no download for ${platform}. Install it yourself, then restart Tantalar.` });
      continue;
    }
    let last = 0;
    report({ type: "download", label, percent: last });
    try {
      await install(directory, name, (percent) => {
        if (percent !== last) report({ type: "download", label, percent: last = percent });
      }, options);
    } catch (error) {
      if (error instanceof ChecksumError) throw error;
      report({ type: "warning", message: `${label} could not be installed: ${error.cause?.code ?? error.cause?.message ?? error.message}. Tantalar tries again at the next start.` });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, ...names] = process.argv.slice(2);
  if (!directory || names.some((name) => !TOOLS[name])) {
    console.error(`usage: node packaging/tools.mjs <directory> [${Object.keys(TOOLS).join("|")} ...]`);
    process.exit(2);
  }
  try {
    await installTools(directory, names.length > 0 ? names : undefined, (event) => {
      if (event.type === "warning") console.warn(`tantalar: WARNING: ${event.message}`);
      else if (event.percent === 0) console.log(`tantalar: downloading ${event.label}`);
    });
  } catch (error) {
    console.error(`tantalar: ERROR: ${error.message} Nothing was installed.`);
    process.exit(1);
  }
}
