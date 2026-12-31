import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Text, TextInput } from "@mantine/core";
import type { QualityConfiguration } from "../api";

export type SizeRule = QualityConfiguration["sizes"]["movie"][string];
export type SizeField = keyof SizeRule;
const fields = ["min", "preferred", "max"] as const;
const fieldNames = { min: "minimum", preferred: "preferred", max: "maximum" } as const;
const fieldTitles = { min: "Minimum", preferred: "Preferred", max: "Maximum" } as const;
/** Snap points in GB at the reference runtime, and the ones with a label. One more track slot after the last point stands for no limit. */
export interface SizeScale { readonly gb: readonly number[]; readonly labels: readonly number[] }
const standardScale: SizeScale = { gb: [0, 0.25, 0.5, 1, 2, 3, 5, 8, 10, 15, 20, 30, 40, 60, 80, 100], labels: [0, 1, 5, 10, 20, 40, 100] };
/** Server limit for any size, in MB per minute. */
const sizeCap = 10000;

/** Rules are stored in MB per minute; the view converts to GB at the reference runtime. */
export const sizeFactor = (runtime: number) => runtime * 1048576 / 1_000_000_000;
const roundGb = (mb: number, factor: number) => Number((mb * factor).toFixed(Number.isInteger(mb) ? 2 : 6));
export const formatSize = (field: SizeField, value: number | null, factor: number) =>
  value === null ? field === "max" ? "Unlimited" : "No target" : `${roundGb(value, factor)} GB`;

function slotOf(gb: number, capGb: number, points: readonly number[]) {
  if (gb <= 0) return 0;
  for (let i = 1; i < points.length; i++) {
    const below = points[i - 1]!, above = points[i]!;
    if (gb <= above) return i - 1 + (gb - below) / (above - below);
  }
  const last = points.length - 1, top = points[last]!;
  return last + 0.5 * Math.min(1, (gb - top) / Math.max(1, capGb - top));
}
/** Track position from 0 to 1; no target and unlimited sit at the right end. */
const positionOf = (value: number | null, factor: number, scale: SizeScale) => value === null ? 1 : slotOf(value * factor, sizeCap * factor, scale.gb) / scale.gb.length;

function bounds(field: SizeField, rule: SizeRule): [number, number | null] {
  if (field === "min") return [0, rule.preferred ?? rule.max];
  if (field === "preferred") return [rule.min, rule.max];
  return [rule.preferred ?? rule.min, null];
}

/** Values a handle can snap to: GB presets inside its bounds plus the exact saved values, so nothing loses precision. */
export function sizeStops(field: SizeField, rule: SizeRule, factor: number, scale: SizeScale = standardScale): Array<number | null> {
  const [lower, upper] = bounds(field, rule);
  const value = rule[field];
  const finite = [...new Set([...scale.gb.map(gb => gb / factor), ...(value === null ? [] : [value]), lower, ...(upper === null ? [] : [upper])])]
    .filter(n => n >= lower && (upper === null || n <= upper) && n <= sizeCap).sort((a, b) => a - b);
  return field === "min" ? finite : [...finite, null];
}

/** Reads a typed GB value. Empty means no target or unlimited; a value equal to a shown size keeps that exact saved value. */
export function parseSize(text: string, field: SizeField, rule: SizeRule, factor: number): { value: number | null } | { error: string } {
  const typed = text.trim().replace(",", ".");
  if (!typed) return field === "min" ? { error: "Enter a minimum size." } : { value: null };
  if (!/^(\d+\.?\d*|\.\d+)$/.test(typed)) return { error: `Enter the ${fieldNames[field]} size as a number of GB.` };
  const gb = Number(typed);
  const known = [rule[field], ...fields.map(f => rule[f])].find((n): n is number => n !== null && roundGb(n, factor) === gb);
  const value = known ?? gb / factor;
  if (value > sizeCap) return { error: `The ${fieldNames[field]} size must be ${Math.floor(sizeCap * factor * 100) / 100} GB or less.` };
  const [lower, upper] = bounds(field, rule);
  const neighbour = (side: "lower" | "upper") => field === "preferred" ? side === "lower" ? "minimum" : "maximum"
    : field === "min" ? rule.preferred === null ? "maximum" : "preferred" : rule.preferred === null ? "minimum" : "preferred";
  if (value < lower) return { error: `The ${fieldNames[field]} size must be at least the ${neighbour("lower")} size (${formatSize("min", lower, factor)}).` };
  if (upper !== null && value > upper) return { error: `The ${fieldNames[field]} size must not be more than the ${neighbour("upper")} size (${formatSize("min", upper, factor)}).` };
  return { value };
}

