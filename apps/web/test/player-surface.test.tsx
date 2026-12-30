import { MantineProvider } from "@mantine/core";
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerSurface, type PlayerNavigation } from "../src/player/PlayerSurface";

function Surface() {
  const ref = useRef<HTMLVideoElement>(null);
  return <PlayerSurface videoRef={ref} position={0} duration={600} onSeek={() => {}}
    settings={[]} info={[]} reason="" status="" error={null} disabled={false}>
    <video ref={ref} aria-label="Fixture video"><track kind="captions" label="Fixture captions" /></video>
  </PlayerSurface>;
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function cue() {
  const values = { line: "auto" as VTTCue["line"], snapToLines: true, lineAlign: "start" as VTTCue["lineAlign"] };
  const writes = vi.fn();
  const item = {} as VTTCue;
  for (const key of ["line", "snapToLines", "lineAlign"] as const) {
    Object.defineProperty(item, key, { configurable: true, get: () => values[key], set: value => {
      Object.assign(values, { [key]: value }); writes(key, value);
    } });
  }
  return { item, writes };
}
function fixture() {
  render(<MantineProvider><Surface /></MantineProvider>);
  const video = screen.getByLabelText("Fixture video") as HTMLVideoElement;
  const controls = screen.getByRole("group", { name: "Playback controls" });
  Object.defineProperties(video, {
    clientHeight: { configurable: true, value: 600 }, clientWidth: { configurable: true, value: 1000 },
    videoHeight: { configurable: true, value: 600 }, videoWidth: { configurable: true, value: 1000 },
  });
  Object.defineProperty(controls, "offsetHeight", { configurable: true, value: 160 });
  const events = new EventTarget();
  const tracks = Object.assign([] as Array<EventTarget & { cues: VTTCue[] }>, {
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  });
  Object.defineProperty(video, "textTracks", { configurable: true, value: tracks });
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  fireEvent.play(video);
  Object.defineProperty(video, "paused", { configurable: true, value: true });
  fireEvent.pause(video);
  return { video, controls, tracks };
}

describe("subtitle clearance", () => {
  it("anchors cue bottoms above the controls and does not rewrite unchanged cues", () => {
    const { video, tracks } = fixture();
    const first = cue();
    tracks.push(Object.assign(new EventTarget(), { cues: [first.item] }));
    fireEvent.timeUpdate(video);
    expect(first.item.snapToLines).toBe(false);
    expect(first.item.lineAlign).toBe("end");
    expect(Number(first.item.line)).toBeLessThan(74);
    first.writes.mockClear();
    fireEvent.timeUpdate(video);
    fireEvent.timeUpdate(video);
    expect(first.writes).not.toHaveBeenCalled();
    cleanup();
    expect(first.item.line).toBe("auto");
    expect(first.item.snapToLines).toBe(true);
    expect(first.item.lineAlign).toBe("start");
  });
  it("keeps multi-line cues clear when the browser omits lineAlign", () => {
    const { video, tracks } = fixture();
    const item = { line: "auto", snapToLines: true, text: "First line\nSecond line" } as VTTCue;
    tracks.push(Object.assign(new EventTarget(), { cues: [item] }));
    fireEvent.timeUpdate(video);
    expect(item.snapToLines).toBe(false);
    expect(Number(item.line)).toBeLessThan(56);
    cleanup();
    expect(item.line).toBe("auto");
    expect("lineAlign" in item).toBe(false);
  });
  it("places only active cues when the track reports them", () => {
    const { video, tracks } = fixture();
    const active = cue(); const idle = cue();
    tracks.push(Object.assign(new EventTarget(), { cues: [active.item, idle.item], activeCues: [active.item] }));
    fireEvent.timeUpdate(video);
    expect(active.item.lineAlign).toBe("end");
    expect(idle.writes).not.toHaveBeenCalled();
  });
  it("uses the video element box for letterboxed cue percentages", () => {
    const { video, tracks } = fixture();
    Object.defineProperties(video, { videoWidth: { configurable: true, value: 2390 }, videoHeight: { configurable: true, value: 1000 } });
    const first = cue();
    tracks.push(Object.assign(new EventTarget(), { cues: [first.item] }));
    fireEvent.timeUpdate(video);
    const cueBottom = Number(first.item.line) / 100 * video.clientHeight;
    expect(cueBottom).toBeLessThanOrEqual(440);
    expect(cueBottom).toBeGreaterThan(420);
  });
  it("keeps author-positioned top cues unchanged", () => {
    const { video, tracks } = fixture();
    const first = cue();
    first.item.line = 10;
    first.item.snapToLines = false;
    tracks.push(Object.assign(new EventTarget(), { cues: [first.item] }));
    fireEvent.timeUpdate(video);
    expect(first.item.line).toBe(10);
    expect(first.item.lineAlign).toBe("start");
    expect(first.item.snapToLines).toBe(false);
  });
  it("keeps the original cue position when no clear space remains", () => {
    const { video, controls, tracks } = fixture();
    Object.defineProperty(controls, "offsetHeight", { configurable: true, value: 590 });
    const first = cue();
    tracks.push(Object.assign(new EventTarget(), { cues: [first.item] }));
    fireEvent.timeUpdate(video);
    expect(first.item.line).toBe("auto");
    expect(first.item.snapToLines).toBe(true);
    expect(first.item.lineAlign).toBe("start");
  });
  it("reserves wrapped rows from caption length and available cue width", () => {
    const { video, tracks } = fixture();
    const item = { line: "auto", snapToLines: true, size: 40, text: "A long caption ".repeat(6) } as VTTCue;
    tracks.push(Object.assign(new EventTarget(), { cues: [item] }));
    fireEvent.timeUpdate(video);
    expect(item.snapToLines).toBe(false);
    expect(Number(item.line)).toBeLessThan(50);
  });
  it("positions newly added tracks and cues while paused", () => {
    const { tracks } = fixture();
    const first = cue();
    const track = Object.assign(new EventTarget(), { cues: [first.item] });
    tracks.push(track);
    act(() => { tracks.dispatchEvent(new Event("addtrack")); });
    expect(first.item.lineAlign).toBe("end");
    const second = cue();
    track.cues.push(second.item);
    act(() => { track.dispatchEvent(new Event("cuechange")); });
    expect(second.item.lineAlign).toBe("end");
    expect(second.item.snapToLines).toBe(false);
  });
  it("restores original cue alignment when controls hide", () => {
    vi.useFakeTimers();
    const { video, tracks } = fixture();
    const first = cue();
    tracks.push(Object.assign(new EventTarget(), { cues: [first.item] }));
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.play(video);
    expect(first.item.lineAlign).toBe("end");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(first.item.lineAlign).toBe("start");
    expect(first.item.snapToLines).toBe(true);
    expect(first.item.line).toBe("auto");
  });
  it("keeps the player mounted when focus selectors are unsupported", () => {
    vi.useFakeTimers();
    const { video } = fixture();
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (selector) {
      if (selector.includes(":has") || selector.includes(":focus-visible")) throw new DOMException("Unsupported selector", "SyntaxError");
      return matches.call(this, selector);
    });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.play(video);
    act(() => { screen.getByRole("button", { name: "Pause", exact: true }).focus(); });
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByRole("group", { name: "Playback controls" })).toBeTruthy();
  });
});

