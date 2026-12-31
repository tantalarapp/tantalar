import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { PlayerSurface } from "../src/player/PlayerSurface";
import {
  clampPreviewLeft,
  fetchMediaSegments,
  fetchSeekPreviews,
  findActiveSegment,
  findSeekPreviewCue,
  seekPreviewSpriteUrl,
  segmentKey,
  skipSegmentLabel,
  type MediaSegment,
  type SeekPreviewManifest,
  type SeekPreviewState,
} from "../src/player/player-extras-api";

const SAMPLE_SEGMENTS: readonly MediaSegment[] = [
  { kind: "recap", startSec: 0, endSec: 20, source: "chapter", confidence: 1 },
  { kind: "intro", startSec: 30, endSec: 95, source: "audio_match", confidence: 0.92 },
  { kind: "credits", startSec: 2400, endSec: 2520, source: "chapter", confidence: 1 },
];

const SAMPLE_MANIFEST: SeekPreviewManifest = {
  version: 1,
  mediaItemId: "item-42",
  status: "ready",
  durationSeconds: 100,
  intervalSeconds: 10,
  tileWidth: 160,
  tileHeight: 90,
  columns: 5,
  rows: 5,
  spriteCount: 1,
  cues: [
    { startSeconds: 0, endSeconds: 10, spriteIndex: 0, x: 0, y: 0, width: 160, height: 90 },
    { startSeconds: 10, endSeconds: 20, spriteIndex: 0, x: 160, y: 0, width: 160, height: 90 },
    { startSeconds: 20, endSeconds: 30, spriteIndex: 0, x: 320, y: 0, width: 160, height: 90 },
    { startSeconds: 90, endSeconds: 100, spriteIndex: 0, x: 640, y: 90, width: 160, height: 90 },
  ],
};

function Harness({
  position = 0,
  duration = 100,
  onSeek = vi.fn(),
  segments = SAMPLE_SEGMENTS,
  seekPreviews = { mediaId: "item-42", manifest: SAMPLE_MANIFEST } as SeekPreviewState | null,
}: {
  position?: number;
  duration?: number;
  onSeek?: (seconds: number, commit?: boolean) => void;
  segments?: readonly MediaSegment[];
  seekPreviews?: SeekPreviewState | null;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  return (
    <MantineProvider env="test">
      <PlayerSurface
        videoRef={videoRef}
        position={position}
        duration={duration}
        onSeek={onSeek}
        settings={[{ id: "speed", label: "Speed", value: "1", valueLabel: "Normal", options: [{ value: "1", label: "Normal" }], onSelect: () => undefined }]}
        info={[{ label: "Playback", value: "Direct play" }]}
        reason="Direct play"
        segments={segments}
        seekPreviews={seekPreviews}
        status=""
        disabled={false}
        error={null}
      >
        <video ref={videoRef} />
      </PlayerSurface>
    </MantineProvider>
  );
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("player extras pure helpers", () => {
  it("finds active segments with a 0.5 s tail margin and respects dismissed keys", () => {
    expect(findActiveSegment(SAMPLE_SEGMENTS, 30)?.kind).toBe("intro");
    expect(findActiveSegment(SAMPLE_SEGMENTS, 94.4)?.kind).toBe("intro");
    expect(findActiveSegment(SAMPLE_SEGMENTS, 94.5)).toBeNull();
    expect(findActiveSegment(SAMPLE_SEGMENTS, 25)).toBeNull();
    expect(findActiveSegment(SAMPLE_SEGMENTS, 2410)?.kind).toBe("credits");

    const dismissed = new Set([segmentKey(SAMPLE_SEGMENTS[1]!)]);
    expect(findActiveSegment(SAMPLE_SEGMENTS, 45, dismissed)).toBeNull();
    expect(skipSegmentLabel("intro")).toBe("Skip intro");
    expect(skipSegmentLabel("recap")).toBe("Skip recap");
    expect(skipSegmentLabel("credits")).toBe("Skip credits");
  });

  it("looks up seek preview cues accurately and clamps preview bubble horizontally", () => {
    expect(findSeekPreviewCue(SAMPLE_MANIFEST.cues, 0)).toMatchObject({ x: 0, y: 0 });
    expect(findSeekPreviewCue(SAMPLE_MANIFEST.cues, 15.2)).toMatchObject({ x: 160, y: 0 });
    expect(findSeekPreviewCue(SAMPLE_MANIFEST.cues, 100)).toMatchObject({ x: 640, y: 90 });
    expect(findSeekPreviewCue(SAMPLE_MANIFEST.cues, -1)).toBeNull();
    expect(findSeekPreviewCue([], 10)).toBeNull();

    // Left edge clamp
    expect(clampPreviewLeft(0, 800, 170, 4)).toBe(4);
    // Center un-clamped
    expect(clampPreviewLeft(0.5, 800, 170, 4)).toBe(315);
    // Right edge clamp
    expect(clampPreviewLeft(1, 800, 170, 4)).toBe(626);
  });

  it("degrades silently on 404 and network errors when fetching segments and previews", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ mediaItemId: "item-42", segments: SAMPLE_SEGMENTS, durationSec: 2600, analyzedAt: "2026-12-30T00:00:00.000Z" }), { status: 200 }))
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: "generating", mediaItemId: "item-42", manifest: null }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: "ready",
        mediaItemId: "item-42",
        manifest: SAMPLE_MANIFEST,
        vttUrl: "/api/v1/media/item-42/seek-previews/thumbnails.vtt",
        spriteUrlTemplate: "/api/v1/media/item-42/seek-previews/sprite/{index}",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }));

    expect(await fetchMediaSegments("item-42")).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/media/item-42/segments?probe=1", expect.any(Object));
    expect(await fetchMediaSegments("missing")).toEqual([]);
    expect(await fetchMediaSegments("offline")).toEqual([]);

    const generating = await fetchSeekPreviews("item-42", { prepare: true });
    expect(generating?.status).toBe("generating");
    expect(generating?.cues).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith("/api/v1/media/item-42/seek-previews?prepare=1", expect.any(Object));

    const manifest = await fetchSeekPreviews("item-42");
    expect(manifest?.status).toBe("ready");
    expect(manifest?.cues).toHaveLength(4);
    expect(await fetchSeekPreviews("missing")).toBeNull();
    expect(seekPreviewSpriteUrl("item/42", 2)).toBe("/api/v1/media/item%2F42/seek-previews/sprite/2");
  });
});

