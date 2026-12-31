import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type QualityConfiguration, type VersionProfile } from "../src/api";
import { QualityPage } from "../src/shell/QualityPage";
import { VersionProfilesPage } from "../src/shell/VersionProfilesPage";
import { sizeFactor } from "../src/shell/QualitySizeRange";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });
Element.prototype.scrollIntoView = () => {};
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const movie = sizeFactor(120), episode = sizeFactor(45);
const open = { min: 0, preferred: null, max: null };
const openSizes = (): NonNullable<QualityConfiguration["remuxSizes"]> => ({ movie: { "1080p": open, "2160p": open }, series: { "1080p": open, "2160p": open } });
const configuration = (): QualityConfiguration => ({
  profiles: [
    { name: "hd", preferredQualities: ["1080p", "720p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true },
    { name: "uhd", preferredQualities: ["2160p", "1080p"], upgradeAllowed: true, cutoff: "2160p", preferProperRepack: true },
  ],
  sizes: {
    movie: { "1080p": { min: 0, preferred: 95, max: 100 }, "2160p": { min: 0, preferred: null, max: null } },
    series: { "1080p": { min: 4, preferred: 95, max: 130 }, "2160p": { min: 35, preferred: 95, max: null } },
  },
  recycleBinDays: 7,
});

const show = (page: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{page}</QueryClientProvider></MantineProvider>);
/** Renders the page on an API that keeps what it is given, as JSON. */
async function openPage(tab: "Profiles" | "Quality definitions", initial = configuration()) {
  let stored = initial;
  vi.spyOn(api, "quality").mockImplementation(async () => structuredClone(stored));
  const saved = vi.spyOn(api, "saveQuality").mockImplementation(async value => { stored = JSON.parse(JSON.stringify(value)); });
  show(<QualityPage />);
  await screen.findByRole("tab", { name: tab });
  showTab(tab);
  return saved;
}
const showTab = (name: string) => { fireEvent.mouseDown(screen.getByRole("tab", { name })); fireEvent.click(screen.getByRole("tab", { name })); };
const input = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });
const separate = () => screen.getByRole("checkbox", { name: "Use separate sizes for Blu-ray Remux releases" }) as HTMLInputElement;
const save = async (saved: { mock: { calls: Array<[QualityConfiguration]> } }) => {
  const before = saved.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(saved.mock.calls.length).toBe(before + 1));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
  return saved.mock.calls[before]![0];
};

