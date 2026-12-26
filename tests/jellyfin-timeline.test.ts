/** The full-title playlist of a converted title, and which segment starts a conversion. */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { newTimeline, segmentIndex, timelinePlaylist, timelineSegment, type TimelineWorker } from "../apps/server/src/jellyfin/timeline.js";
import { startHlsTranscode } from "../apps/server/src/serving.js";

/** A converter that finishes one segment each time the server looks at its state. */
function converter(last: number) {
  const files = new Set<number>();
  const starts: number[] = [];
  let next: number | null = null;
  const worker: TimelineWorker = {
    file: (index) => files.has(index) ? `seg${index}` : null,
    state: async () => {
      if (next !== null && next <= last) files.add(next++);
      return { running: next !== null && next <= last, complete: next !== null && next > last };
    },
    start: async (index) => {
      starts.push(index);
      files.clear();
      next = index;
      files.add(next++);
      return true;
    },
    gone: () => false,
  };
  return { worker, starts };
}

describe("full-title playlist", () => {
  it("lists every segment of the title from its start to its end", () => {
    const timeline = newTimeline(2_000, 5_400_000);
    const lines = timelinePlaylist(timeline, "/base/", "?api_key=t").split("\n");
    expect(timeline.count).toBe(2_700);
    expect(lines.filter((line) => line.startsWith("/base/"))).toHaveLength(2_700);
    expect(lines).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(lines).toContain("#EXT-X-ENDLIST");
    expect(lines).toContain("/base/seg02699.ts?api_key=t");
    const total = lines.filter((line) => line.startsWith("#EXTINF:")).reduce((sum, line) => sum + Number(line.slice(8, -1)), 0);
    expect(total).toBeCloseTo(5_400, 3);
  });

  it("gives a short rest to the segment before it, and refuses names outside the title", () => {
    const timeline = newTimeline(2_000, 6_021);
    expect(timeline.count).toBe(3);
    expect(timelinePlaylist(timeline, "", "")).toContain("#EXTINF:2.021,\nseg00002.ts");
    expect(segmentIndex(timeline, "seg00002.ts")).toBe(2);
    for (const name of ["seg00003.ts", "seg2.ts", "playlist.m3u8", "seg00001.ts.tmp"]) expect(segmentIndex(timeline, name)).toBeNull();
    expect(newTimeline(2_000, 300).count).toBe(1);
  });
});

describe("segments on demand", () => {
  it("starts at the wanted segment, reads on without a new start, and moves for a jump in each direction", async () => {
    const timeline = newTimeline(2_000, 600_000);
    const { worker, starts } = converter(299);
    for (const index of [0, 1, 2, 3]) expect(await timelineSegment(timeline, index, worker)).toBe(`seg${index}`);
    expect(starts).toEqual([0]);
    expect(await timelineSegment(timeline, 150, worker)).toBe("seg150");
    expect(await timelineSegment(timeline, 151, worker)).toBe("seg151");
    expect(await timelineSegment(timeline, 20, worker)).toBe("seg20");
    expect(starts).toEqual([0, 150, 20]);
  });

  it("runs one start for requests that arrive together", async () => {
    const timeline = newTimeline(2_000, 600_000);
    const { worker, starts } = converter(299);
    const found = await Promise.all([40, 41, 42].map((index) => timelineSegment(timeline, index, worker)));
    expect(found).toEqual(["seg40", "seg41", "seg42"]);
    expect(starts).toEqual([40]);
  });

  it("answers the end when the picture stops before the listed length", async () => {
    const timeline = newTimeline(2_000, 20_000);
    const { worker, starts } = converter(7);
    expect(await timelineSegment(timeline, 6, worker)).toBe("seg6");
    expect(await timelineSegment(timeline, 7, worker)).toBe("seg7");
    expect(await timelineSegment(timeline, 8, worker)).toBe("end");
    expect(starts).toEqual([6]);
  });

  it("does not answer the end after a jump that could not start", async () => {
    const timeline = newTimeline(2_000, 20_000);
    const { worker, starts } = converter(9);
    for (const index of [8, 9]) expect(await timelineSegment(timeline, index, worker)).toBe(`seg${index}`);
    // The conversion is complete. Other viewers use each place, so the jump back fails and the old output stays.
    const full = { ...worker, start: async () => false };
    expect(await timelineSegment(timeline, 2, full)).toBeNull();
    expect(await timelineSegment(timeline, 2, full)).toBeNull();
    expect(await timelineSegment(timeline, 8, full)).toBe("seg8");
    expect(await timelineSegment(timeline, 2, worker)).toBe("seg2");
    expect(starts).toEqual([8, 2]);
  });

  it("converts a finished segment again when its file is empty or away", async () => {
    const timeline = newTimeline(2_000, 20_000);
    const { worker, starts } = converter(9);
    for (const index of [0, 1, 2, 3]) expect(await timelineSegment(timeline, index, worker)).toBe(`seg${index}`);
    let away = true, asked = 0;
    expect(await timelineSegment(timeline, 3, { ...worker, file: (index) => index === 3 && away ? null : worker.file(index),
      start: async (index) => { away = false; return worker.start(index); }, gone: () => ++asked > 50 })).toBe("seg3");
    expect(starts).toEqual([0, 3]);
  });

  it("waits for a start from a sleeping disk", async () => {
    vi.useFakeTimers();
    try {
      const { worker } = converter(9);
      const answer = timelineSegment(newTimeline(2_000, 20_000), 3, { ...worker,
        start: async (index) => { await new Promise(done => setTimeout(done, 32_000)); return worker.start(index); } });
      await vi.advanceTimersByTimeAsync(33_000);
      expect(await answer).toBe("seg3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up when the start fails, the session closes or the app leaves", async () => {
    const { worker } = converter(9);
    const failing = newTimeline(2_000, 20_000);
    expect(await timelineSegment(failing, 3, { ...worker, start: async () => { throw new Error("worker cap reached"); } })).toBeNull();
    expect(await timelineSegment(failing, 3, worker)).toBe("seg3");
    expect(await timelineSegment(newTimeline(2_000, 20_000), 0, { ...worker, file: () => null, state: async () => null })).toBeNull();
    const starts: number[] = [];
    expect(await timelineSegment(newTimeline(2_000, 20_000), 0, { ...worker, gone: () => true, start: async (index) => { starts.push(index); return true; } })).toBeNull();
    expect(starts).toEqual([]);
  });
});

it("continues when FFmpeg needs more than 12 seconds for a jump, and closes a session that starts from nothing", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tantalar-slow-jump-")));
  const source = join(dir, "movie.mkv");
  writeFileSync(source, "film");
  const calls: string[] = [];
  const deps = { invoke: async (operation: string) => { calls.push(operation); return {}; }, resolvePath: () => source, mediaRoots: async () => [dir],
    hlsRoot: dir, resolveSegmentPath: (id: string, name: string) => join(dir, id, name), wakeDisk: async () => undefined };
  vi.useFakeTimers();
  try {
    const jump = startHlsTranscode(deps, "session", "movie", 400_000);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await jump).toMatchObject({ ok: true });
    expect(calls).toEqual(["start-worker"]);
    const plain = startHlsTranscode(deps, "session", "movie");
    await vi.advanceTimersByTimeAsync(13_000);
    expect(await plain).toMatchObject({ ok: false });
    expect(calls).toEqual(["start-worker", "start-worker", "cancel-session"]);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