describe("full-window surface", () => {
  function Immersive({ onSeek, position = 125, duration = 600, disabled = false, navigation }: {
    onSeek: (seconds: number, commit?: boolean) => void;
    position?: number;
    duration?: number;
    disabled?: boolean;
    navigation?: PlayerNavigation;
  }) {
    const ref = useRef<HTMLVideoElement>(null);
    return <PlayerSurface videoRef={ref} position={position} duration={duration} onSeek={onSeek}
      settings={[]} info={[]} reason="" status="" error={null} disabled={disabled} navigation={navigation}
      header={<button type="button">Back to Media</button>}>
      <video ref={ref} aria-label="Fixture video" />
    </PlayerSurface>;
  }
  function mount(props: Parameters<typeof Immersive>[0]) {
    render(<MantineProvider><Immersive {...props} /></MantineProvider>);
    const video = screen.getByLabelText("Fixture video") as HTMLVideoElement;
    Object.defineProperty(video, "currentTime", { configurable: true, value: 125 });
    return video;
  }

  it("skips 10 seconds back and forward from the buttons", () => {
    const onSeek = vi.fn();
    mount({ onSeek });
    fireEvent.click(screen.getByRole("button", { name: "Back 10 seconds" }));
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    expect(onSeek.mock.calls).toEqual([[115, true], [135, true]]);
  });

  it("disables the skip buttons until the duration is known", () => {
    mount({ onSeek: vi.fn(), duration: 0 });
    expect((screen.getByRole("button", { name: "Back 10 seconds" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Forward 10 seconds" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("plays on a mouse click on the picture and ignores a tap", () => {
    const video = mount({ onSeek: vi.fn() });
    const play = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(video, "paused", { configurable: true, value: true });
    Object.defineProperty(video, "play", { configurable: true, value: play });
    fireEvent(video, new PointerEvent("click", { bubbles: true, pointerType: "touch" }));
    expect(play).not.toHaveBeenCalled();
    fireEvent(video, new PointerEvent("click", { bubbles: true, pointerType: "mouse" }));
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("shows hours in the timer for long titles", () => {
    mount({ onSeek: vi.fn(), position: 3725, duration: 6461 });
    expect(screen.getByRole("timer").textContent).toBe("1:02:05 / 1:47:41");
  });

  it("hides the header with the controls and keeps the picture cursor-free while idle", () => {
    vi.useFakeTimers();
    const video = mount({ onSeek: vi.fn() });
    const header = screen.getByRole("button", { name: "Back to Media" }).parentElement!;
    const surface = video.parentElement!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.play(video);
    expect(header.getAttribute("data-hidden")).toBe("false");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(header.getAttribute("data-hidden")).toBe("true");
    expect(surface.getAttribute("data-idle")).toBe("true");
    fireEvent.pointerMove(surface);
    expect(header.getAttribute("data-hidden")).toBe("false");
    expect(surface.getAttribute("data-idle")).toBe("false");
  });

  it("renders previous and next buttons with Shift+P and Shift+N shortcuts when navigation is present", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    mount({
      onSeek: vi.fn(),
      navigation: {
        previous: { label: "Previous episode", title: "Previous episode: S01E01 · Pilot", onSelect: onPrevious },
        next: { label: "Next episode", title: "Next episode: S01E03 · Finale", onSelect: onNext },
      },
    });
    const prevButton = screen.getByRole("button", { name: "Previous episode" }) as HTMLButtonElement;
    const nextButton = screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement;
    expect(prevButton.title).toBe("Previous episode: S01E01 · Pilot");
    expect(nextButton.title).toBe("Next episode: S01E03 · Finale");
    fireEvent.click(prevButton);
    fireEvent.click(nextButton);
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);

    // Plain p/n and key repeats do not navigate; Shift+P and Shift+N do.
    fireEvent.keyDown(window, { key: "p" });
    fireEvent.keyDown(window, { key: "n" });
    fireEvent.keyDown(window, { key: "P", shiftKey: true, repeat: true });
    fireEvent.keyDown(window, { key: "N", shiftKey: true, repeat: true });
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "P", shiftKey: true });
    fireEvent.keyDown(window, { key: "N", shiftKey: true });
    expect(onPrevious).toHaveBeenCalledTimes(2);
    expect(onNext).toHaveBeenCalledTimes(2);
  });

  it("disables boundary buttons and hides navigation buttons when navigation is absent", () => {
    mount({ onSeek: vi.fn() });
    expect(screen.queryByRole("button", { name: /Previous/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Next/ })).toBeNull();

    cleanup();
    const onNext = vi.fn();
    mount({
      onSeek: vi.fn(),
      navigation: {
        previous: { label: "Previous episode" },
        next: { label: "Next episode", onSelect: onNext },
      },
    });
    expect((screen.getByRole("button", { name: "Previous episode" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(window, { key: "P", shiftKey: true });
    expect(onNext).not.toHaveBeenCalled();

    cleanup();
    mount({
      onSeek: vi.fn(),
      disabled: true,
      navigation: {
        previous: { label: "Previous episode", onSelect: vi.fn() },
        next: { label: "Next episode", onSelect: onNext },
      },
    });
    expect((screen.getByRole("button", { name: "Previous episode" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Next episode" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(window, { key: "N", shiftKey: true });
    expect(onNext).not.toHaveBeenCalled();
  });
});
