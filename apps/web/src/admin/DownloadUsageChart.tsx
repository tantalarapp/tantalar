/**
 * Charts for the download usage strip: a line chart for live speed and disk
 * samples, and a bar chart for received bytes per day. A missing value stays
 * empty (a gap in the line, or no bar for that day), never a fabricated zero,
 * because a missing day or sample can mean "not measured" as well as "nothing
 * sent".
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";

export interface ChartPoint {
  /** Stable identity, so a selected point stays selected while new samples arrive. */
  readonly key: string;
  /** Position on the x axis: a day number or a time in milliseconds. */
  readonly x: number;
  /** Measured value, or null when nothing was measured. */
  readonly value: number | null;
  /** Full label for the readout, such as "Tue 15 Dec" or "14:02:31". */
  readonly label: string;
  /** Value of the second series at the same moment, or null when it was not measured. */
  readonly secondary?: number | null;
}

/** A second line with its own fixed scale from 0 to `max`, labelled on the right edge. */
export interface SecondarySeries {
  /** Words after the value in the readout and the accessible text, such as "data volume used". */
  readonly name: string;
  readonly max: number;
  readonly format: (value: number) => string;
}

export interface ChartTick {
  readonly x: number;
  readonly label: string;
}

interface Props {
  readonly points: readonly ChartPoint[];
  readonly domain: readonly [number, number];
  readonly xTicks: readonly ChartTick[];
  /** Points further apart than this are not joined. */
  readonly maxStep: number;
  /** "/s" for speed, "" for amounts. */
  readonly unitSuffix: string;
  /** Text for a point with no value. */
  readonly missingText: string;
  readonly label: string;
  /** Controls shown at the end of the readout row. */
  readonly actions?: ReactNode;
  readonly secondary?: SecondarySeries;
  /** "line" for continuous live samples, "bar" for discrete daily totals. */
  readonly variant?: "line" | "bar";
}

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const PAD = { top: 8, right: 8, bottom: 22 } as const;

/** Round axis steps in the same 1024-based units as formatBytes, so tick labels match the figures. */
export function byteTicks(max: number): { ticks: number[]; unit: number; unitLabel: string } {
  let power = 0;
  while (power < UNITS.length - 1 && max / 1_024 ** (power + 1) >= 1) power += 1;
  const unit = 1_024 ** power;
  const scaled = Math.max(max / unit, 1);
  const raw = scaled / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  // Whole bytes only: no "0.5 B" tick.
  const step = power === 0 && raw < 1 ? 1 : [1, 2, 2.5, 5, 10].map(factor => factor * magnitude).find(candidate => candidate >= raw - 1e-9) ?? 10 * magnitude;
  const ticks: number[] = [0];
  while (ticks[ticks.length - 1]! < scaled - 1e-9) ticks.push(Number((ticks.length * step).toFixed(6)));
  return { ticks: ticks.map(value => value * unit), unit, unitLabel: UNITS[power]! };
}

/** Monotone cubic through the points (Fritsch–Carlson), so the curve never overshoots a value or dips below zero. */
export function monotonePath(points: ReadonlyArray<readonly [number, number]>): string {
  const n = points.length;
  const f = (value: number) => Math.round(value * 100) / 100;
  if (n < 3) return points.map(([x, y], index) => `${index ? "L" : "M"}${f(x)},${f(y)}`).join("");
  const dx: number[] = [];
  const slope: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx.push(points[i + 1]![0] - points[i]![0]);
    slope.push((points[i + 1]![1] - points[i]![1]) / dx[i]!);
  }
  const tangent = [slope[0]!];
  for (let i = 1; i < n - 1; i += 1) {
    const a = slope[i - 1]!;
    const b = slope[i]!;
    tangent.push(a * b <= 0 ? 0 : 3 * (dx[i - 1]! + dx[i]!) / ((2 * dx[i]! + dx[i - 1]!) / a + (dx[i]! + 2 * dx[i - 1]!) / b));
  }
  tangent.push(slope[n - 2]!);
  let path = `M${f(points[0]![0])},${f(points[0]![1])}`;
  for (let i = 0; i < n - 1; i += 1) {
    const [x0, y0] = points[i]!;
    const [x1, y1] = points[i + 1]!;
    const third = dx[i]! / 3;
    path += `C${f(x0 + third)},${f(y0 + tangent[i]! * third)},${f(x1 - third)},${f(y1 - tangent[i + 1]! * third)},${f(x1)},${f(y1)}`;
  }
  return path;
}

