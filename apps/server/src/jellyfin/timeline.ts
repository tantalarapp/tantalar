/**
 * Full-title HLS playlist for converted titles.
 *
 * A Jellyfin app reads its clock, its seek bar and its jumps from the
 * playlist. A playlist that starts at the resume point gives it a wrong clock.
 * So the app gets each segment of the title at once, as from a Jellyfin
 * server, and FFmpeg starts at the segment that the app asks for.
 */

export interface Timeline {
  readonly segmentMs: number;
  readonly durationMs: number;
  /** Segments in the playlist. */
  readonly count: number;
  /** First segment of the present conversion; null before the first request. */
  from: number | null;
  /** Last segment that the present conversion finished. */
  head: number;
  /** The start of a conversion that still runs. The result tells if it worked. */
  starting: Promise<boolean> | null;
}

/** An app that reads on asks for the next segments. A larger distance is a jump, and a new start is faster. */
const READ_AHEAD = 5;
/** A rest shorter than this belongs to the segment before it: the sound of a file often ends just after the picture. */
const SHORT_REST_MS = 500;
const POLL_MS = 100;
/** The longest time that one request waits for its segment. A start takes up to 32 seconds when the disk sleeps. */
export const SEGMENT_WAIT_MS = 45_000;

export function newTimeline(segmentMs: number, durationMs: number): Timeline {
  const count = Math.max(1, Math.ceil((durationMs - SHORT_REST_MS) / segmentMs));
  return { segmentMs, durationMs, count, from: null, head: -1, starting: null };
}

export const segmentName = (index: number) => `seg${String(index).padStart(5, "0")}.ts`;

/** Number of a segment name of this timeline, or null. */
export function segmentIndex(timeline: Timeline, name: string): number | null {
  const match = /^seg(\d{5,})\.ts$/.exec(name);
  const index = match ? Number(match[1]) : -1;
  return index >= 0 && index < timeline.count ? index : null;
}

export function timelinePlaylist(timeline: Timeline, base: string, query: string): string {
  const { count, segmentMs, durationMs } = timeline;
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-TARGETDURATION:${Math.ceil((segmentMs + SHORT_REST_MS) / 1000)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
  ];
  for (let index = 0; index < count; index++) {
    const length = index === count - 1 ? Math.max(1, durationMs - index * segmentMs) : segmentMs;
    lines.push(`#EXTINF:${(length / 1000).toFixed(3)},`, `${base}${segmentName(index)}${query}`);
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

export interface TimelineWorker {
  /** Contained path of a finished segment, or null. */
  file(index: number): string | null;
  /** Null when the session is closed. */
  state(): Promise<{ running: boolean; complete: boolean } | null>;
  /** Start FFmpeg at this segment and wait for its first output. */
  start(index: number): Promise<boolean>;
  /** The app closed the connection. */
  gone(): boolean;
}

/**
 * Wait for one segment, and move the conversion when it is not on its way.
 * "end" is a segment after the last one that the file has. Null means that
 * the session is closed, the start failed, the time is over or the app left.
 */
export async function timelineSegment(timeline: Timeline, index: number, worker: TimelineWorker): Promise<string | "end" | null> {
  const deadline = Date.now() + SEGMENT_WAIT_MS;
  while (!worker.gone() && Date.now() < deadline) {
    // Requests of one session take turns, so that each app has one conversion.
    if (timeline.starting) {
      if (!(await timeline.starting)) return null;
      continue;
    }
    const ready = worker.file(index);
    if (ready) return ready;
    const state = await worker.state();
    if (!state) return null;
    // Another request can start a conversion during the question above.
    if (timeline.starting) continue;
    while (timeline.from !== null && timeline.head + 1 < timeline.count && worker.file(timeline.head + 1)) timeline.head++;
    if (timeline.from !== null && index >= timeline.from) {
      if (index <= timeline.head) {
        if (worker.file(index)) continue;
        // Its file was there before and is empty or away now, so it is converted again.
      } else {
        if (state.complete) return "end";
        if (state.running && index <= timeline.head + READ_AHEAD) {
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          continue;
        }
      }
    }
    timeline.from = index;
    timeline.head = index - 1;
    timeline.starting = worker.start(index).catch(() => false).then((started) => {
      // The state of the conversion before it says nothing about this segment.
      if (!started) timeline.from = null;
      timeline.starting = null;
      return started;
    });
  }
  return null;
}
