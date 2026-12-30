/** The test at the start of the server: which encoders work, and which of them take pictures in the memory of the card. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyHardwareEncoders } from "../apps/server/src/ffmpeg-command.js";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "tantalar-gpu-pictures-")); });
afterAll(() => cleanupTempDirectories());

/** An FFmpeg that lists every encoder and fails for the commands that match `refused`. */
function host(name: string, refused: string): string {
  const command = join(dir, name);
  writeFileSync(command, `#!/bin/sh
case "$*" in
  *-encoders*) printf ' V....D h264_nvenc NVENC\\n V..... h264_qsv QSV\\n V....D h264_vaapi VAAPI\\n' ;;
  ${refused}) exit 1 ;;
esac
`, { mode: 0o700 });
  return command;
}

describe("the test of the graphics card", () => {
  it.each([
    ["an NVIDIA card", "*qsv*|*vaapi*", { hardwareEncoders: ["h264_nvenc"], gpuPictures: ["h264_nvenc"], toneMap: true, readBurst: true }],
    ["an NVIDIA card that cannot resize", "*qsv*|*vaapi*|*scale_cuda*", { hardwareEncoders: ["h264_nvenc"], gpuPictures: [], toneMap: true, readBurst: true }],
    ["an Intel card", "*nvenc*", { hardwareEncoders: ["h264_qsv", "h264_vaapi"], gpuPictures: ["h264_vaapi"], toneMap: true, readBurst: true }],
    ["no card", "*h264*", { hardwareEncoders: [], gpuPictures: [], toneMap: true, readBurst: true }],
    ["a host without the tone mapping filters", "*h264*|*zscale*", { hardwareEncoders: [], gpuPictures: [], toneMap: false, readBurst: true }],
    ["an FFmpeg without the read burst", "*h264*|*initial_burst*", { hardwareEncoders: [], gpuPictures: [], toneMap: true, readBurst: false }],
  ])("finds the encoders of %s", async (name, refused, expected) => {
    expect(await verifyHardwareEncoders(host(name.replaceAll(" ", "-"), refused))).toEqual(expected);
  });

  it("runs the tone mapping filters of a real FFmpeg", async () => {
    expect((await verifyHardwareEncoders("/usr/bin/ffmpeg")).toneMap).toBe(true);
  });

  it("finds nothing without FFmpeg", async () => {
    expect(await verifyHardwareEncoders(join(dir, "missing"))).toEqual({ hardwareEncoders: [], gpuPictures: [], toneMap: false, readBurst: false });
  });
});
