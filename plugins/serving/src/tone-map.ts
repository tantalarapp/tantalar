/**
 * HDR to SDR for the built-in pipeline: HDR10 (PQ) and HLG in BT.2020 become BT.709.
 *
 * One lookup table does the transfer, the brightness curve and the colour space in one step. The usual chain of
 * floating-point filters (`zscale`, `tonemap`, `zscale`) gave the same colours in twice the time.
 */

/** File name of the table in the folder of a session. */
export const TONE_MAP_FILE = "tone-map.cube";

/**
 * The filters, for a picture that already has its output size. A table reads PQ, so `zscale` changes HLG to PQ first.
 * Some files name only the transfer. HDR10 and HLG always use BT.2020, so the first filter names the rest.
 * `verifyToneMap` in the server tests the same steps.
 */
export const TONE_MAP_FILTERS: readonly string[] = [
  "setparams=color_primaries=bt2020:colorspace=bt2020nc",
  "zscale=t=smpte2084:m=gbr:r=pc",
  "format=gbrpf32le",
  `lut3d=file={{filterDirPlaceholder}}/${TONE_MAP_FILE}`,
  "setparams=color_primaries=bt709:color_trc=bt709:colorspace=gbr",
  "zscale=m=bt709:r=tv",
  "format=yuv420p",
];

/** A path as a value in a filter graph: once for the option of the filter, once for the graph. */
export function filterPath(path: string): string {
  return path.replace(/[\\':]/g, "\\$&").replace(/[\\'[\],;]/g, "\\$&");
}

/** Points on each axis. With 33 a strong green was 13 of 255 levels wrong. With 65 each start took 0.1 s longer. */
const SIZE = 49;
/** SDR white in an HDR picture (ITU-R BT.2408), in nits. */
const WHITE_NITS = 203;
/** The brightest PQ value, in units of SDR white. */
const PEAK = 10_000 / WHITE_NITS;
/** Up to this part of SDR white the picture stays as it is. Above it, the lights get closer together. */
const KNEE = 0.3;

const BT2020_TO_BT709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
] as const;

/** SMPTE ST 2084: a PQ signal from 0 to 1 as light, in units of SDR white. */
function pqToLight(signal: number): number {
  const power = signal ** (32 / 2523);
  return (Math.max(power - 3424 / 4096, 0) / (2413 / 128 - 2392 / 128 * power)) ** (16384 / 2610) * PEAK;
}

/** The Möbius curve of FFmpeg's `tonemap` filter: a straight line up to the knee, then a bend that ends at 1. */
function compress(light: number): number {
  if (light <= KNEE) return light;
  const a = -KNEE * KNEE * (PEAK - 1) / (KNEE * KNEE - 2 * KNEE + PEAK);
  const b = (KNEE * KNEE - 2 * KNEE * PEAK + PEAK) / (PEAK - 1);
  return (b + KNEE) ** 2 / (b - a) * (light + a) / (light + b);
}

let table: string | undefined;

/** The table as a .cube file. Red changes fastest. */
export function toneMapTable(): string {
  if (table) return table;
  const light = Array.from({ length: SIZE }, (_, step) => pqToLight(step / (SIZE - 1)));
  const lines = [`LUT_3D_SIZE ${SIZE}`];
  for (const blue of light) for (const green of light) for (const red of light) {
    const color = BT2020_TO_BT709.map(([r, g, b]) => Math.max(0, r * red + g * green + b * blue));
    // The same factor for the three channels keeps the hue.
    const peak = Math.max(...color, 1e-6);
    const factor = compress(peak) / peak;
    lines.push(color.map(value => Math.min(1, (value * factor) ** (1 / 2.4)).toFixed(5)).join(" "));
  }
  return table = `${lines.join("\n")}\n`;
}
