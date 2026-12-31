import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type VersionProfile, type QualityConfiguration } from "../src/api";
import { VersionProfilesPage } from "../src/shell/VersionProfilesPage";
import { ManagedTitlesControl } from "../src/shell/OperationsViews";
import { ManagedTitlePage } from "../src/shell/ManagedTitlePage";
import { filesOf, summaryOf } from "./managed-title-answers";
import { VersionBadge } from "../src/components/VersionBadge";
import { ReleaseSearchPage } from "../src/shell/ReleaseSearchPage";
import { MatchingPage } from "../src/shell/MatchingPage";

beforeAll(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const quality: QualityConfiguration["profiles"][number] = { name: "uhd", preferredQualities: ["2160p", "1080p"], cutoff: "2160p", upgradeAllowed: true, preferProperRepack: true };
const builtIn: VersionProfile = { id: "default", name: "Default", qualityProfile: null };
const custom: VersionProfile = { id: "four-k", name: "4K", qualityProfile: quality };
const movie = { id: "movie-fixture", kind: "movie" as const, title: "Fixture movie", monitored: true, qualityProfile: "hd", destinationLibraryId: "movies", wantedVersionProfileIds: ["default"] };
let profiles: VersionProfile[];
const mount = (component: React.ReactNode) => render(<MantineProvider env="test"><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>{component}</QueryClientProvider></MantineProvider>);

beforeEach(() => {
  profiles = [builtIn, custom];
  vi.spyOn(api, "quality").mockResolvedValue({ profiles: [quality], sizes: { movie: {}, series: {} }, recycleBinDays: 7 });
  vi.spyOn(api, "libraries").mockResolvedValue({ libraries: [
    { id: "movies", name: "Movies", kind: "movie", enabled: true, rootPath: "/movies", createdAt: "2026-10-27" },
    { id: "series", name: "Series only", kind: "series", enabled: true, rootPath: "/series", createdAt: "2026-10-27" },
    { id: "disabled", name: "Disabled movies", kind: "movie", enabled: false, rootPath: "/disabled", createdAt: "2026-10-27" },
  ] });
  vi.spyOn(api, "versionProfiles").mockImplementation(async () => ({ profiles }));
  vi.spyOn(api, "versionProfilesPage").mockImplementation(async () => ({ items: profiles, total: profiles.length, facets: { quality: ["uhd", "Inherited"] } }));
  vi.spyOn(api, "createVersionProfile").mockImplementation(async value => { const profile = { ...value, id: "new" }; profiles = [...profiles, profile]; return { profile }; });
  vi.spyOn(api, "updateVersionProfile").mockImplementation(async (id, value) => { const profile = { ...value, id }; profiles = profiles.map(row => row.id === id ? profile : row); return { profile }; });
  vi.spyOn(api, "deleteVersionProfile").mockImplementation(async id => { profiles = profiles.filter(row => row.id !== id); return { deleted: true }; });
  vi.spyOn(api, "managedMediaPage").mockResolvedValue({ items: [movie], total: 1, tags: [], facets: {} });
  vi.spyOn(api, "managedMedia").mockResolvedValue({ items: [movie] });
  vi.spyOn(api, "managedMediaDetail").mockResolvedValue({ item: { ...movie, episodes: [] }, files: [] });
  vi.spyOn(api, "managedMediaSummary").mockImplementation(async (kind, id) => summaryOf(await api.managedMediaDetail(kind, id)));
  vi.spyOn(api, "managedFiles").mockImplementation(async (kind, id, query) => filesOf(await api.managedMediaDetail(kind, id), query));
  vi.spyOn(api, "catalogPage").mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 });
  vi.spyOn(api, "updateManagedMedia").mockResolvedValue({ updated: true });
});

