import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type QualityConfiguration } from "../src/api";
import { QualityPage } from "../src/shell/QualityPage";
import { parseSize, sizeFactor, sizeStops } from "../src/shell/QualitySizeRange";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const configuration = (): QualityConfiguration => ({
  profiles: [
    { name: "any", preferredQualities: ["2160p", "1080p", "720p", "480p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
    { name: "hd", preferredQualities: ["1080p", "720p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true },
    { name: "uhd", preferredQualities: ["2160p", "1080p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
  ],
  sizes: {
    movie: { "480p": { min: 0, preferred: 95, max: 100 }, "720p": { min: 0, preferred: 95, max: 100 }, "1080p": { min: 0, preferred: 95, max: 100 }, "2160p": { min: 0, preferred: null, max: null } },
    series: { "480p": { min: 2, preferred: 95, max: 100 }, "720p": { min: 3, preferred: 95, max: 130 }, "1080p": { min: 4, preferred: 95, max: 130 }, "2160p": { min: 35, preferred: 95, max: null } },
  },
  recycleBinDays: 7,
});

async function openSizes() {
  vi.spyOn(api, "quality").mockResolvedValue(configuration());
  const saved = vi.spyOn(api, "saveQuality").mockResolvedValue(undefined as never);
  render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><QualityPage /></QueryClientProvider></MantineProvider>);
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Quality definitions" }));
  fireEvent.click(screen.getByRole("tab", { name: "Quality definitions" }));
  await screen.findByRole("group", { name: "Movie 1080p size range" });
  return saved;
}
const input = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;

describe("size values", () => {
  const movie = sizeFactor(120), rule = { min: 0, preferred: 95, max: 100 };

  it("keeps the saved values as exact stops and allows no target or no limit", () => {
    expect(sizeStops("preferred", rule, movie)).toContain(95);
    expect(sizeStops("preferred", rule, movie).at(-1)).toBeNull();
    expect(sizeStops("max", rule, movie).at(-1)).toBeNull();
    expect(sizeStops("min", rule, movie)).not.toContain(null);
    expect(Math.max(...sizeStops("min", rule, movie) as number[])).toBe(95);
  });

  it("reads typed GB values and keeps saved precision when a shown value is typed again", () => {
    expect(parseSize("11.95", "preferred", rule, movie)).toEqual({ value: 95 });
    expect(parseSize("0.004", "min", rule, movie)).toEqual({ value: 0.004 / movie });
    expect(parseSize("471.86", "max", rule, sizeFactor(45))).toEqual({ error: "The maximum size must be 471.85 GB or less." });
    expect(parseSize("471.85", "max", rule, sizeFactor(45))).toHaveProperty("value");
    expect(parseSize("10", "preferred", rule, movie)).toEqual({ value: 10 / movie });
    expect(parseSize("0,5", "min", rule, movie)).toEqual({ value: 0.5 / movie });
    expect(parseSize("", "preferred", rule, movie)).toEqual({ value: null });
    expect(parseSize(" ", "max", rule, movie)).toEqual({ value: null });
    // The typed value equals the shown preferred size, so it takes the exact preferred value and passes the order check.
    expect(parseSize("11.95", "max", rule, movie)).toEqual({ value: 95 });
  });

  it("rejects values that are not numbers, out of order or above the limit", () => {
    expect(parseSize("", "min", rule, movie)).toHaveProperty("error");
    expect(parseSize("abc", "max", rule, movie)).toHaveProperty("error");
    expect(parseSize("-1", "min", rule, movie)).toHaveProperty("error");
    expect(parseSize("1e3", "max", rule, movie)).toHaveProperty("error");
    expect(parseSize("12", "min", rule, movie)).toEqual({ error: "The minimum size must not be more than the preferred size (11.95 GB)." });
    expect(parseSize("13", "preferred", rule, movie)).toEqual({ error: "The preferred size must not be more than the maximum size (12.58 GB)." });
    expect(parseSize("11", "max", rule, movie)).toEqual({ error: "The maximum size must be at least the preferred size (11.95 GB)." });
    expect(parseSize("2000", "max", { min: 0, preferred: null, max: null }, movie)).toEqual({ error: "The maximum size must be 1258.29 GB or less." });
  });
});

describe("quality size ranges", () => {
  it("shows one range per quality with three handles and labelled GB inputs", async () => {
    await openSizes();
    const group = screen.getByRole("group", { name: "Movie 2160p size range" });
    expect(within(group).getAllByRole("slider").map(s => s.getAttribute("aria-valuetext"))).toEqual(["0 GB", "No target", "Unlimited"]);
    expect(input("Movie 2160p preferred in GB").value).toBe("");
    expect(input("Movie 2160p preferred in GB").placeholder).toBe("No target");
    expect(input("Episode 1080p minimum in GB").value).toBe("0.19");
    expect(input("Episode 1080p minimum in GB").inputMode).toBe("decimal");
    expect(screen.getAllByRole("group", { name: /size range$/ })).toHaveLength(8);
  });

  it("moves handles with the keyboard and saves exact converted values", async () => {
    const saved = await openSizes();
    const preferred = screen.getByRole("slider", { name: "Movie 1080p preferred" });
    fireEvent.keyDown(preferred, { key: "ArrowLeft" });
    expect(preferred.getAttribute("aria-valuetext")).toBe("10 GB");
    expect(input("Movie 1080p preferred in GB").value).toBe("10");
    const maximum = screen.getByRole("slider", { name: "Movie 1080p maximum" });
    fireEvent.keyDown(maximum, { key: "End" });
    expect(maximum.getAttribute("aria-valuetext")).toBe("Unlimited");
    fireEvent.keyDown(screen.getByRole("slider", { name: "Movie 1080p minimum" }), { key: "End" });
    expect(screen.getByRole("slider", { name: "Movie 1080p minimum" }).getAttribute("aria-valuetext")).toBe("10 GB");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    const sizes = saved.mock.calls[0]![0].sizes;
    expect(sizes.movie["1080p"]!.preferred).toBeCloseTo(10_000_000_000 / (120 * 1048576), 8);
    expect(sizes.movie["1080p"]!.min).toBe(sizes.movie["1080p"]!.preferred);
    expect(sizes.movie["1080p"]!.max).toBeNull();
    expect(sizes.series["1080p"]).toEqual({ min: 4, preferred: 95, max: 130 });
  });

  it("saves typed values, and an empty preferred or maximum means no target or no limit", async () => {
    const saved = await openSizes();
    fireEvent.change(input("Episode 720p minimum in GB"), { target: { value: "0,5" } });
    fireEvent.blur(input("Episode 720p minimum in GB"));
    expect(input("Episode 720p minimum in GB").value).toBe("0.5");
    expect(screen.getByRole("slider", { name: "Episode 720p minimum" }).getAttribute("aria-valuetext")).toBe("0.5 GB");
    fireEvent.change(input("Episode 720p maximum in GB"), { target: { value: "" } });
    fireEvent.change(input("Episode 720p preferred in GB"), { target: { value: "" } });
    fireEvent.change(input("Episode 720p minimum in GB"), { target: { value: "4.48" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0].sizes.series["720p"]).toEqual({ min: 4.48 / sizeFactor(45), preferred: null, max: null });
  });

  it("saves a typed minimum when a later preferred size makes it valid", async () => {
    const saved = await openSizes();
    const minimum = input("Movie 720p minimum in GB");
    fireEvent.change(minimum, { target: { value: "12" } });
    fireEvent.blur(minimum);
    expect(minimum.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(input("Movie 720p preferred in GB"), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0].sizes.movie["720p"]!.min).toBe(12 / sizeFactor(120));
  });

  it("commits pending sizes entered from minimum to maximum and preserves small decimals", async () => {
    const saved = await openSizes();
    for (const [field, value] of [["minimum", "20"], ["preferred", "25"], ["maximum", "30"]]) {
      const fieldInput = input(`Movie 1080p ${field} in GB`);
      fireEvent.change(fieldInput, { target: { value } });
      fireEvent.blur(fieldInput);
    }
    const small = input("Movie 720p minimum in GB");
    fireEvent.change(small, { target: { value: "0.004" } });
    fireEvent.blur(small);
    expect(small.value).toBe("0.004");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0].sizes.movie["1080p"]).toEqual({
      min: 20 / sizeFactor(120), preferred: 25 / sizeFactor(120), max: 30 / sizeFactor(120),
    });
  });

  it("blocks saving while a typed value is invalid, and discard clears it", async () => {
    const saved = await openSizes();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Movie 720p preferred" }), { key: "ArrowLeft" });
    const minimum = input("Episode 1080p minimum in GB");
    fireEvent.change(minimum, { target: { value: "50" } });
    fireEvent.blur(minimum);
    expect(minimum.value).toBe("50");
    expect(minimum.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("The minimum size must not be more than the preferred size (4.48 GB).");
    expect(document.getElementById(minimum.getAttribute("aria-describedby")!)?.textContent).toBe("The minimum size must not be more than the preferred size (4.48 GB).");
    expect(document.querySelector(`label[for="${minimum.id}"]`)?.textContent).toBe("Minimum");
    const save = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByText("Correct the size value marked in red before saving.")).toBeTruthy();
    fireEvent.change(minimum, { target: { value: "abc" } });
    expect(save.disabled).toBe(true);
    expect(saved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(input("Episode 1080p minimum in GB").value).toBe("0.19");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("shows the save bar for an invalid value even with no other change", async () => {
    await openSizes();
    fireEvent.change(input("Movie 480p minimum in GB"), { target: { value: "" } });
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Enter a minimum size.");
  });
});
