import { execFile } from "node:child_process";
import { promisify } from "node:util";

/**
 * The FFmpeg command that serving runs and that diagnostics probe. Serving
 * ignores an empty command, so an empty value also means "ffmpeg" here.
 */
export function configuredFfmpegCommand(): string {
  return process.env["TANTALAR_FFMPEG_COMMAND"] || "ffmpeg";
}

/**
 * Probe outcome. Only "missing" means the executable is not there.
 * "probe-failed" covers timeouts, non-zero exits and oversized output, which
 * can be temporary. Responses never carry the command path or error text.
 */
export type FfmpegProbeStatus = "available" | "missing" | "not-executable" | "probe-failed";

export interface FfmpegProbe {
  available: boolean;
  status: FfmpegProbeStatus;
  version: string | null;
  hardwareAcceleration: string[];
  encoders: string[];
}

export function ffmpegProbeFailureStatus(error: unknown): Exclude<FfmpegProbeStatus, "available"> {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "missing";
  if (code === "EACCES" || code === "EPERM") return "not-executable";
  return "probe-failed";
}

const execFileAsync = promisify(execFile);

export async function probeFfmpeg(mode: "availability" | "capabilities" = "capabilities"): Promise<FfmpegProbe> {
  const command = configuredFfmpegCommand();
  try {
    const [{ stdout: versionOut }, { stdout: hardwareOut }, { stdout: encoderOut }] = await Promise.all([
      execFileAsync(command, ["-hide_banner", "-version"], { timeout: 5_000, maxBuffer: 256_000 }),
      mode === "capabilities" ? execFileAsync(command, ["-hide_banner", "-hwaccels"], { timeout: 5_000, maxBuffer: 256_000 }) : { stdout: "" },
      mode === "capabilities" ? execFileAsync(command, ["-hide_banner", "-encoders"], { timeout: 5_000, maxBuffer: 1_000_000 }) : { stdout: "" },
    ]);
    const hardwareAcceleration = hardwareOut.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[a-z0-9_-]+$/i.test(line));
    const encoders = encoderOut.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*[VAS]\S*\s+([a-z0-9_]+)/i.exec(line);
      return match?.[1] ? [match[1]] : [];
    });
    return {
      available: true,
      status: "available",
      version: versionOut.split(/\r?\n/, 1)[0]?.slice(0, 200) ?? "FFmpeg",
      hardwareAcceleration,
      encoders: [...new Set(encoders)].slice(0, 200),
    };
  } catch (error) {
    return { available: false, status: ffmpegProbeFailureStatus(error), version: null, hardwareAcceleration: [], encoders: [] };
  }
}

const PROBE_KEEP_MS = 60_000;
const kept = new Map<string, { command: string; until: number; probe: Promise<FfmpegProbe> }>();

/**
 * The probe for pages that poll. A full probe starts three FFmpeg processes,
 * so requests share one good result for a minute. A failed probe is not kept:
 * the next request sees a repaired FFmpeg at once.
 */
export function polledFfmpegProbe(mode: "availability" | "capabilities" = "capabilities"): Promise<FfmpegProbe> {
  const command = configuredFfmpegCommand();
  const known = kept.get(mode);
  if (known?.command === command && performance.now() < known.until) return known.probe;
  const entry = { command, until: performance.now() + PROBE_KEEP_MS, probe: probeFfmpeg(mode) };
  kept.set(mode, entry);
  void entry.probe.then((probe) => { if (!probe.available && kept.get(mode) === entry) kept.delete(mode); });
  return entry.probe;
}

/** Hardware H.264 encoders that serving can use, in preference order. */
export const HARDWARE_H264_ENCODERS = ["h264_nvenc", "h264_qsv", "h264_vaapi", "h264_videotoolbox"] as const;

/** The resize step in the memory of the graphics card, as serving uses it, with a 10-bit picture. */
const GPU_PICTURES: Readonly<Record<string, { device: string; resize: string }>> = {
  h264_nvenc: { device: "cuda=gpu", resize: "scale_cuda=-2:144:passthrough=0:format=nv12" },
  h264_vaapi: { device: "vaapi=gpu:/dev/dri/renderD128", resize: "scale_vaapi=w=-2:h=144:format=nv12" },
};

