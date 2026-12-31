import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
// jsdom has no layout engine; Mantine observes element sizes in browsers.
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
// The first render of a lazy page loads its modules. The default limit of 1 s measures the machine, not the page.
configure({ asyncUtilTimeout: 5_000 });

// Cancel animation frames and timers scheduled during a test (for example
// @mantine/core Transition timers queued from requestAnimationFrame) so none
// fire after jsdom tears down `window`.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
const nativeRequestAnimationFrame = globalThis.requestAnimationFrame?.bind(globalThis);
const nativeCancelAnimationFrame = globalThis.cancelAnimationFrame?.bind(globalThis);

const pendingTimeouts = new Set<ReturnType<typeof setTimeout>>();
const pendingIntervals = new Set<ReturnType<typeof setInterval>>();
const pendingRafs = new Set<number>();
let inTest = false;
let inRafDepth = 0;

function cancelPendingBrowserTimers(): void {
  if (nativeCancelAnimationFrame) {
    for (const id of pendingRafs) nativeCancelAnimationFrame(id);
  }
  pendingRafs.clear();
  for (const id of pendingTimeouts) nativeClearTimeout(id);
  pendingTimeouts.clear();
  for (const id of pendingIntervals) nativeClearInterval(id);
  pendingIntervals.clear();
}

globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
  const track = inTest || inRafDepth > 0;
  if (!track || typeof callback !== "function") {
    return nativeSetTimeout(callback, delay, ...args);
  }
  let handle: ReturnType<typeof setTimeout>;
  handle = nativeSetTimeout((...cbArgs: unknown[]) => {
    pendingTimeouts.delete(handle);
    if (typeof window === "undefined") return;
    callback(...cbArgs);
  }, delay, ...args);
  pendingTimeouts.add(handle);
  return handle;
}) as typeof setTimeout;

globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  if (id !== undefined) pendingTimeouts.delete(id);
  return nativeClearTimeout(id);
}) as typeof clearTimeout;

globalThis.setInterval = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
  const track = inTest || inRafDepth > 0;
  if (!track || typeof callback !== "function") {
    return nativeSetInterval(callback, delay, ...args);
  }
  const handle = nativeSetInterval((...cbArgs: unknown[]) => {
    if (typeof window === "undefined") {
      pendingIntervals.delete(handle);
      nativeClearInterval(handle);
      return;
    }
    callback(...cbArgs);
  }, delay, ...args);
  pendingIntervals.add(handle);
  return handle;
}) as typeof setInterval;

globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
  if (id !== undefined) pendingIntervals.delete(id);
  return nativeClearInterval(id);
}) as typeof clearInterval;

if (nativeRequestAnimationFrame && nativeCancelAnimationFrame) {
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    let handle = 0;
    handle = nativeRequestAnimationFrame((time) => {
      pendingRafs.delete(handle);
      if (typeof window === "undefined") return;
      inRafDepth += 1;
      try {
        callback(time);
      } finally {
        inRafDepth -= 1;
      }
    });
    pendingRafs.add(handle);
    return handle;
  }) as typeof requestAnimationFrame;

  globalThis.cancelAnimationFrame = ((id: number) => {
    pendingRafs.delete(id);
    nativeCancelAnimationFrame(id);
  }) as typeof cancelAnimationFrame;
}

function clearBrowserStorage(): void {
  if (typeof window === "undefined") return;
  try {
    if (typeof window.localStorage?.clear === "function") window.localStorage.clear();
  } catch {
    // Ignore restricted or custom-stubbed localStorage implementations.
  }
  try {
    if (typeof window.sessionStorage?.clear === "function") window.sessionStorage.clear();
  } catch {
    // Ignore restricted or custom-stubbed sessionStorage implementations.
  }
}

beforeEach(() => {
  inTest = true;
});

// Unmount after each test, clear timers that outlived unmount, and reset browser storage.
afterEach(() => {
  inTest = false;
  cleanup();
  cancelPendingBrowserTimers();
  clearBrowserStorage();
});

afterAll(() => {
  inTest = false;
  cleanup();
  cancelPendingBrowserTimers();
});