describe("Skip Intro / Recap / Credits overlay", () => {
  it("shows Skip intro during an active intro, seeks on click, and hides after skipping", () => {
    const onSeek = vi.fn();
    render(<Harness position={45} duration={2600} onSeek={onSeek} />);
    const btn = screen.getByTestId("skip-segment-button");
    expect(btn.textContent).toContain("Skip intro");
    fireEvent.click(btn);
    expect(onSeek).toHaveBeenCalledWith(95, true);
    expect(screen.queryByTestId("skip-segment-button")).toBeNull();
  });

  it("supports the S keyboard shortcut when visible and ignores S while typing or without a segment", () => {
    const onSeek = vi.fn();
    render(
      <div>
        <input aria-label="Search note" />
        <Harness position={2450} duration={2600} onSeek={onSeek} />
      </div>,
    );
    const btn = screen.getByTestId("skip-segment-button");
    expect(btn.textContent).toContain("Skip credits");

    // Typing S in an input must not trigger skip.
    const input = screen.getByLabelText("Search note");
    fireEvent.keyDown(input, { key: "s" });
    expect(onSeek).not.toHaveBeenCalled();

    // Pressing S outside inputs skips to the end of credits and hides the button.
    fireEvent.keyDown(window, { key: "s" });
    expect(onSeek).toHaveBeenCalledWith(2520, true);
    expect(screen.queryByTestId("skip-segment-button")).toBeNull();

    // Pressing S again does nothing once hidden.
    fireEvent.keyDown(window, { key: "s" });
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it("hides the skip button while a player menu is open", () => {
    render(<Harness position={10} duration={2600} />);
    expect(screen.getByTestId("skip-segment-button").textContent).toContain("Skip recap");
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.queryByTestId("skip-segment-button")).toBeNull();
  });
});

describe("Seek-bar preview picture bubble", () => {
  it("shows a clamped sprite tile and timestamp on pointer hover and hides on leave", () => {
    render(<Harness position={10} duration={100} />);
    const slider = screen.getByRole("slider", { name: "Seek" });
    const timeline = slider.parentElement!;
    Object.defineProperty(timeline, "clientWidth", { configurable: true, value: 800 });
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue({
      left: 100, right: 900, top: 700, bottom: 724, width: 800, height: 24, x: 100, y: 700, toJSON: () => ({}),
    });

    // Hover at 15% (15 s -> cue x=160, y=0)
    fireEvent.pointerMove(timeline, { clientX: 220 });
    const bubble = screen.getByTestId("seek-preview-bubble");
    const frame = screen.getByTestId("seek-preview-frame");
    expect(bubble.textContent).toBe("0:15");
    expect(frame.style.backgroundImage).toContain("/api/v1/media/item-42/seek-previews/sprite/0");
    expect(frame.style.backgroundPosition).toBe("-160px 0px");
    expect(frame.style.backgroundSize).toBe("800px 450px");
    expect(bubble.style.left).toBe("35px");

    // Hover at far right edge (100% -> 1:40, clamped inside 800px)
    fireEvent.pointerMove(timeline, { clientX: 900 });
    expect(screen.getByTestId("seek-preview-bubble").textContent).toBe("1:40");
    expect(screen.getByTestId("seek-preview-bubble").style.left).toBe("626px");

    // Pointer leave removes the bubble.
    fireEvent.pointerLeave(timeline);
    expect(screen.queryByTestId("seek-preview-bubble")).toBeNull();
  });

  it("renders no preview bubble when previews are unavailable or still generating", () => {
    render(<Harness position={10} duration={100} seekPreviews={{ mediaId: "item-42", manifest: { ...SAMPLE_MANIFEST, status: "generating", cues: [] } }} />);
    const timeline = screen.getByRole("slider", { name: "Seek" }).parentElement!;
    vi.spyOn(timeline, "getBoundingClientRect").mockReturnValue({
      left: 0, right: 800, top: 0, bottom: 24, width: 800, height: 24, x: 0, y: 0, toJSON: () => ({}),
    });
    fireEvent.pointerMove(timeline, { clientX: 400 });
    expect(screen.queryByTestId("seek-preview-bubble")).toBeNull();
  });
});
