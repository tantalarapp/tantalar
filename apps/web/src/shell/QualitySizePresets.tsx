import { Button, Text } from "@mantine/core";
import type { QualityConfiguration } from "../api";
import { QualityTag } from "../components/QualityTag";
import { SegmentedSwitch } from "../components/SegmentedSwitch";
import { formatSize, sizeFactor, type SizeRule } from "./QualitySizeRange";

export type SizeKind = keyof QualityConfiguration["sizes"];
export type SizeRules = QualityConfiguration["sizes"][SizeKind];
export type SizePreset = "compact" | "balanced" | "generous";
/** The runtime in minutes that turns a stored rate into a size. */
export const referenceRuntime = { movie: 120, series: 45 } as const;
export const presetQualities = ["1080p", "2160p"] as const;

/** Preferred and maximum size in GB at the reference runtime. */
const presets: Record<SizePreset, Record<SizeKind, Record<typeof presetQualities[number], readonly [preferred: number, max: number]>>> = {
  compact: { movie: { "1080p": [2.3, 4], "2160p": [8, 16] }, series: { "1080p": [0.9, 2], "2160p": [4, 6] } },
  balanced: { movie: { "1080p": [2.5, 7], "2160p": [13, 25] }, series: { "1080p": [1.5, 4], "2160p": [4.48, 8] } },
  generous: { movie: { "1080p": [5, 12], "2160p": [19, 40] }, series: { "1080p": [3, 6], "2160p": [7, 12] } },
};
const presetNames = Object.keys(presets) as SizePreset[];
const emptyRule: SizeRule = { min: 0, preferred: null, max: null };

/** Sets the preferred and maximum sizes of 1080p and 2160p. A minimum above the new preferred size comes down to it. */
export function applyPreset(preset: SizePreset, kind: SizeKind, rules: SizeRules): SizeRules {
  const factor = sizeFactor(referenceRuntime[kind]), next = { ...rules };
  for (const quality of presetQualities) {
    const [preferredGb, maxGb] = presets[preset][kind][quality];
    const preferred = preferredGb / factor;
    next[quality] = { min: Math.min(rules[quality]?.min ?? 0, preferred), preferred, max: maxGb / factor };
  }
  return next;
}

/** The preset with these preferred and maximum sizes, to the two decimals that the page shows. */
export function matchingPreset(kind: SizeKind, rules: SizeRules): SizePreset | null {
  const factor = sizeFactor(referenceRuntime[kind]);
  const equal = (value: number | null | undefined, gb: number) => value != null && Math.abs(value * factor - gb) < 0.005;
  return presetNames.find(name => presetQualities.every(quality => {
    const [preferred, max] = presets[name][kind][quality];
    return equal(rules[quality]?.preferred, preferred) && equal(rules[quality]?.max, max);
  })) ?? null;
}

/** The space for 100 items at one size, in decimal GB or TB. */
export function hundredItems(rate: number, kind: SizeKind): string {
  const gb = rate * sizeFactor(referenceRuntime[kind]) * 100;
  return gb >= 999.5 ? `${Number((gb / 1000).toFixed(2))} TB` : `${gb < 10 ? Number(gb.toFixed(1)) : Math.round(gb)} GB`;
}

/** Preset choice for one media kind, with the saved sizes, the chosen sizes and a storage estimate side by side. Each preset starts from `own`. */
export function QualitySizePresets({ kind, saved, own, rules, custom, changed, busy, choose, reset }: {
  kind: SizeKind; saved: SizeRules; own: SizeRules; rules: SizeRules; custom: boolean; changed: boolean; busy: boolean;
  choose: (preset: SizePreset | "custom") => void; reset: () => void;
}) {
  const factor = sizeFactor(referenceRuntime[kind]);
  const items = kind === "movie" ? "movies" : "episodes";
  const cell = (rule: SizeRule) => <>
    <span className="quality-preset-value">{formatSize("preferred", rule.preferred, factor)}</span>
    <span className="quality-preset-limit">{rule.max === null ? "No maximum" : `Max ${formatSize("max", rule.max, factor)}`}</span>
  </>;
  const lowered = presetQualities.filter(quality => (rules[quality]?.min ?? 0) < (own[quality]?.min ?? 0));
  return <div className="quality-presets">
    <div className="quality-presets-choice">
      <SegmentedSwitch size="sm" aria-label={`${kind === "movie" ? "Movie" : "Episode"} size preset`} disabled={busy}
        value={custom ? "custom" : matchingPreset(kind, rules) ?? "custom"} onChange={value => choose(value as SizePreset | "custom")}
        data={[{ value: "compact", label: "Compact" }, { value: "balanced", label: "Balanced" }, { value: "generous", label: "Generous" }, { value: "custom", label: "Custom" }]} />
      <Button size="sm" variant="default" disabled={busy || !changed} onClick={reset}>Reset to saved {kind === "movie" ? "movie" : "episode"} sizes</Button>
    </div>
    <table className="quality-preset-preview tantalar-striped" aria-label={`${kind === "movie" ? "Movie" : "Episode"} size preview`}>
      <thead><tr><th scope="col">Quality</th><th scope="col">Saved</th><th scope="col">Selected</th><th scope="col">100 {items}</th></tr></thead>
      <tbody>{presetQualities.map(quality => {
        const before = saved[quality] ?? emptyRule, after = rules[quality] ?? emptyRule;
        const estimate = after.preferred ?? after.max;
        return <tr key={quality}>
          <th scope="row"><QualityTag value={quality} /></th>
          <td>{cell(before)}</td>
          <td data-changed={before.preferred !== after.preferred || before.max !== after.max || undefined}>{cell(after)}</td>
          <td>{estimate === null ? <><span className="quality-preset-value">No estimate</span><span className="quality-preset-limit">No target</span></> : <>
            <span className="quality-preset-value">{hundredItems(estimate, kind)}</span>
            <span className="quality-preset-limit">{after.preferred === null ? "At the maximum" : after.max === null ? "No upper limit" : `Up to ${hundredItems(after.max, kind)}`}</span>
          </>}</td>
        </tr>;
      })}</tbody>
    </table>
    {lowered.length > 0 && <Text size="sm" role="status">
      {lowered.map(quality => `The ${quality} minimum changes from ${formatSize("min", own[quality]!.min, factor)} to ${formatSize("min", rules[quality]!.min, factor)}.`).join(" ")}
    </Text>}
  </div>;
}