/** The steps from HDR to SDR, as serving uses them. Without a file, `lut3d` keeps the colours. */
const TONE_MAP = "setparams=color_primaries=bt2020:colorspace=bt2020nc,zscale=t=smpte2084:m=gbr:r=pc,format=gbrpf32le,lut3d,"
  + "setparams=color_primaries=bt709:color_trc=bt709:colorspace=gbr,zscale=m=bt709:r=tv,format=yuv420p";

/** True when this FFmpeg makes one test picture with these options. */
async function works(command: string, input: string[], output: string[]): Promise<boolean> {
  try {
    await execFileAsync(command, ["-hide_banner", "-loglevel", "error", "-nostdin", ...input,
      "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=25:d=0.2", ...output, "-frames:v", "1", "-f", "null", "-"], { timeout: 15_000, maxBuffer: 256_000 });
    return true;
  } catch {
    return false;
  }
}

/** True when this FFmpeg has the filters that change an HDR10 or HLG picture to SDR. */
const verifyToneMap = (command: string) =>
  works(command, [], ["-vf", `format=yuv420p10le,setparams=color_trc=arib-std-b67:range=tv,${TONE_MAP}`]);

/** True when this FFmpeg can read the start of a film faster than its read speed limit. FFmpeg 5.1 cannot. */
const verifyReadBurst = (command: string) => works(command, ["-readrate", "1", "-readrate_initial_burst", "1"], []);

/**
 * Hardware H.264 encoders that encode a short test clip on this host, and
 * those that also do it with pictures in the memory of the graphics card. An
 * encoder in `ffmpeg -encoders` can still fail without its GPU or driver, so
 * each candidate runs one or two tiny encodes. `toneMap` is true when this
 * FFmpeg can change HDR to SDR, and `readBurst` when it can read the start of
 * a film at full speed. Never throws.
 */
export async function verifyHardwareEncoders(command = configuredFfmpegCommand()): Promise<{ hardwareEncoders: string[]; gpuPictures: string[]; toneMap: boolean; readBurst: boolean }> {
  let listed: string;
  try {
    listed = (await execFileAsync(command, ["-hide_banner", "-encoders"], { timeout: 5_000, maxBuffer: 1_000_000 })).stdout;
  } catch {
    return { hardwareEncoders: [], gpuPictures: [], toneMap: false, readBurst: false };
  }
  const hardwareEncoders: string[] = [];
  const gpuPictures: string[] = [];
  const encodes = (encoder: string, device: string[], filter: string[]) => execFileAsync(command, [
    "-hide_banner", "-loglevel", "error", "-nostdin", ...device,
    "-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=0.2",
    ...filter, "-frames:v", "5", "-c:v", encoder, "-f", "null", "-",
  ], { timeout: 15_000, maxBuffer: 256_000 });
  for (const encoder of HARDWARE_H264_ENCODERS) {
    if (!new RegExp(`^\\s*V\\S*\\s+${encoder}\\b`, "m").test(listed)) continue;
    const device = encoder === "h264_vaapi" ? ["-vaapi_device", "/dev/dri/renderD128"] : [];
    const filter = encoder === "h264_vaapi" ? ["-vf", "format=nv12,hwupload"] : ["-pix_fmt", "yuv420p"];
    try {
      await encodes(encoder, device, filter);
      hardwareEncoders.push(encoder);
      const card = GPU_PICTURES[encoder];
      if (!card) continue;
      await encodes(encoder, ["-init_hw_device", card.device, "-filter_hw_device", "gpu"], ["-vf", `format=p010le,hwupload,${card.resize}`]);
      gpuPictures.push(encoder);
    } catch {
      /* Not usable on this host. */
    }
  }
  return { hardwareEncoders, gpuPictures, toneMap: await verifyToneMap(command), readBurst: await verifyReadBurst(command) };
}
