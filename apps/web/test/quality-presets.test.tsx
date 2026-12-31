import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MantineProvider } from "@mantine/core";
import { api, type QualityConfiguration } from "../src/api";
import { QualityPage } from "../src/shell/QualityPage";
import { applyPreset, hundredItems, matchingPreset, type SizeKind, type SizePreset } from "../src/shell/QualitySizePresets";
import { sizeFactor } from "../src/shell/QualitySizeRange";

Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });
// jsdom has no scrolling. The select scrolls to its chosen option.
Element.prototype.scrollIntoView = () => {};
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const movie = sizeFactor(120), episode = sizeFactor(45);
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

/** Renders the page on an API that keeps what it is given. */
async function open(tab: "Profiles" | "Quality definitions", initial = configuration()) {
  let stored = initial;
  vi.spyOn(api, "quality").mockImplementation(async () => structuredClone(stored));
  const saved = vi.spyOn(api, "saveQuality").mockImplementation(async value => { stored = structuredClone(value); });
  render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><QualityPage /></QueryClientProvider></MantineProvider>);
  await screen.findByRole("tab", { name: tab });
  showTab(tab);
  return saved;
}
const showTab = (name: string) => { fireEvent.mouseDown(screen.getByRole("tab", { name })); fireEvent.click(screen.getByRole("tab", { name })); };
const input = (name: string) => screen.getByRole("textbox", { name }) as HTMLInputElement;
const presetOf = (kind: "Movie" | "Episode") => within(screen.getByRole("radiogroup", { name: `${kind} size preset` }));
const choose = (kind: "Movie" | "Episode", name: string) => fireEvent.click(presetOf(kind).getByRole("radio", { name }));
const isChosen = (kind: "Movie" | "Episode", name: string) => (presetOf(kind).getByRole("radio", { name }) as HTMLInputElement).checked;
const preview = (kind: "Movie" | "Episode", quality: string) => within(within(screen.getByRole("table", { name: `${kind} size preview` })).getByRole("row", { name: new RegExp(`^${quality}`) })).getAllByRole("cell").map(cell => cell.textContent);
const save = async (saved: { mock: { calls: Array<[QualityConfiguration]> } }) => {
  const before = saved.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(saved.mock.calls.length).toBe(before + 1));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
  return saved.mock.calls[before]![0];
};

describe("size preset values", () => {
  it.each<[SizePreset, SizeKind, number[]]>([
    ["compact", "movie", [2.3, 4, 8, 16]], ["compact", "series", [0.9, 2, 4, 6]],
    ["balanced", "movie", [2.5, 7, 13, 25]], ["balanced", "series", [1.5, 4, 4.48, 8]],
    ["generous", "movie", [5, 12, 19, 40]], ["generous", "series", [3, 6, 7, 12]],
  ])("%s sets the %s sizes and keeps the other qualities and minimums", (preset, kind, gb) => {
    const before = configuration().sizes[kind], after = applyPreset(preset, kind, before);
    const factor = kind === "movie" ? movie : episode;
    const sizes = [after["1080p"]!.preferred, after["1080p"]!.max, after["2160p"]!.preferred, after["2160p"]!.max];
    sizes.forEach((size, index) => expect(size! * factor).toBeCloseTo(gb[index]!, 8));
    expect(after["480p"]).toEqual(before["480p"]);
    expect(after["720p"]).toEqual(before["720p"]);
    expect([after["1080p"]!.min, after["2160p"]!.min]).toEqual([before["1080p"]!.min, before["2160p"]!.min]);
    expect(matchingPreset(kind, after)).toBe(preset);
    expect(before).toEqual(configuration().sizes[kind]);
  });

  it("lowers a minimum above the preferred size, so each rule stays in order", () => {
    const rules = { ...configuration().sizes.movie, "1080p": { min: 10 / movie, preferred: null, max: null }, "2160p": { min: 30 / movie, preferred: 40 / movie, max: 60 / movie } };
    for (const preset of ["compact", "balanced", "generous"] as const) for (const rule of Object.values(applyPreset(preset, "movie", rules))) {
      expect(rule.min).toBeLessThanOrEqual(rule.preferred!);
      expect(rule.preferred!).toBeLessThanOrEqual(rule.max!);
    }
  });

  it("matches no preset for the default sizes and estimates 100 items", () => {
    expect(matchingPreset("movie", configuration().sizes.movie)).toBeNull();
    expect(matchingPreset("series", configuration().sizes.series)).toBeNull();
    expect(hundredItems(2.3 / movie, "movie")).toBe("230 GB");
    expect(hundredItems(13 / movie, "movie")).toBe("1.3 TB");
    expect(hundredItems(4.48 / episode, "series")).toBe("448 GB");
  });
});