/** Flat bottom on the baseline, subtle top corners so bars stay crisp at both 7-day and 30-day widths. */
export function barPath(x: number, y: number, width: number, height: number): string {
  const f = (value: number) => Math.round(value * 100) / 100;
  const r = Math.min(3, width / 3, height / 2);
  const right = x + width;
  const bottom = y + height;
  if (r <= 0.25) return `M${f(x)},${f(bottom)}V${f(y)}H${f(right)}V${f(bottom)}Z`;
  return `M${f(x)},${f(bottom)}V${f(y + r)}Q${f(x)},${f(y)} ${f(x + r)},${f(y)}H${f(right - r)}Q${f(right)},${f(y)} ${f(right)},${f(y + r)}V${f(bottom)}Z`;
}

/** Splits the points into runs of measured values. A missing value or a long pause starts a new run. */
export function segments(points: readonly ChartPoint[], maxStep: number): ChartPoint[][] {
  const runs: ChartPoint[][] = [];
  let run: ChartPoint[] = [];
  for (const point of points) {
    const previous = run[run.length - 1];
    if (point.value === null || (previous && point.x - previous.x > maxStep)) {
      if (run.length) runs.push(run);
      run = [];
    }
    if (point.value !== null) run.push(point);
  }
  if (run.length) runs.push(run);
  return runs;
}

function tickLabel(value: number, unit: number, unitLabel: string, suffix: string): string {
  return value === 0 ? "0" : `${Number((value / unit).toFixed(2))} ${unitLabel}${suffix}`;
}