describe("Remux sizes", () => {
  it("are off by default, start without limits and leave the settings when turned off", async () => {
    const saved = await openPage("Quality definitions");
    expect(separate().checked).toBe(false);
    expect(screen.queryByRole("group", { name: /^Remux/ })).toBeNull();
    fireEvent.click(separate());
    expect(input("Remux movie 2160p minimum in GB").value).toBe("0");
    expect(input("Remux movie 2160p maximum in GB").placeholder).toBe("Unlimited");
    const sent = await save(saved);
    expect(sent.remuxSizes).toEqual(openSizes());
    expect(sent.sizes).toEqual(configuration().sizes);
    fireEvent.click(separate());
    expect(await save(saved)).not.toHaveProperty("remuxSizes");
  });

  it("converts large sizes at each runtime and keeps movies, episodes and normal sizes apart", async () => {
    const saved = await openPage("Quality definitions");
    fireEvent.click(separate());
    type("Remux movie 2160p maximum in GB", "120");
    type("Remux movie 2160p preferred in GB", "75");
    type("Remux episode 1080p maximum in GB", "18");
    const sent = await save(saved);
    expect(sent.remuxSizes).toEqual({
      movie: { "1080p": open, "2160p": { min: 0, preferred: 75 / movie, max: 120 / movie } },
      series: { "1080p": { min: 0, preferred: null, max: 18 / episode }, "2160p": open },
    });
    expect(sent.sizes).toEqual(configuration().sizes);
  });

  it("steps a handle through the longer scale", async () => {
    const initial = { ...configuration(), remuxSizes: openSizes() };
    initial.remuxSizes.movie["2160p"] = { min: 0, preferred: null, max: 100 / movie };
    await openPage("Quality definitions", initial);
    const handle = screen.getByRole("slider", { name: "Remux movie 2160p maximum" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(input("Remux movie 2160p maximum in GB").value).toBe("120");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(input("Remux movie 2160p maximum in GB").value).toBe("150");
  });

  it("do not change with a size preset", async () => {
    const initial = { ...configuration(), remuxSizes: openSizes() };
    initial.remuxSizes.movie["1080p"] = { min: 10 / movie, preferred: 25 / movie, max: 45 / movie };
    const saved = await openPage("Quality definitions", initial);
    for (const kind of ["Movie", "Episode"]) fireEvent.click(within(screen.getByRole("radiogroup", { name: `${kind} size preset` })).getByRole("radio", { name: "Compact" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset to saved movie sizes" }));
    const sent = await save(saved);
    expect(sent.remuxSizes).toEqual(initial.remuxSizes);
    expect(sent.sizes.movie).toEqual(initial.sizes.movie);
    expect(sent.sizes.series).not.toEqual(initial.sizes.series);
  });

  it("reset to the saved state without touching the normal sizes, and come back after off and on", async () => {
    await openPage("Quality definitions");
    const reset = screen.getByRole("button", { name: "Reset to saved Remux sizes" }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    fireEvent.click(separate());
    type("Remux movie 1080p maximum in GB", "40");
    fireEvent.click(separate());
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    fireEvent.click(separate());
    expect(input("Remux movie 1080p maximum in GB").value).toBe("40");
    type("Movie 1080p maximum in GB", "14");
    fireEvent.click(reset);
    expect(separate().checked).toBe(false);
    expect(input("Movie 1080p maximum in GB").value).toBe("14");
    fireEvent.click(separate());
    expect(input("Remux movie 1080p maximum in GB").value).toBe("");
  });

  it("block saving while a typed size is invalid, until they are turned off", async () => {
    const saved = await openPage("Quality definitions", { ...configuration(), remuxSizes: openSizes() });
    type("Remux episode 2160p maximum in GB", "abc");
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(input("Episode 2160p maximum in GB").value).toBe("");
    fireEvent.click(separate());
    expect(await save(saved)).not.toHaveProperty("remuxSizes");
  });
});

describe("Blu-ray Remux only", () => {
  it("is off by default, saves in one profile and shows in its row", async () => {
    const remuxSizes = openSizes();
    const saved = await openPage("Profiles", { ...configuration(), remuxSizes });
    expect(screen.queryByText("Blu-ray Remux only")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit UHD profile" }));
    const pane = within(await screen.findByRole("dialog"));
    const box = pane.getByRole("checkbox", { name: "Blu-ray Remux only" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(pane.getByText(/checks the name, not the video/)).toBeTruthy();
    fireEvent.click(box);
    fireEvent.click(pane.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    const sent = saved.mock.calls[0]![0], [hd, uhd] = configuration().profiles;
    expect(sent.profiles).toEqual([hd, { ...uhd, remuxOnly: true }]);
    expect(sent.remuxSizes).toEqual(remuxSizes);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(await screen.findByRole("row", { name: /UHD/ })).getByText("Blu-ray Remux only")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /^HD/ })).queryByText("Blu-ray Remux only")).toBeNull();
  });

  it("leaves the profile when turned off, and an open size draft stays a draft", async () => {
    const initial = configuration();
    initial.profiles[1]!.remuxOnly = true;
    const saved = await openPage("Quality definitions", initial);
    fireEvent.click(separate());
    type("Remux movie 2160p maximum in GB", "100");
    showTab("Profiles");
    fireEvent.click(await screen.findByRole("button", { name: "Edit UHD profile" }));
    const pane = within(await screen.findByRole("dialog"));
    fireEvent.click(pane.getByRole("checkbox", { name: "Blu-ray Remux only" }));
    fireEvent.click(pane.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(JSON.parse(JSON.stringify(saved.mock.calls[0]![0]))).toEqual(JSON.parse(JSON.stringify(configuration())));
    expect(saved.mock.calls[0]![0]).not.toHaveProperty("remuxSizes");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const sent = await save(saved);
    expect(sent.remuxSizes!.movie["2160p"].max).toBe(100 / movie);
    expect(sent.profiles[1]!.remuxOnly).toBeUndefined();
  });

  it("sits next to the codec of a version profile, which starts from the quality profile and saves on its own", async () => {
    const initial = configuration(), quality = { ...initial.profiles[1]!, preferredVideoCodec: "hevc" as const };
    initial.profiles[0]!.preferredVideoCodec = "h264";
    vi.spyOn(api, "quality").mockResolvedValue(initial);
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [] } as never);
    vi.spyOn(api, "versionProfilesPage").mockResolvedValue({ items: [{ id: "archive", name: "Archive", qualityProfile: quality }, { id: "plain", name: "Living room", qualityProfile: initial.profiles[1]! }], total: 2, facets: {} } as never);
    const updated = vi.spyOn(api, "updateVersionProfile").mockResolvedValue(undefined as never);
    show(<VersionProfilesPage />);
    expect(within(await screen.findByRole("row", { name: /Archive/ })).getByText("HEVC").getAttribute("data-codec")).toBe("hevc");
    expect(within(screen.getByRole("row", { name: /Living room/ })).queryByText(/^Prefers/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit Archive" }));
    const pane = within(await screen.findByRole("dialog"));
    const codec = () => pane.getByRole("textbox", { name: "Preferred video codec" }) as HTMLInputElement;
    expect(codec().value).toBe("HEVC (H.265)");
    fireEvent.change(pane.getByLabelText("Start from quality profile"), { target: { value: "hd" } });
    expect(codec().value).toBe("H.264 (AVC)");
    fireEvent.click(codec());
    fireEvent.click(await screen.findByRole("option", { name: "No preference" }));
    fireEvent.click(pane.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(updated).toHaveBeenCalledTimes(1));
    expect(JSON.parse(JSON.stringify(updated.mock.calls[0]![1]))).toEqual({ name: "Archive", qualityProfile: configuration().profiles[0] });
  });

  it("shows in the version profile list and saves from its editor", async () => {
    const quality = configuration().profiles[1]!;
    const remux: VersionProfile = { id: "remux", name: "Archive", qualityProfile: { ...quality, remuxOnly: true } };
    const plain: VersionProfile = { id: "plain", name: "Living room", qualityProfile: quality };
    vi.spyOn(api, "quality").mockResolvedValue(configuration());
    vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [] } as never);
    vi.spyOn(api, "versionProfilesPage").mockResolvedValue({ items: [remux, plain], total: 2, facets: {} } as never);
    const updated = vi.spyOn(api, "updateVersionProfile").mockResolvedValue(undefined as never);
    show(<VersionProfilesPage />);
    expect(within(await screen.findByRole("row", { name: /Archive/ })).getByText("Blu-ray Remux only")).toBeTruthy();
    expect(within(screen.getByRole("row", { name: /Living room/ })).queryByText("Blu-ray Remux only")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit Living room" }));
    const pane = within(await screen.findByRole("dialog"));
    fireEvent.click(pane.getByRole("checkbox", { name: "Blu-ray Remux only" }));
    fireEvent.click(pane.getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(updated).toHaveBeenCalledWith("plain", { name: "Living room", qualityProfile: { ...quality, remuxOnly: true } }));
  });
});