describe("size presets on the page", () => {
  it("previews a preset for one kind and saves it only on request", async () => {
    const saved = await open("Quality definitions");
    expect(isChosen("Movie", "Custom")).toBe(true);
    choose("Movie", "Compact");
    expect(preview("Movie", "1080p")).toEqual(["11.95 GBMax 12.58 GB", "2.3 GBMax 4 GB", "230 GBUp to 400 GB"]);
    expect(preview("Movie", "2160p")).toEqual(["No targetNo maximum", "8 GBMax 16 GB", "800 GBUp to 1.6 TB"]);
    expect(input("Movie 1080p preferred in GB").value).toBe("2.3");
    expect(isChosen("Episode", "Custom")).toBe(true);
    expect(saved).not.toHaveBeenCalled();
    const sent = await save(saved);
    expect(sent.sizes.movie).toEqual(applyPreset("compact", "movie", configuration().sizes.movie));
    expect(sent.sizes.series).toEqual(configuration().sizes.series);
    expect(sent).not.toHaveProperty("preferredVideoCodec");
    expect(isChosen("Movie", "Compact")).toBe(true);
  });

  it("resets one kind to its saved sizes and leaves the other kind alone", async () => {
    await open("Quality definitions");
    const reset = screen.getByRole("button", { name: "Reset to saved movie sizes" }) as HTMLButtonElement;
    expect(reset.disabled).toBe(true);
    choose("Movie", "Generous"); choose("Episode", "Balanced");
    fireEvent.click(reset);
    expect(input("Movie 1080p preferred in GB").value).toBe("11.95");
    expect(isChosen("Movie", "Custom")).toBe(true);
    expect(isChosen("Episode", "Balanced")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Reset to saved episode sizes" }));
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("starts each preset from the sizes set by hand, and Custom brings those back", async () => {
    await open("Quality definitions");
    fireEvent.change(input("Movie 1080p minimum in GB"), { target: { value: "3" } });
    fireEvent.change(input("Movie 720p minimum in GB"), { target: { value: "1" } });
    choose("Movie", "Compact");
    expect(input("Movie 1080p minimum in GB").value).toBe("2.3");
    expect(screen.getByText("The 1080p minimum changes from 3 GB to 2.3 GB.")).toBeTruthy();
    choose("Movie", "Generous");
    expect(input("Movie 1080p minimum in GB").value).toBe("3");
    expect(input("Movie 720p minimum in GB").value).toBe("1");
    choose("Movie", "Custom");
    expect(input("Movie 1080p preferred in GB").value).toBe("11.95");
    expect(input("Movie 1080p minimum in GB").value).toBe("3");
  });

  it("brings back saved sizes that equal a preset when Custom follows another preset", async () => {
    const initial = configuration();
    initial.sizes.movie = applyPreset("balanced", "movie", initial.sizes.movie);
    await open("Quality definitions", initial);
    choose("Movie", "Compact");
    choose("Movie", "Custom");
    expect(isChosen("Movie", "Custom")).toBe(true);
    expect(input("Movie 1080p preferred in GB").value).toBe("2.5");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    fireEvent.change(input("Movie 1080p maximum in GB"), { target: { value: "abc" } });
    choose("Movie", "Custom");
    choose("Movie", "Compact");
    expect(input("Movie 1080p maximum in GB").value).toBe("4");
  });

  it("keeps an edit made during a preview apart from the previewed sizes", async () => {
    const initial = configuration();
    initial.sizes.movie["1080p"] = { min: 10 / movie, preferred: 11 / movie, max: 12 / movie };
    await open("Quality definitions", initial);
    choose("Movie", "Compact");
    fireEvent.change(input("Movie 720p minimum in GB"), { target: { value: "1" } });
    expect(isChosen("Movie", "Compact")).toBe(true);
    choose("Movie", "Generous");
    expect(input("Movie 1080p minimum in GB").value).toBe("5");
    choose("Movie", "Custom");
    expect(input("Movie 1080p minimum in GB").value).toBe("10");
    expect(input("Movie 1080p maximum in GB").value).toBe("12");
    expect(input("Movie 720p minimum in GB").value).toBe("1");
    choose("Movie", "Compact");
    fireEvent.change(input("Movie 1080p maximum in GB"), { target: { value: "6" } });
    choose("Movie", "Generous");
    choose("Movie", "Custom");
    expect([input("Movie 1080p maximum in GB").value, input("Movie 2160p maximum in GB").value]).toEqual(["6", "16"]);
  });

  it("says when a saved minimum changes", async () => {
    const initial = configuration();
    initial.sizes.movie["1080p"] = { min: 10 / movie, preferred: 11 / movie, max: 12 / movie };
    await open("Quality definitions", initial);
    choose("Movie", "Balanced");
    expect(screen.getByText("The 1080p minimum changes from 10 GB to 2.5 GB.")).toBeTruthy();
  });

  it("replaces an invalid typed size, but keeps one in a quality that presets do not set", async () => {
    await open("Quality definitions");
    fireEvent.change(input("Movie 1080p maximum in GB"), { target: { value: "abc" } });
    fireEvent.change(input("Movie 720p maximum in GB"), { target: { value: "abc" } });
    choose("Movie", "Compact");
    expect(input("Movie 1080p maximum in GB").value).toBe("4");
    expect(input("Movie 720p maximum in GB").value).toBe("abc");
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("selects Custom for saved preset sizes, and after an edit", async () => {
    const initial = configuration();
    initial.sizes.movie = applyPreset("balanced", "movie", initial.sizes.movie);
    await open("Quality definitions", initial);
    expect(isChosen("Movie", "Balanced")).toBe(true);
    choose("Movie", "Custom");
    expect(isChosen("Movie", "Custom")).toBe(true);
    expect(input("Movie 1080p preferred in GB").value).toBe("2.5");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    choose("Movie", "Balanced");
    fireEvent.change(input("Movie 1080p maximum in GB"), { target: { value: "8" } });
    expect(isChosen("Movie", "Custom")).toBe(true);
  });

  it("saves a profile without the sizes that are still a preview", async () => {
    const saved = await open("Quality definitions");
    choose("Movie", "Compact");
    showTab("Profiles");
    fireEvent.click(await screen.findByRole("button", { name: "Edit HD profile" }));
    const pane = within(await screen.findByRole("dialog"));
    fireEvent.click(pane.getByRole("checkbox", { name: "Allow upgrades" }));
    fireEvent.click(pane.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0].sizes).toEqual(configuration().sizes);
    expect(saved.mock.calls[0]![0].profiles[1]!.upgradeAllowed).toBe(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const sent = await save(saved);
    expect(sent.sizes.movie).toEqual(applyPreset("compact", "movie", configuration().sizes.movie));
    expect(sent.profiles[1]!.upgradeAllowed).toBe(false);
  });
});

describe("preferred video codec", () => {
  const edit = async (profile: string) => {
    fireEvent.click(await screen.findByRole("button", { name: `Edit ${profile} profile` }));
    return within(await screen.findByRole("dialog"));
  };
  const pick = async (pane: ReturnType<typeof within>, name: string) => {
    fireEvent.click(pane.getByRole("textbox", { name: "Preferred video codec" }));
    fireEvent.click(await screen.findByRole("option", { name }));
  };
  const savePane = async (pane: ReturnType<typeof within>, saved: { mock: { calls: Array<[QualityConfiguration]> } }) => {
    const before = saved.mock.calls.length;
    fireEvent.click(pane.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saved.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    return JSON.parse(JSON.stringify(saved.mock.calls[before]![0])) as QualityConfiguration;
  };
  const row = (name: RegExp) => within(screen.getByRole("row", { name }));

  it("belongs to one profile, shows in its row and leaves the profile when cleared", async () => {
    const saved = await open("Profiles");
    expect(screen.queryByRole("textbox", { name: "Preferred video codec" })).toBeNull();
    let pane = await edit("HD");
    expect((pane.getByRole("textbox", { name: "Preferred video codec" }) as HTMLInputElement).value).toBe("No preference");
    await pick(pane, "HEVC (H.265)");
    const [any, hd, uhd] = configuration().profiles;
    expect((await savePane(pane, saved)).profiles).toEqual([any, { ...hd, preferredVideoCodec: "hevc" }, uhd]);
    expect(await screen.findByText("HEVC")).toBeTruthy();
    expect(row(/^HD/).getByText("HEVC")).toBeTruthy();
    expect(row(/^UHD/).getByText("No preference")).toBeTruthy();
    pane = await edit("UHD");
    await pick(pane, "H.264 (AVC)");
    expect((await savePane(pane, saved)).profiles.map(profile => profile.preferredVideoCodec)).toEqual([undefined, "hevc", "h264"]);
    pane = await edit("HD");
    await pick(pane, "No preference");
    expect((await savePane(pane, saved)).profiles[1]).toEqual(hd);
  });

  it("does not save after Cancel", async () => {
    const saved = await open("Profiles");
    let pane = await edit("HD");
    await pick(pane, "HEVC (H.265)");
    fireEvent.click(pane.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    pane = await edit("HD");
    expect((pane.getByRole("textbox", { name: "Preferred video codec" }) as HTMLInputElement).value).toBe("No preference");
    expect(saved).not.toHaveBeenCalled();
  });

  it("moves the one codec of an older document into the profiles and never sends it back", async () => {
    const profiles = configuration().profiles;
    profiles[2]!.preferredVideoCodec = "h264";
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ...configuration(), profiles, preferredVideoCodec: "hevc" }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    try {
      render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient()}><QualityPage /></QueryClientProvider></MantineProvider>);
      const pane = await edit("Any quality");
      expect(row(/^HD/).getByText("HEVC")).toBeTruthy();
      expect(row(/^UHD/).getByText("H.264")).toBeTruthy();
      await pick(pane, "No preference");
      fireEvent.click(pane.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(sent).toHaveLength(1));
      const [any, hd, uhd] = configuration().profiles;
      expect(sent[0]).toEqual({ ...configuration(), profiles: [any, { ...hd, preferredVideoCodec: "hevc" }, { ...uhd, preferredVideoCodec: "h264" }] });
    } finally { vi.unstubAllGlobals(); }
  });
});
