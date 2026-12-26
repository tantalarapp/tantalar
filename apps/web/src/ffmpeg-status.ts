import type { FfmpegStatus } from "./api";

export function ffmpegAdvice(status?: FfmpegStatus): string {
  if (status === "missing") return "Tantalar could not find FFmpeg. Check the configured path.";
  if (status === "not-executable") return "The service account cannot run FFmpeg. Check the file permissions.";
  return "Try the check again before you change playback settings.";
}