/** Same rounding as formatBytes, with an optional "/s". */
export function valueLabel(value: number, suffix: string): string {
  if (value < 1_024) return `${Math.round(value)} B${suffix}`;
  let power = 0;
  let amount = value;
  while (amount >= 1_024 && power < UNITS.length - 1) { amount /= 1_024; power += 1; }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${UNITS[power]}${suffix}`;
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 640, height: 136 });
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize(current => current.width === width && current.height === height ? current : { width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

export function UsageChart({ points, domain, xTicks, maxStep, unitSuffix, missingText, label, actions, secondary, variant = "line" }: Props) {
  const [box, { width, height }] = useSize();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const gradientId = `usage-fill-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const bars = variant === "bar";

  const values = points.flatMap(point => point.value === null ? [] : [point.value]);
  const { ticks, unit, unitLabel } = byteTicks(Math.max(0, ...values));
  const top = ticks[ticks.length - 1]!;
  const labels = ticks.map(tick => tickLabel(tick, unit, unitLabel, unitSuffix));
  const left = Math.max(...labels.map(text => text.length)) * 6.2 + 12;
  const rightLabels = secondary ? [secondary.format(0), secondary.format(secondary.max)] : [];
  const right = width - PAD.right - (secondary ? Math.max(...rightLabels.map(text => text.length)) * 6.2 + 8 : 0);
  const bottom = height - PAD.bottom;
  const plotWidth = Math.max(1, right - left);
  const bandCount = Math.max(1, domain[1] - domain[0] + 1);
  const slotWidth = plotWidth / bandCount;
  const barWidth = Math.max(3, Math.min(36, slotWidth * 0.64));
  const span = domain[1] - domain[0] || 1;
  const xOf = (x: number) => bars
    ? left + (x - domain[0] + 0.5) * slotWidth
    : left + (x - domain[0]) / span * plotWidth;
  const yOf = (value: number) => bottom - value / top * (bottom - PAD.top);
  const y2Of = (value: number) => bottom - Math.min(1, Math.max(0, value / secondary!.max)) * (bottom - PAD.top);

  const activeIndex = activeKey === null ? -1 : points.findIndex(point => point.key === activeKey);
  // The live window and the server's calendar both move. Release an expired pin.
  useEffect(() => {
    if (activeKey !== null && activeIndex < 0) {
      setActiveKey(null);
      setPinned(false);
    }
  }, [activeKey, activeIndex]);
  const active = activeIndex >= 0 ? points[activeIndex] : undefined;
  const shownIndex = activeIndex >= 0 ? activeIndex : points.length - 1;
  const shown = points[shownIndex];
  const amount = (point: ChartPoint) => point.value === null ? missingText : valueLabel(point.value, unitSuffix);
  const amount2 = (point: ChartPoint) => typeof point.secondary === "number" ? secondary!.format(point.secondary) : "unavailable";
  const spoken = (point: ChartPoint) => `${point.label}: ${amount(point)}${secondary ? `, ${secondary.name} ${amount2(point)}` : ""}`;

  const nearest = (clientX: number, element: Element) => {
    const x = clientX - element.getBoundingClientRect().left;
    let best: ChartPoint | undefined;
    for (const point of points) if (!best || Math.abs(xOf(point.x) - x) < Math.abs(xOf(best.x) - x)) best = point;
    return best?.key ?? null;
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || points.length === 0) return;
    // Capture keeps a drag inspecting when the finger or mouse leaves the plot.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const key = nearest(event.clientX, event.currentTarget);
    // A click on the point that is already pinned releases it.
    if (pinned && key === activeKey && event.pointerType === "mouse") { setPinned(false); return; }
    setPinned(true);
    setActiveKey(key);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const dragging = event.buttons !== 0;
    // Touch and pen inspect only while down; a pinned point stays until the next press.
    if (!dragging && (event.pointerType !== "mouse" || pinned)) return;
    setActiveKey(nearest(event.clientX, event.currentTarget));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (points.length === 0) return;
    if (event.key === "Escape") {
      if (activeKey === null) return;
      event.preventDefault();
      setPinned(false);
      setActiveKey(null);
      return;
    }
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -7, PageUp: 7 };
    const next = event.key === "Home" ? 0 : event.key === "End" ? points.length - 1 : event.key in steps ? shownIndex + steps[event.key]! : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setPinned(true);
    setActiveKey(points[Math.min(points.length - 1, Math.max(0, next))]!.key);
  };

  const runs = bars ? [] : segments(points, maxStep);
  const runs2 = !bars && secondary ? segments(points.map(point => ({ ...point, value: point.secondary ?? null })), maxStep) : [];
  // Thin the axis labels from the newest end, so the latest day or minute always has one.
  const tickGap = xTicks.length > 1 ? Math.abs(xOf(xTicks[1]!.x) - xOf(xTicks[0]!.x)) : Infinity;
  const maxLabelChars = Math.max(0, ...xTicks.map(tick => tick.label.length));
  const labelWidth = maxLabelChars * 6.2 + (bars && maxLabelChars <= 4 ? 10 : 20);
  const stride = Math.max(1, Math.ceil(labelWidth / tickGap));
  const shownTicks = xTicks.filter((_, index) => (xTicks.length - 1 - index) % stride === 0);

  return <div className="tantalar-usage-chart">
    <div className="tantalar-usage-chart__bar">
      <p className="tantalar-usage-chart__readout" data-testid="usage-chart-readout" data-active={active ? "" : undefined} aria-hidden="true">
        {secondary
          ? <>
            <span className="tantalar-usage-chart__series">
              <span className="tantalar-usage-chart__key" />
              <span className="tantalar-usage-chart__value">{shown ? amount(shown) : ""}</span>
            </span>
            <span className="tantalar-usage-chart__series" data-testid="usage-chart-secondary">
              <span className="tantalar-usage-chart__key" data-secondary="" />
              <span className="tantalar-usage-chart__value">{shown && typeof shown.secondary === "number" ? secondary.format(shown.secondary) : "Unavailable"}</span>
              <span className="tantalar-usage-chart__when">{secondary.name}</span>
            </span>
          </>
          : <span className="tantalar-usage-chart__value">{shown ? amount(shown) : ""}</span>}
        <span className="tantalar-usage-chart__when">{shown?.label ?? ""}</span>
      </p>
      {actions}
    </div>
    <div ref={box} className="tantalar-usage-chart__plot" role="slider" tabIndex={0} aria-label={label}
      aria-valuemin={0} aria-valuemax={Math.max(0, points.length - 1)} aria-valuenow={Math.max(0, shownIndex)}
      aria-valuetext={shown ? spoken(shown) : undefined}
      data-testid="usage-chart" data-variant={variant} data-pinned={pinned || undefined}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove}
      onPointerUp={event => event.currentTarget.releasePointerCapture?.(event.pointerId)}
      onPointerLeave={() => { if (!pinned) setActiveKey(null); }}
      onKeyDown={onKeyDown}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        {!bars && <defs>
          <linearGradient id={gradientId} x1="0" y1={PAD.top} x2="0" y2={bottom} gradientUnits="userSpaceOnUse">
            <stop offset="0" className="tantalar-usage-chart__fill-top" />
            <stop offset="1" className="tantalar-usage-chart__fill-bottom" />
          </linearGradient>
        </defs>}
        {ticks.map((tick, index) => <g key={tick} className="tantalar-usage-chart__grid" data-base={index === 0 || undefined}>
          <line x1={left} x2={right} y1={yOf(tick)} y2={yOf(tick)} />
          <text x={left - 8} y={yOf(tick)} dy="0.32em" textAnchor="end">{labels[index]}</text>
        </g>)}
        {secondary && [0, secondary.max].map((value, index) => <text key={value} className="tantalar-usage-chart__y2"
          x={right + 8} y={y2Of(value)} dy="0.32em" textAnchor="start">{rightLabels[index]}</text>)}
        {shownTicks.map(tick => {
          const x = xOf(tick.x);
          const half = tick.label.length * 3.2;
          const anchor = bars
            ? (x - left < half ? "start" : right - x < half ? "end" : "middle")
            : (x - left < 20 ? "start" : right - x < 20 ? "end" : "middle");
          const textX = !bars ? x
            : anchor === "end" ? Math.min(right, x + barWidth / 2)
              : anchor === "start" ? Math.max(left, x - barWidth / 2)
                : x;
          const isTickActive = bars && active?.x === tick.x;
          return <text key={tick.x} className="tantalar-usage-chart__x" data-active={isTickActive || undefined} x={textX} y={height - 6} textAnchor={anchor}>{tick.label}</text>;
        })}
        {bars && active && <rect className="tantalar-usage-chart__slot" data-testid="usage-chart-slot"
          x={left + (active.x - domain[0]) * slotWidth} y={PAD.top}
          width={slotWidth} height={bottom - PAD.top} />}
        {bars && points.map(point => {
          if (point.value === null || point.value <= 0) return null;
          const cx = xOf(point.x);
          const barHeight = Math.max(2, bottom - yOf(point.value));
          const isSelected = active?.key === point.key;
          const isDimmed = Boolean(active && !isSelected);
          return <path key={point.key} className="tantalar-usage-chart__column"
            data-testid="usage-chart-bar"
            data-active={isSelected || undefined}
            data-dimmed={isDimmed || undefined}
            d={barPath(cx - barWidth / 2, bottom - barHeight, barWidth, barHeight)} />;
        })}
        {/* Under the speed line, so the accent stays on top. */}
        {runs2.map(run => {
          const coords = run.map(point => [xOf(point.x), y2Of(point.value!)] as const);
          return coords.length === 1
            ? <circle key={run[0]!.key} className="tantalar-usage-chart__single2" cx={coords[0]![0]} cy={coords[0]![1]} r={2.5} />
            : <path key={run[0]!.key} d={monotonePath(coords)} className="tantalar-usage-chart__line2" data-testid="usage-chart-run2" />;
        })}
        {runs.map(run => {
          const coords = run.map(point => [xOf(point.x), yOf(point.value!)] as const);
          if (coords.length === 1) return <circle key={run[0]!.key} className="tantalar-usage-chart__single" cx={coords[0]![0]} cy={coords[0]![1]} r={3} />;
          const line = monotonePath(coords);
          const first = coords[0]!;
          const last = coords[coords.length - 1]!;
          return <g key={run[0]!.key} data-testid="usage-chart-run">
            <path d={`${line}L${last[0]},${bottom}L${first[0]},${bottom}Z`} fill={`url(#${gradientId})`} />
            <path d={line} className="tantalar-usage-chart__line" />
          </g>;
        })}
        {!bars && active && <g className="tantalar-usage-chart__cursor">
          <line x1={xOf(active.x)} x2={xOf(active.x)} y1={PAD.top} y2={bottom} />
          {secondary && typeof active.secondary === "number" && <circle data-secondary="" cx={xOf(active.x)} cy={y2Of(active.secondary)} r={3.5} />}
          {active.value !== null && <circle cx={xOf(active.x)} cy={yOf(active.value)} r={4} />}
        </g>}
      </svg>
    </div>
  </div>;
}