describe("version profile settings", () => {
  it("shows Default as one compact row and says that nothing downloads before a selection", async () => {
    profiles = [builtIn, { ...custom, destinationLibraryId: "movies" }];
    mount(<VersionProfilesPage />);
    const table = await screen.findByRole("table", { name: "Version profiles" });
    const row = within(table).getByRole("rowheader", { name: "Default" }).closest("tr")!;
    expect(within(row).getByText("Movie's own profile")).toBeTruthy();
    expect(within(row).getByText("Built in")).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
    const other = within(table).getByRole("rowheader", { name: "4K" }).closest("tr")!;
    expect(other.textContent).toContain("Upgrades until 2160p");
    expect((await within(other).findAllByText("Movies")).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("version-profiles-grid")).toBeNull();
    expect(screen.getByTestId("version-profiles-intro").textContent).toMatch(/only after you select the profile/);
    expect(screen.getByRole("link", { name: "Managed titles" }).getAttribute("href")).toBe("#/admin/media/managed");
    expect(screen.getAllByRole("button", { name: "Create profile" })).toHaveLength(1);
  });

  it("uses the searchable grid when the profiles can exceed one screen", async () => {
    profiles = [builtIn, ...Array.from({ length: 10 }, (_, index) => ({ ...custom, id: `p${index}`, name: `Profile ${index}` }))];
    mount(<VersionProfilesPage />);
    const grid = await screen.findByTestId("version-profiles-grid");
    expect(within(grid).getAllByText("Upgrades until 2160p")).toHaveLength(10);
    expect(within(grid).getByText("Movie's own profile")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Version profiles" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Profile 9" })).toBeTruthy();
  });

  it("creates a profile with the shared quality controls and a movie library override", async () => {
    mount(<VersionProfilesPage />);
    await waitFor(() => expect((screen.getByRole("button", { name: "Create profile" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create profile" }));
    const dialog = await screen.findByRole("dialog", { name: "Create version profile" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /^Name/ }), { target: { value: "Archive 4K" } });
    fireEvent.change(within(dialog).getByLabelText("Library"), { target: { value: "movies" } });
    expect(within(dialog).queryByRole("option", { name: "Series only" })).toBeNull();
    expect(within(dialog).queryByRole("option", { name: "Disabled movies" })).toBeNull();
    expect(within(dialog).getByText(/new imports only/)).toBeTruthy();
    fireEvent.click(within(dialog).getByLabelText("Allow upgrades"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(api.createVersionProfile).toHaveBeenCalledWith({ name: "Archive 4K", qualityProfile: { ...quality, upgradeAllowed: false }, destinationLibraryId: "movies" }));
    await screen.findByText("Archive 4K", { exact: true });
  });

  it("edits a profile and clears the library override", async () => {
    profiles = [builtIn, { ...custom, destinationLibraryId: "movies" }];
    mount(<VersionProfilesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit 4K" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit version profile" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /^Name/ }), { target: { value: "Cinema" } });
    fireEvent.change(within(dialog).getByLabelText("Library"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save profile" }));
    await waitFor(() => expect(api.updateVersionProfile).toHaveBeenCalledWith("four-k", expect.objectContaining({ name: "Cinema", destinationLibraryId: undefined })));
    await screen.findByRole("button", { name: "Edit Cinema" });
  });

  it("shows save errors beside the action and preserves the draft", async () => {
    vi.mocked(api.createVersionProfile).mockRejectedValueOnce(new Error("A profile needs an allowed cutoff."));
    mount(<VersionProfilesPage />);
    await waitFor(() => expect((screen.getByRole("button", { name: "Create profile" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create profile" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /^Name/ }), { target: { value: "Archive" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save profile" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("allowed cutoff");
    expect((within(dialog).getByRole("textbox", { name: /^Name/ }) as HTMLInputElement).value).toBe("Archive");
  });

  it("keeps in-use deletion blocked with API counts and deletes after references clear", async () => {
    vi.mocked(api.deleteVersionProfile).mockRejectedValueOnce(Object.assign(new Error("In use"), { status: 409, inUseCount: 2, jobCount: 1, fileCount: 3 }));
    mount(<VersionProfilesPage />);
    fireEvent.click(await screen.findByRole("button", { name: "More actions for 4K" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete 4K?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete profile" }));
    const error = await within(dialog).findByRole("alert");
    expect(error.textContent).toContain("2 title(s), 1 pending job(s), 3 installed file(s)");
    expect(screen.getByRole("button", { name: "Edit 4K" })).toBeTruthy();
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Delete profile" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete profile" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Edit 4K" })).toBeNull());
  });
});

describe("movie version assignments", () => {
  it("starts with Default selected and saves multiple wanted profiles", async () => {
    // Edit opens the dedicated page. Its form controls are the same.
    mount(<ManagedTitlePage kind="movie" id={movie.id} />);
    const dialog = (await screen.findByRole("heading", { name: "Fixture movie", level: 1 })).closest(".manage-page") as HTMLElement;
    const input = within(dialog).getByRole("textbox", { name: "Wanted versions" });
    fireEvent.click(input);
    expect(within(screen.getByRole("listbox", { name: "Wanted versions" })).getByRole("option", { name: "Default" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(await within(screen.getByRole("listbox", { name: "Wanted versions" })).findByRole("option", { name: "4K" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updateManagedMedia).toHaveBeenCalledWith("movie", movie.id, expect.objectContaining({ wantedVersionProfileIds: ["default", "four-k"] })));
  });

  it("requires confirmation when a removed version has files and retains its badge", async () => {
    const item = { ...movie, wantedVersionProfileIds: ["default", "four-k"] };
    vi.mocked(api.managedMediaPage).mockResolvedValue({ items: [item], total: 1, tags: [], facets: {} });
    vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...item, episodes: [] }, files: [{ fileId: "custom", libraryId: "movies", itemKey: item.id, versionId: "four-k", versionName: "4K", showVersionBadge: true, path: "/movies/Cinema.mkv", quality: "2160p" }] });
    // Edit opens the dedicated page. Its form controls are the same.
    mount(<ManagedTitlePage kind="movie" id={movie.id} section="files" />);
    const dialog = (await screen.findByRole("heading", { name: "Fixture movie", level: 1 })).closest(".manage-page") as HTMLElement;
    await within(dialog).findByLabelText("Version: 4K");
    fireEvent.click(within(dialog).getByRole("button", { name: "Monitoring and quality" }));
    fireEvent.click(within(dialog).getByRole("textbox", { name: "Wanted versions" }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "Wanted versions" })).getByRole("option", { name: "4K" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    const confirmation = await within(dialog).findByRole("region", { name: "Confirm version removal" });
    expect(confirmation.textContent).toContain("Their files and jobs stay");
    expect(api.updateManagedMedia).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Keep versions" }));
    expect(screen.queryByRole("region", { name: "Confirm version removal" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("textbox", { name: "Wanted versions" }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "Wanted versions" })).getByRole("option", { name: "4K" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Confirm version removal" }));
    await waitFor(() => expect(api.updateManagedMedia).toHaveBeenCalledWith("movie", item.id, expect.objectContaining({ wantedVersionProfileIds: ["default"] })));
  });

  it("assigns a scanned catalog file to a wanted custom version", async () => {
    const item = { ...movie, externalId: "123", provider: "tmdb", wantedVersionProfileIds: ["four-k"] };
    vi.mocked(api.managedMedia).mockResolvedValue({ items: [item] });
    vi.mocked(api.catalogPage).mockResolvedValue({ items: [{ fileId: "scanned", itemKey: "existing:scan", libraryId: "movies", path: "/movies/Fixture movie (2024).mkv", quality: "unknown", method: "existing", importedAt: "2026-10-27" }], total: 1, page: 1, pageSize: 25, totalPages: 1 });
    vi.spyOn(api, "searchMedia").mockResolvedValue({ candidates: [{ ...item, year: 2024, overview: "Local fixture" }] });
    vi.spyOn(api, "matchManagedMedia").mockResolvedValue({ matched: true, itemKey: item.id });
    mount(<MatchingPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Match Fixture movie (2024)" }));
    const select = await screen.findByLabelText("Version for Fixture movie");
    expect((select as HTMLSelectElement).value).toBe("four-k");
    fireEvent.click(screen.getByRole("button", { name: "Use this movie" }));
    await waitFor(() => expect(api.matchManagedMedia).toHaveBeenCalledWith("movie", item.id, "scanned", undefined, "four-k"));
  });
});

it("hides version badges for Default-only movies and shows names for multiple versions", () => {
  const { rerender } = render(<VersionBadge versionId="default" versionName="Default" showVersionBadge={false} />);
  expect(screen.queryByLabelText("Version: Default")).toBeNull();
  rerender(<VersionBadge versionId="default" versionName="Default" />);
  expect(screen.queryByLabelText("Version: Default")).toBeNull();
  rerender(<VersionBadge versionId="default" versionName="Default" showVersionBadge />);
  expect(screen.getByLabelText("Version: Default")).toBeTruthy();
  rerender(<VersionBadge versionId="four-k" versionName="4K" />);
  expect(screen.getByLabelText("Version: 4K")).toBeTruthy();
});

it("searches the wanted custom version when a movie does not select Default", async () => {
  const item = { ...movie, wantedVersionProfileIds: ["four-k"] };
  vi.mocked(api.managedMediaDetail).mockResolvedValue({ item: { ...item, episodes: [] }, files: [] });
  vi.spyOn(api, "indexers").mockResolvedValue({ indexers: [] });
  const search = vi.spyOn(api, "managedReleases").mockResolvedValue({ item: { ...item, itemKey: item.id }, releases: [], failures: [] });
  mount(<ReleaseSearchPage target={{ kind: "movie", id: item.id }} />);
  await waitFor(() => expect(search).toHaveBeenCalledWith("movie", item.id, expect.any(AbortSignal), undefined, "", "four-k"));
  expect((screen.getByLabelText("Release version") as HTMLSelectElement).value).toBe("four-k");
  expect(search.mock.calls.every(call => call[5] === "four-k")).toBe(true);
});
