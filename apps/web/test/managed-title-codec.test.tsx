import { summaryOf } from "./managed-title-answers";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type ManagedMediaItem, type QualityConfiguration } from "../src/api";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";

type Codec = ManagedMediaItem["videoCodecOverride"];
const profile = (name: string, preferredVideoCodec?: "hevc" | "h264") => ({
  name, preferredQualities: ["1080p"], upgradeAllowed: true, cutoff: "1080p", preferProperRepack: true, ...(preferredVideoCodec ? { preferredVideoCodec } : {}),
});
const quality: QualityConfiguration = { profiles: [profile("any"), profile("hd", "hevc"), profile("uhd", "h264")], sizes: { movie: {}, series: {} }, recycleBinDays: 7 };

/** Opens a title on a server that stores the codec choice as the real one does. */
function openTitle(kind: "movie" | "series", videoCodecOverride?: Codec) {
  let item = { id: "title-1", kind, title: "Fixture title", monitored: true, qualityProfile: "hd", episodes: [], ...(videoCodecOverride ? { videoCodecOverride } : {}) };
  vi.spyOn(api, "managedMediaSummary").mockImplementation(async () => summaryOf({ item, files: [] }));
  const update = vi.spyOn(api, "updateManagedMedia").mockImplementation(async (_kind, _id, body) => {
    const { videoCodecOverride: stored, ...rest } = item;
    const next = body.videoCodecOverride === undefined ? stored : body.videoCodecOverride;
    item = { ...rest, ...(next ? { videoCodecOverride: next } : {}) };
    return { updated: true };
  });
  render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
    <ManagedTitlePage kind={kind} id="title-1" />
  </QueryClientProvider></MantineProvider>);
  return update;
}
const codecField = () => screen.findByRole("combobox", { name: "Preferred video codec" }) as Promise<HTMLSelectElement>;
const shown = (field: HTMLSelectElement) => field.selectedOptions[0]?.textContent;
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(api, "quality").mockResolvedValue(quality);
  vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [] });
  vi.spyOn(api, "importDestinations").mockResolvedValue({ libraries: [] });
  vi.spyOn(api, "versionProfiles").mockResolvedValue({ profiles: [{ id: "default", name: "Default", qualityProfile: null }] });
  vi.spyOn(api, "managedEpisodeFiles").mockResolvedValue({ items: [], total: 0, facets: {} });
  vi.spyOn(api, "managedMedia").mockResolvedValue({ items: [] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("preferred video codec of one title", () => {
  it.each(["movie", "series"] as const)("saves a choice for a %s and removes it again", async kind => {
    const update = openTitle(kind);
    const field = await codecField();
    await waitFor(() => expect(shown(field)).toBe("Use profile default: HEVC (H.265)"));
    expect(within(field).getAllByRole("option").map(option => option.textContent))
      .toEqual(["Use profile default: HEVC (H.265)", "No preference", "HEVC (H.265)", "H.264 (AVC)"]);
    fireEvent.change(field, { target: { value: "h264" } });
    save();
    await waitFor(() => expect(update).toHaveBeenCalledWith(kind, "title-1", expect.objectContaining({ videoCodecOverride: "h264" })));
    await screen.findByText("All changes saved.");
    expect(shown(await codecField())).toBe("H.264 (AVC)");

    fireEvent.change(await codecField(), { target: { value: "inherit" } });
    save();
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1]![2].videoCodecOverride).toBeNull();
    await screen.findByText("All changes saved.");
    expect(shown(await codecField())).toBe("Use profile default: HEVC (H.265)");
  });

  it("keeps an explicit No preference apart from the profile default", async () => {
    const update = openTitle("movie");
    fireEvent.change(await codecField(), { target: { value: "none" } });
    save();
    await waitFor(() => expect(update).toHaveBeenCalledWith("movie", "title-1", expect.objectContaining({ videoCodecOverride: "none" })));
    await screen.findByText("All changes saved.");
    expect((await codecField()).value).toBe("none");
  });

  it("restores the saved choice on Discard and leaves it out of other saves", async () => {
    const update = openTitle("series", "h264");
    const field = await codecField();
    expect(field.value).toBe("h264");
    fireEvent.change(field, { target: { value: "hevc" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(field.value).toBe("h264");
    expect(screen.getByText("All changes saved.")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Languages" }), { target: { value: "en" } });
    save();
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![2]).not.toHaveProperty("videoCodecOverride");
  });

  it("shows the default of the profile that is selected in the form", async () => {
    openTitle("movie");
    const field = await codecField();
    await waitFor(() => expect(shown(field)).toBe("Use profile default: HEVC (H.265)"));
    const profiles = screen.getByRole("combobox", { name: "Quality profile" });
    fireEvent.change(profiles, { target: { value: "uhd" } });
    expect(shown(field)).toBe("Use profile default: H.264 (AVC)");
    fireEvent.change(profiles, { target: { value: "any" } });
    expect(shown(field)).toBe("Use profile default: no preference");
  });

  it("keeps an unsaved return to the profile default when a refresh changes the title", async () => {
    const update = openTitle("movie", "h264");
    vi.spyOn(api, "refreshManagedMedia").mockImplementation(async () => {
      const detail = await api.managedMediaSummary("movie", "title-1");
      vi.mocked(api.managedMediaSummary).mockResolvedValue({ ...detail, item: { ...detail.item, title: "Refreshed title" } });
      return { refreshed: true };
    });
    fireEvent.change(await codecField(), { target: { value: "inherit" } });
    fireEvent.click(screen.getByRole("button", { name: "Refresh metadata" }));
    await screen.findByRole("heading", { level: 1, name: "Refreshed title" });
    expect((await codecField()).value).toBe("inherit");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" }).matches(":disabled")).toBe(false));
    save();
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![2].videoCodecOverride).toBeNull();
  });

  it("names no value when the quality settings do not load", async () => {
    vi.mocked(api.quality).mockRejectedValue(new Error("Unavailable"));
    openTitle("movie");
    const field = await codecField();
    await waitFor(() => expect(api.quality).toHaveBeenCalled());
    expect(shown(field)).toBe("Use profile default");
  });

  it("puts help below the inputs and connects it to them", async () => {
    openTitle("series");
    for (const field of [await codecField(), screen.getByRole("textbox", { name: "Languages" })]) {
      const help = document.getElementById(field.getAttribute("aria-describedby")!.split(" ")[0]!)!;
      expect(field.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });
});