const nearest = (stops: Array<number | null>, at: number, position: (value: number | null) => number) =>
  stops.reduce((best, stop) => Math.abs(position(stop) - at) < Math.abs(position(best) - at) ? stop : best, stops[0] ?? null);

/** One size range for one quality: min and max are the ends of the bar, preferred is the dot between them. */
export function QualitySizeRange({ label, rule, runtime, scale = standardScale, texts, setText, change }: {
  label: string; rule: SizeRule; runtime: number; scale?: SizeScale;
  texts: Partial<Record<SizeField, string>>; setText: (field: SizeField, text: string | undefined) => void;
  change: (rule: SizeRule) => void;
}) {
  const factor = sizeFactor(runtime);
  const position = (value: number | null) => positionOf(value, factor, scale);
  const rail = useRef<HTMLDivElement>(null);
  const thumbs = useRef<Partial<Record<SizeField, HTMLDivElement | null>>>({});
  const drag = useRef<{ pointer: number; x: number; field: SizeField | null; tied: SizeField[] } | null>(null);
  const [active, setActive] = useState<SizeField | null>(null);
  const errors = fields.flatMap(field => {
    const text = texts[field];
    if (text === undefined) return [];
    const parsed = parseSize(text, field, rule, factor);
    return "error" in parsed ? [{ field, message: parsed.error }] : [];
  });

  // A new bound can make a pending entry valid. Apply it when its error clears
  // so the saved rule always contains the same values as the visible fields.
  const update = (field: SizeField, value: number | null) => {
    if (value === rule[field]) return;
    let next = { ...rule, [field]: value };
    for (const other of ["preferred", "min", "max"] as const) {
      const text = texts[other];
      if (other === field || text === undefined) continue;
      const parsed = parseSize(text, other, next, factor);
      if ("value" in parsed) next = { ...next, [other]: parsed.value };
    }
    change(next);
  };
  const set = (field: SizeField, value: number | null) => {
    if (texts[field] !== undefined) setText(field, undefined);
    update(field, value);
  };
  const fractionAt = (x: number) => {
    const box = rail.current!.getBoundingClientRect();
    return box.width ? Math.min(1, Math.max(0, (x - box.left) / box.width)) : 0;
  };
  const moveTo = (field: SizeField, x: number) => set(field, nearest(sizeStops(field, rule, factor, scale), fractionAt(x), position));

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || !rail.current) return;
    const at = fractionAt(event.clientX), width = rail.current.getBoundingClientRect().width || 1;
    const distance = (field: SizeField) => Math.abs(position(rule[field]) - at) * width;
    const closest = Math.min(...fields.map(distance));
    // Handles at the same spot are chosen by the first movement: left takes the lower handle, right the upper one.
    const tied = fields.filter(field => distance(field) - closest <= 1);
    const first = tied[0] ?? "min", field = tied.length === 1 ? first : null;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = { pointer: event.pointerId, x: event.clientX, field, tied };
    thumbs.current[field ?? first]?.focus({ preventScroll: true });
    setActive(field ?? first);
    if (field && !(event.target as HTMLElement).closest("[role=slider]")) moveTo(field, event.clientX);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (!current.field) {
      const dx = event.clientX - current.x;
      if (Math.abs(dx) < 3) return;
      current.field = (dx < 0 ? current.tied[0] : current.tied[current.tied.length - 1]) ?? "min";
      thumbs.current[current.field]?.focus({ preventScroll: true });
      setActive(current.field);
    }
    moveTo(current.field, event.clientX);
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    setActive(null);
  };
  const onKeyDown = (field: SizeField) => (event: KeyboardEvent<HTMLDivElement>) => {
    const stops = sizeStops(field, rule, factor, scale), index = Math.max(0, stops.indexOf(rule[field]));
    const step = ({ ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -3, PageUp: 3, Home: -stops.length, End: stops.length } as Record<string, number>)[event.key];
    if (step === undefined) return;
    event.preventDefault();
    set(field, stops[Math.min(stops.length - 1, Math.max(0, index + step))] ?? null);
  };

  const low = position(rule.min), high = position(rule.max);
  return <div className="quality-size-range" role="group" aria-label={`${label} size range`}>
    <div className="quality-size-track">
      <div ref={rail} className="quality-size-rail" data-testid="quality-size-rail" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
        <div className="quality-size-fill" style={{ left: `${low * 100}%`, width: `${(high - low) * 100}%` }} />
        {fields.map(field => {
          const stops = sizeStops(field, rule, factor, scale), text = formatSize(field, rule[field], factor);
          return <div key={field} ref={node => { thumbs.current[field] = node; }} role="slider" tabIndex={0} className="quality-size-thumb" data-field={field}
            data-empty={rule[field] === null || undefined} data-dragging={active === field || undefined} style={{ left: `${position(rule[field]) * 100}%` }}
            aria-label={`${label} ${fieldNames[field]}`} aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={Math.max(0, stops.length - 1)}
            aria-valuenow={Math.max(0, stops.indexOf(rule[field]))} aria-valuetext={text} title={`${fieldTitles[field]}: ${text}`} onKeyDown={onKeyDown(field)} />;
        })}
      </div>
      <div className="quality-size-scale" aria-hidden="true">
        {scale.gb.map((gb, slot) => <span key={gb} data-label={scale.labels.includes(gb) || undefined} style={{ left: `${slot / scale.gb.length * 100}%` }}>{scale.labels.includes(gb) ? gb : ""}</span>)}
        <span data-label style={{ left: "100%" }}>∞</span>
      </div>
    </div>
    <div className="quality-size-inputs">
      {fields.map(field => {
        const text = texts[field];
        const shown = text ?? (rule[field] === null ? "" : String(roundGb(rule[field], factor)));
        return <TextInput key={field} size="xs" inputMode="decimal" autoComplete="off" spellCheck={false}
          label={fieldTitles[field]} aria-label={`${label} ${fieldNames[field]} in GB`} classNames={{ root: "quality-size-input", label: "quality-size-input-label", wrapper: "quality-size-input-field", error: "quality-size-input-error" }}
          placeholder={field === "min" ? "0" : field === "max" ? "Unlimited" : "No target"} rightSection={shown.trim() ? <span className="quality-size-unit">GB</span> : null} rightSectionPointerEvents="none"
          value={shown}
          // Mantine links this field's message by aria-describedby; the row shows all messages once, so its own copy stays hidden.
          error={errors.find(e => e.field === field)?.message}
          onFocus={event => event.currentTarget.select()}
          onChange={event => {
            const next = event.currentTarget.value;
            const parsed = parseSize(next, field, rule, factor);
            setText(field, next);
            if ("value" in parsed) update(field, parsed.value);
          }}
          onBlur={() => { if (text !== undefined && !("error" in parseSize(text, field, rule, factor))) setText(field, undefined); }}
          onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />;
      })}
    </div>
    {errors.length > 0 && <Text className="quality-size-error" size="xs" c="var(--tantalar-color-danger)" role="alert">{errors.map(e => e.message).join(" ")}</Text>}
  </div>;
}
