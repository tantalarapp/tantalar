/**
 * Staging space for native Usenet jobs, checked separately for each stage.
 *
 *   - Download: the bytes that the job still has to download.
 *   - Repair: the PAR2 repair space, only when the job needs repair. The
 *     repairer measures it from the recovery data before it starts.
 *   - Extraction: the exact sizes that the archive listing gives.
 *
 * Each check keeps the configured reserve (minFreeBytes) free and counts the
 * bytes that other admitted downloads on the same filesystem still write.
 * A job that does not fit waits in the queue with its saved work. The worker
 * checks it again at most once each SPACE_RECHECK_MS and continues it when
 * the space is free. Adding a job does not check space.
 */
import { statSync, statfsSync } from "node:fs";

export interface StorageInfo {
  readonly availableBytes: number;
  /** Device id of the filesystem; equal ids mean shared free space. */
  readonly device: number;
}

export type StorageProbe = (dir: string) => StorageInfo | null;

/** Unknown free space returns null; the caller does not block on it. */
export const probeStorage: StorageProbe = (dir) => {
  try {
    const fs = statfsSync(dir);
    return { availableBytes: fs.bavail * fs.bsize, device: statSync(dir).dev };
  } catch {
    return null;
  }
};

/** A waiting job measures free space again at most this often. */
export const SPACE_RECHECK_MS = 15_000;

export type SpaceStage = "download" | "repair" | "extract";

interface NzbFileSizes {
  readonly segments: readonly { readonly bytes: number }[];
}

/** Declared NZB segment bytes. Decoded yEnc output is not larger. */
export function releaseBytes(files: readonly NzbFileSizes[]): number {
  return files.reduce((total, file) => total + file.segments.reduce((sum, segment) => sum + segment.bytes, 0), 0);
}

export interface SpaceInput {
  readonly availableBytes: number;
  readonly minFreeBytes: number;
  /** Bytes that this stage of this job writes. */
  readonly neededBytes: number;
  /** Bytes that other admitted downloads on the same filesystem still write. */
  readonly competingBytes: number;
}

export interface SpaceDecision extends SpaceInput {
  readonly fits: boolean;
  /** Free bytes that the stage needs now: its own bytes, the other downloads and the reserve. */
  readonly requiredBytes: number;
}

export function decideSpace(input: SpaceInput): SpaceDecision {
  const requiredBytes = input.neededBytes + input.competingBytes + input.minFreeBytes;
  return { ...input, requiredBytes, fits: input.availableBytes >= requiredBytes };
}

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return unit === 0 ? `${bytes} B` : `${value.toFixed(1)} ${UNITS[unit]}`;
}

const STAGE_TEXT: Record<SpaceStage, string> = { download: "download", repair: "PAR2 repair", extract: "extraction" };

/** Log text for a wait. It names the root, so it goes to the plugin log only. */
export function spaceWaitLog(root: string, stage: SpaceStage, decision: SpaceDecision): string {
  return (
    `Waiting for free space in ${root} for ${STAGE_TEXT[stage]}. ` +
    `Needs ${formatBytes(decision.requiredBytes)}: this stage ${formatBytes(decision.neededBytes)}, ` +
    `other active downloads ${formatBytes(decision.competingBytes)}, reserve ${formatBytes(decision.minFreeBytes)}. ` +
    `Available ${formatBytes(decision.availableBytes)}.`
  );
}
