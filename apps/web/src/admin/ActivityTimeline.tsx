import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Button, Group, NativeSelect, Text, Title } from "@mantine/core";
import type { ActivityCategory } from "@tantalar/contracts";
import {
  axisTicks, eventCount, periodBetween, periodLabel, totalOf, zoomPeriod, type Period, type TimelineBar,
} from "./activity-timeline-model";
import type { ActivityLog, TimelineWindowMinutes } from "./use-activity-log";

const DRAG_START = 6;
const EDGE = 0.04;

export function ActivityTimeline({ log, colors, narrow }: {
  readonly log: ActivityLog;
  readonly colors: Readonly<Record<ActivityCategory, string>>;
  readonly narrow: boolean;
}) {
  const { range, lanes, selection, bucketMs, timeline, live, zoomed } = log;
  const length = range.to - range.from;
  const share = (at: number) => (at - range.from) / length;
  const largest = Math.max(1, ...lanes.flatMap(lane => lane.bars.map(bar => bar.count)));
  const ticks = useMemo(
    () => axisTicks(range, narrow ? 5 : 10).filter(tick => share(tick.at) > EDGE * (narrow ? 2 : 1) && share(tick.at) < 1 - EDGE * (narrow ? 2 : 1)),
    [range.from, range.to, narrow],
  );

  const plot = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; pointer: number } | null>(null);
  const dragged = useRef(false);
  const [drag, setDrag] = useState<Period | null>(null);
  const fraction = (x: number) => {
    const box = plot.current!.getBoundingClientRect();
    return box.width ? (x - box.left) / box.width : 0;
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    dragged.current = false;
    if (event.button !== 0 || !plot.current || event.clientX < plot.current.getBoundingClientRect().left) return;
    press.current = { x: event.clientX, pointer: event.pointerId };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = press.current;
    if (!start || start.pointer !== event.pointerId) return;
    if (!dragged.current) {
      if (Math.abs(event.clientX - start.x) < DRAG_START) return;
      dragged.current = true;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    setDrag(periodBetween(fraction(start.x), fraction(event.clientX), range, bucketMs));
  };
  const endDrag = (commit: boolean) => {
    press.current = null;
    if (commit && drag) log.select(drag);
    setDrag(null);
    // A drag that ends without a click must not block the next key press.
    window.setTimeout(() => { dragged.current = false; });
  };

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const bars = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const index = bars.indexOf(event.target as HTMLButtonElement);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: bars.length - 1 }[event.key];
    if (index < 0 || next === undefined) return;
    event.preventDefault();
    bars[Math.min(bars.length - 1, Math.max(0, next))]?.focus();
  };
  const isSelected = (bar: TimelineBar) => selection?.category === bar.category && selection.from === bar.from && selection.to === bar.to;

  const marked = drag ?? selection;
  const markedCount = marked
    ? totalOf(!drag && selection?.category ? lanes.filter(lane => lane.category === selection.category) : lanes, marked)
    : 0;
  const band: CSSProperties | undefined = marked
    ? { left: `${Math.max(0, share(marked.from)) * 100}%`, right: `${Math.max(0, 1 - share(marked.to)) * 100}%` }
    : undefined;

  return (
    <section
      className="tantalar-activity-map"
      aria-label="Activity timeline"
      data-testid="audit-activity-map"
      data-live={live.status === "live" || undefined}
    >
      <div className="tantalar-activity-map__head">
        <div>
          <Group gap="xs">
            <Title order={2} className="tantalar-activity-map__title">Timeline</Title>
            <span
              className="tantalar-activity-map__connection"
              data-state={live.status}
              role="status"
              aria-label={`Timeline connection: ${live.status}`}
            >
              {live.status === "live"
                ? null
                : live.status === "unavailable"
                  ? "Unavailable"
                  : live.status === "connecting"
                    ? "Connecting…"
                    : "Feed disconnected. Retrying…"}
            </span>
          </Group>
          <Text size="xs" className="tantalar-activity-map__range tantalar-tabular">
            {periodLabel(range, !zoomed)}{timeline.data ? ` · ${eventCount(totalOf(lanes))}` : ""}
          </Text>
        </div>
        <Group gap="xs" wrap="nowrap">
          {zoomed ? (
            <>
              <Button variant="default" size="xs" onClick={log.zoomOut}>Zoom out</Button>
              <Button variant="default" size="xs" onClick={log.resetZoom}>Reset</Button>
            </>
          ) : null}
          <NativeSelect
            aria-label="Activity window"
            value={zoomed ? "" : String(log.minutes)}
            onChange={(event) => { if (event.currentTarget.value) log.setMinutes(Number(event.currentTarget.value) as TimelineWindowMinutes); }}
            data={[
              ...(zoomed ? [{ value: "", label: "Zoomed" }] : []),
              { value: "5", label: "5 min" },
              { value: "15", label: "15 min" },
              { value: "30", label: "30 min" },
              { value: "360", label: "6 hr" },
              { value: "1440", label: "24 hr" },
            ]}
            size="xs"
          />
        </Group>
      </div>
      {timeline.isError ? (
        <div className="tantalar-activity-map__empty" role="alert">
          <span>Timeline could not be loaded: {timeline.error.message}</span>
          <Button variant="default" size="xs" onClick={() => void timeline.refetch()}>Try again</Button>
        </div>
      ) : timeline.isPending ? (
        <div className="tantalar-activity-map__empty" role="status">Loading timeline…</div>
      ) : (
        <div
          className="tantalar-activity-map__chart"
          aria-busy={timeline.isPlaceholderData || undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => endDrag(true)}
          onPointerCancel={() => endDrag(false)}
          onClickCapture={(event) => {
            // The click that ends a drag must not also open the bar under it.
            if (dragged.current) { event.stopPropagation(); event.preventDefault(); dragged.current = false; }
          }}
        >
          <div className="tantalar-activity-map__plot" ref={plot} aria-hidden="true">
            {ticks.map(tick => <i key={tick.at} data-day={tick.day || undefined} style={{ left: `${share(tick.at) * 100}%` }} />)}
            {band ? <div className="tantalar-activity-map__band" style={band} /> : null}
          </div>
          {lanes.length === 0 ? (
            <div className="tantalar-activity-map__none">No activity in this period</div>
          ) : lanes.map((lane) => (
            <div className="tantalar-activity-map__lane" key={lane.category}>
              <span>{lane.category}</span>
              <div role="group" aria-label={`${lane.category} events`} onKeyDown={moveFocus}
                style={{ "--activity-dark": `var(--mantine-color-${colors[lane.category]}-5)`, "--activity-light": `var(--mantine-color-${colors[lane.category]}-8)` } as CSSProperties}>
                {lane.bars.map((bar, index) => {
                  const selected = isSelected(bar);
                  const label = `${lane.category}: ${eventCount(bar.count)}, ${periodLabel(bar)}`;
                  return (
                    <button
                      type="button"
                      key={bar.from}
                      className="tantalar-activity-map__bar"
                      aria-pressed={selected}
                      // One tab stop for each lane. The arrow keys move between bars.
                      tabIndex={(lane.bars.some(isSelected) ? selected : index === lane.bars.length - 1) ? 0 : -1}
                      style={{
                        left: `${share(bar.from) * 100}%`,
                        width: `${(bar.to - bar.from) / length * 100}%`,
                        "--activity-height": `${Math.max(18, Math.sqrt(bar.count / largest) * 100)}%`,
                      } as CSSProperties}
                      aria-label={label}
                      title={label}
                      onClick={() => log.select(selected ? null : { category: bar.category, from: bar.from, to: bar.to })}
                    />
                  );
                })}
              </div>
            </div>
          ))}
          <div className="tantalar-activity-map__axis" aria-hidden="true">
            {ticks.map(tick => <span key={tick.at} data-day={tick.day || undefined} style={{ left: `${share(tick.at) * 100}%` }}>{tick.label}</span>)}
          </div>
        </div>
      )}
      <div className="tantalar-activity-map__selection">
        <Text size="sm" className="tantalar-tabular" aria-live="polite">
          {marked
            ? `${!drag && selection?.category ? `${selection.category}, ` : ""}${periodLabel(marked)} · ${eventCount(markedCount)}`
            : "Select a bar or drag across a period to list its events."}
        </Text>
        {selection && !drag ? (
          <Group gap="xs" wrap="nowrap">
            <Button variant="default" size="xs" disabled={!zoomPeriod(selection, range)} onClick={log.zoomIn}>Zoom in</Button>
            <Button variant="subtle" size="xs" onClick={() => log.select(null)}>Clear</Button>
          </Group>
        ) : null}
      </div>
    </section>
  );
}
