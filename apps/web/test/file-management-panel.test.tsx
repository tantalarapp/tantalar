import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FileManagementPanel } from "../src/shell/FileManagementPanel";
import { canFixIssue, schemeProblems, titleLibraryIds, titlesForLibrary, validTime } from "../src/shell/file-management-model";
import { api, type FileIssue, type FileMaintenancePreview, type JobRun } from "../src/api";

vi.mock("../src/api", () => ({
  api: {
    libraries: vi.fn(), namingSchemes: vi.fn(), renameSettings: vi.fn(), saveRenameSettings: vi.fn(), fileIssues: vi.fn(),
    filePreview: vi.fn(), applyFilePreview: vi.fn(), reviewFixes: vi.fn(), fixReviewPage: vi.fn(), previewNaming: vi.fn(), saveNamingScheme: vi.fn(), jobRuns: vi.fn(),
    uiPreferences: vi.fn(), saveUiPreferences: vi.fn(),
  },
}));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));
const mock = vi.mocked(api);

const library = (id: string, name: string) => ({ id, name, rootPath: `/srv/${id}`, kind: "mixed" as const, enabled: true, createdAt: "2026-12-01T00:00:00.000Z" });
const issue = (fileId: string, issues: FileIssue["issues"], over: Partial<FileIssue> = {}): FileIssue => ({
  fileId, issues, source: `Movies/${fileId}.mkv`, destination: `Night Harbour (2019)/${fileId}.mkv`, ...over,
});
const preview = (items: FileMaintenancePreview["items"], total = items.length): FileMaintenancePreview => ({ token: "11111111-1111-1111-1111-111111111111", libraryId: "movies", kind: "rename", items, entries: [], total });

function mount(props: Parameters<typeof FileManagementPanel>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><FileManagementPanel {...props} /></QueryClientProvider></MantineProvider>);
  return client;
}

beforeEach(() => {
  cleanup(); vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  mock.libraries.mockResolvedValue({ libraries: [library("movies", "Movies"), library("tv", "TV")] });
  mock.namingSchemes.mockResolvedValue({ schemes: [{ name: "default", episodeTemplate: "{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2}", movieTemplate: "{title} ({year})/{title} ({year})" }], roots: [] });
  mock.renameSettings.mockImplementation(async libraryId => ({ libraryId, enabled: false, scheme: "default", time: "04:00" }));
  mock.previewNaming.mockResolvedValue({ path: "Night Harbour (2019)/Night Harbour (2019).mkv", scheme: "default", kind: "movie" });
  mock.jobRuns.mockResolvedValue({ runs: [], total: 0 });
  mock.uiPreferences.mockResolvedValue({ preferences: {} } as never);
});

describe("file management rules", () => {
  it("uses the actual file locations for versions stored outside the download destination", () => {
    const versions = { id: "m1", kind: "movie" as const, title: "Movie", destinationLibraryId: "movies", localLibraryIds: ["extra", "uhd"], localFileCount: 2 };
    const other = { ...versions, id: "m2", localLibraryIds: ["movies"] };
    expect(titleLibraryIds([versions, other])).toEqual(["extra", "uhd", "movies"]);
    expect(titlesForLibrary([versions, other], "movies").known).toEqual([other]);
    expect(titlesForLibrary([versions, other], "uhd").known).toEqual([versions]);
  });

  it("keeps suspected duplicates and errors out of the fixes", () => {
    expect(canFixIssue(issue("a", ["name"]))).toBe(true);
    expect(canFixIssue(issue("a", ["duplicate", "name"]))).toBe(false);
    expect(canFixIssue(issue("a", ["misplaced"], { error: "Unidentified file" }))).toBe(false);
    expect(canFixIssue(issue("a", ["name"], { destination: "Movies/a.mkv" }))).toBe(false);
  });

  it("limits titles to one library and leaves out titles without files", () => {
    const titles = [
      { id: "m1", kind: "movie" as const, title: "Night Harbour", destinationLibraryId: "movies" },
      { id: "s1", kind: "series" as const, title: "The Long Way", destinationLibraryId: "tv" },
      { id: "m2", kind: "movie" as const, title: "Unknown", },
      { id: "m3", kind: "movie" as const, title: "Wanted", destinationLibraryId: "movies", localFileCount: 0 },
    ];
    const scoped = titlesForLibrary(titles, "movies");
    expect(scoped.known.map(t => t.id)).toEqual(["m1"]);
    expect(scoped.unsure.map(t => t.id)).toEqual(["m2"]);
    expect(scoped.noFiles.map(t => t.id)).toEqual(["m3"]);
    expect(titleLibraryIds(titles)).toBeNull();
    expect(titleLibraryIds(titles.filter(t => t.destinationLibraryId))).toEqual(["movies", "tv"]);
  });

  it("validates times and scheme templates", () => {
    expect(validTime("04:00")).toBe(true);
    expect(validTime("24:00")).toBe(false);
    expect(validTime("4:00")).toBe(false);
    expect(schemeProblems({ name: "plex", episodeTemplate: "{series}/{season}x{episode}", movieTemplate: "{title} ({year}) {edition}" })).toEqual([]);
    expect(schemeProblems({ name: "", episodeTemplate: "{show}/x", movieTemplate: "../{title}" })).toEqual([
      "Enter a scheme name.",
      "The episode template has unknown placeholders: {show}.",
      "The movie template must stay inside the library folder.",
    ]);
  });
});

describe("FileManagementPanel issues", () => {
  beforeEach(() => {
    mock.fileIssues.mockResolvedValue({
      items: [
        issue("dupe", ["duplicate"], { duplicateGroup: "g1" }),
        issue("wrong", ["misplaced", "name"]),
        issue("broken", ["name"], { error: "Multi-episode file" }),
      ],
      total: 3, fixable: 1, counts: { duplicate: 1, misplaced: 1, name: 2 },
    });
  });

  it("shows counts, reviews duplicates through Match and previews only the selected fixes", async () => {
    const onMatch = vi.fn();
    mount({ tab: "issues", onMatch, initialLibraryId: "movies" });
    const filter = await screen.findByRole("group", { name: "Show files with" });
    await waitFor(() => expect(within(filter).getByRole("button", { name: /Suspected duplicate\s*1/ })).toBeTruthy());
    expect(within(filter).getByRole("button", { name: /Name differs\s*2/ })).toBeTruthy();
    expect(mock.fileIssues).toHaveBeenCalledWith(expect.objectContaining({ libraryId: "movies", scheme: "default", page: 1, pageSize: 25 }), expect.anything());

    const review = await screen.findByRole("button", { name: "Review the match of dupe.mkv" });
    fireEvent.click(review);
    expect(onMatch).toHaveBeenCalledWith("dupe");
    // Duplicates and rows with errors cannot be selected for a rename.
    expect((screen.getByRole("checkbox", { name: "Select dupe.mkv" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select broken.mkv" }) as HTMLInputElement).disabled).toBe(true);

    mock.filePreview.mockResolvedValue(preview([{ fileId: "wrong", source: "Movies/wrong.mkv", destination: "Night Harbour (2019)/wrong.mkv" }]));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select wrong.mkv" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview 1 fix" }));
    await waitFor(() => expect(mock.filePreview).toHaveBeenCalledWith({ libraryId: "movies", kind: "rename", scheme: "default", page: 1, fileIds: ["wrong"] }));
    expect(await screen.findByTestId("rename-preview-summary")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Fix 1 file" }));
  });

  it("shows the copies of a duplicate by its group id", async () => {
    mount({ tab: "issues", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Show copies of dupe.mkv" }));
    await waitFor(() => expect(mock.fileIssues).toHaveBeenLastCalledWith(expect.objectContaining({ issue: "duplicate", duplicateGroup: "g1", page: 1 }), expect.anything()));
    expect(screen.getByTestId("file-issues-group").textContent).toContain("dupe.mkv");
  });

  it("states the scope when no issues are found", async () => {
    mock.fileIssues.mockResolvedValue({ items: [], total: 0, fixable: 0, counts: { duplicate: 0, misplaced: 0, name: 0 } });
    mount({ tab: "issues", initialLibraryId: "movies" });
    expect((await screen.findByTestId("file-issues-clear")).textContent).toContain("No issues found in the files Tantalar could check in Movies");
  });
});

describe("FileManagementPanel review of all fixes", () => {
  const summary = { token: "22222222-2222-2222-2222-222222222222", libraryId: "movies", scheme: "default", total: 285, ready: 245, names: 240, folders: 60, both: 55, skipped: 40,
    reasons: [{ reason: "Suspected duplicate. Compare the copies first.", count: 39 }, { reason: "Destination already exists.", count: 1 }] };
  const run = (over: Partial<JobRun>): JobRun => ({ id: "run-9", jobKey: "core.library.movies::rename", name: "Rename files", scope: "Movies", state: "running", trigger: "manual",
    startedAt: "2026-12-01T00:00:00.000Z", finishedAt: null, durationMs: null, outcome: null, error: null, details: null, retryOf: null, ...over });
  beforeEach(() => {
    mock.fileIssues.mockResolvedValue({ items: [issue("wrong", ["misplaced", "name"]), issue("other", ["name"])], total: 249, fixable: 246, counts: { duplicate: 3, misplaced: 60, name: 246 } });
    mock.reviewFixes.mockResolvedValue(summary);
    mock.fixReviewPage.mockImplementation(async (_token, { view }) => view === "ready"
      ? { items: [{ fileId: "wrong", source: "Movies/wrong.mkv", destination: "Night Harbour (2019)/wrong.mkv" }], total: 245 }
      : { items: [{ fileId: "copy", source: "Movies/copy.mkv", reason: "Suspected duplicate. Compare the copies first." }], total: 40 });
    mock.applyFilePreview.mockResolvedValue({ runId: "run-9" });
  });

  it("reviews every page of the filtered list without a selection, and keeps the selected files of the page", async () => {
    mount({ tab: "issues", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: /Wrong folder/ }));
    await waitFor(() => expect(mock.fileIssues).toHaveBeenLastCalledWith(expect.objectContaining({ issue: "misplaced" }), expect.anything()));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select other.mkv" }));
    fireEvent.click(screen.getByRole("button", { name: "Review all 246 fixes" }));
    const dialog = await screen.findByRole("dialog", { name: "Review all fixes" });
    expect(mock.reviewFixes).toHaveBeenCalledTimes(1);
    expect(mock.reviewFixes).toHaveBeenCalledWith({ libraryId: "movies", scheme: "default", issue: "misplaced" });
    const text = (await within(dialog).findByTestId("fix-review-summary")).textContent;
    expect(text).toContain("245 files will be renamed");
    expect(text).toContain("240 files get a new name. 60 files move to another folder. 55 of them do both.");
    expect(dialog.textContent).toContain("Movies, default scheme. Wrong folder.");
    await waitFor(() => expect(mock.fixReviewPage).toHaveBeenCalledWith(summary.token, expect.objectContaining({ view: "ready", page: 1, pageSize: 25 }), expect.anything()));

    fireEvent.click(within(dialog).getByRole("button", { name: /Left out\s*40/ }));
    expect(within(within(dialog).getByRole("list", { name: "Reasons" })).getByText("Destination already exists.")).toBeTruthy();
    expect(await within(dialog).findByText("copy.mkv")).toBeTruthy();
    expect(mock.applyFilePreview).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("checkbox", { name: "Select other.mkv" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: "Preview 1 fix" })).toBeTruthy();
  });

  it("starts one job, then shows its progress and the files that stayed in place", async () => {
    mock.jobRuns.mockImplementation(async query => mock.applyFilePreview.mock.calls.length && !String(query).includes("filter_state")
      ? { runs: [run({ progress: { done: 100, total: 245 } })], total: 1 } : { runs: [], total: 0 });
    const client = mount({ tab: "issues", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Review all 246 fixes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Rename 245 files" }));
    await waitFor(() => expect(mock.applyFilePreview).toHaveBeenCalledWith(summary.token));
    expect(mock.applyFilePreview).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Renaming files: 100 of 245 done")).toBeTruthy();
    mock.jobRuns.mockResolvedValue({ runs: [run({ state: "partial", outcome: "244 renamed, 1 failed.", details: JSON.stringify({ reasons: ["Movies/wrong.mkv: Rename destination already exists."] }) })], total: 1 });
    await client.invalidateQueries({ queryKey: ["jobs"] });
    expect(await screen.findByText("244 renamed, 1 failed.")).toBeTruthy();
    expect(screen.getByText("Movies/wrong.mkv: Rename destination already exists.")).toBeTruthy();
  });

  it("shows a job that already runs, and offers no review without fixes", async () => {
    mock.fileIssues.mockResolvedValue({ items: [issue("dupe", ["duplicate"])], total: 1, fixable: 0, counts: { duplicate: 1, misplaced: 0, name: 0 } });
    mock.jobRuns.mockResolvedValue({ runs: [run({ progress: { done: 7, total: 9 } })], total: 1 });
    mount({ tab: "issues", initialLibraryId: "movies" });
    expect(await screen.findByText("Renaming files: 7 of 9 done")).toBeTruthy();
    expect(await screen.findByText("This list has no files that a rename can fix.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Review all fixes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows one status for a rename of selected files", async () => {
    mock.filePreview.mockResolvedValue(preview([{ fileId: "wrong", source: "Movies/wrong.mkv", destination: "Night Harbour (2019)/wrong.mkv" }]));
    mock.jobRuns.mockImplementation(async () => mock.applyFilePreview.mock.calls.length ? { runs: [run({})], total: 1 } : { runs: [], total: 0 });
    mount({ tab: "issues", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select wrong.mkv" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview 1 fix" }));
    const grid = await screen.findByRole("region", { name: "Fix 1 file" });
    fireEvent.click(await within(grid).findByRole("checkbox", { name: "Select wrong.mkv" }));
    fireEvent.click(within(grid).getByRole("button", { name: "Rename 1 file" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Rename 1 file?" })).getByRole("button", { name: "Rename 1 file" }));
    expect(await screen.findByText("Renaming files…")).toBeTruthy();
    await waitFor(() => expect(mock.jobRuns.mock.calls.length).toBeGreaterThan(1));
    expect(screen.getAllByTestId("rename-run")).toHaveLength(1);
  });

  it("keeps the review open after an error and offers a retry", async () => {
    mock.reviewFixes.mockRejectedValueOnce(new Error("Library is disabled."));
    mock.applyFilePreview.mockRejectedValueOnce(new Error("Job is already running."));
    mount({ tab: "issues", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Review all 246 fixes" }));
    const dialog = await screen.findByRole("dialog", { name: "Review all fixes" });
    expect(await within(dialog).findByText("Library is disabled.")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Rename files" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Rename 245 files" }));
    expect(await within(dialog).findByText("Job is already running.")).toBeTruthy();
  });
});

describe("FileManagementPanel rename", () => {
  it("renames only the selected safe changes of a library preview", async () => {
    mock.filePreview.mockResolvedValue(preview([
      { fileId: "a", source: "Movies/a.mkv", destination: "A (2001)/A (2001).mkv" },
      { fileId: "b", source: "Movies/b.mkv", destination: "B (2002)/B (2002).mkv" },
      { fileId: "c", source: "C (2003)/C (2003).mkv", destination: "C (2003)/C (2003).mkv" },
      { fileId: "d", source: "Movies/d.mkv", destination: "D/d.mkv", error: "Destination is held by another file" },
    ], 250));
    mock.applyFilePreview.mockResolvedValue({ runId: "run-1" });
    mount({ tab: "rename", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
    await waitFor(() => expect(mock.filePreview).toHaveBeenCalledWith({ libraryId: "movies", kind: "rename", scheme: "default", page: 1 }));
    expect((await screen.findByTestId("rename-preview-summary")).textContent).toContain("250 files in scope");
    expect(screen.getByText("Batch 1 of 3")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Select C (2003).mkv" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Select d.mkv" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select b.mkv" }));
    fireEvent.click(screen.getByRole("button", { name: "Rename 1 file" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Rename 1 file" }));
    await waitFor(() => expect(mock.applyFilePreview).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", ["b"]));
    expect((await screen.findByTestId("rename-run")).textContent).toContain("Rename queued");
    expect(screen.getByRole("link", { name: "Open Runs" }).getAttribute("href")).toBe("#/admin/jobs?tab=runs");
  });

  it("does not call a file with an error already correct", async () => {
    mock.filePreview.mockResolvedValue(preview([
      { fileId: "new", source: "Unknown.mkv", destination: "Unknown.mkv", error: "Identify this file before renaming it." },
      { fileId: "ok", source: "Good.mkv", destination: "Good.mkv" },
    ]));
    mount({ tab: "rename", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: /preview/i }));
    expect((await screen.findByTestId("rename-item-new")).textContent).toContain("Identify this file before renaming it.");
    expect(screen.getByTestId("rename-item-new").textContent).not.toContain("Already correct");
    expect(screen.getByTestId("rename-item-ok").textContent).toContain("Already correct");
  });

  it("moves between preview batches", async () => {
    mock.filePreview.mockResolvedValue(preview([{ fileId: "a", source: "x/a.mkv", destination: "y/a.mkv" }], 150));
    mount({ tab: "rename", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await waitFor(() => expect(mock.filePreview).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 })));
    expect(await screen.findByText("Batch 2 of 2")).toBeTruthy();
  });

  it("keeps a title scope exact, offers only the titles' libraries and leaves out titles without files", async () => {
    mock.filePreview.mockResolvedValue(preview([]));
    mount({ tab: "rename", titles: [
      { id: "m1", kind: "movie", title: "Night Harbour", destinationLibraryId: "movies" },
      { id: "m2", kind: "movie", title: "Wanted", destinationLibraryId: "movies", localFileCount: 0 },
    ] });
    await waitFor(() => expect(mock.filePreview).toHaveBeenCalledWith({ libraryId: "movies", kind: "rename", scheme: "default", page: 1, titles: [{ kind: "movie", id: "m1" }] }));
    expect(screen.getByTestId("rename-title-skipped").textContent).toContain("Wanted");
    // Daily settings and scheme editing belong to the library view, not to a title selection.
    expect(screen.queryByText("Daily rename")).toBeNull();
  });

  it("retries once without titles of unknown library when the full title preview fails", async () => {
    mock.filePreview.mockRejectedValueOnce(new Error("Title m2 has no files in this library")).mockResolvedValue(preview([]));
    mount({ tab: "rename", initialLibraryId: "movies", titles: [
      { id: "m1", kind: "movie", title: "Night Harbour", destinationLibraryId: "movies" },
      { id: "m2", kind: "movie", title: "Lost" },
    ] });
    await waitFor(() => expect(mock.filePreview).toHaveBeenCalledTimes(2));
    expect(mock.filePreview.mock.calls[0]![0]).toMatchObject({ titles: [{ kind: "movie", id: "m1" }, { kind: "movie", id: "m2" }] });
    expect(mock.filePreview.mock.calls[1]![0]).toMatchObject({ titles: [{ kind: "movie", id: "m1" }] });
    expect((await screen.findByTestId("rename-narrowed")).textContent).toContain("Title m2 has no files");
  });

  it("asks before turning on the daily rename and saves the policy", async () => {
    mock.saveRenameSettings.mockImplementation(async value => value);
    const client = mount({ tab: "rename", initialLibraryId: "movies" });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const toggle = await screen.findByRole("switch", { name: "Rename every day" });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Time (UTC)"), { target: { value: "03:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Review and save" }));
    const dialog = await screen.findByRole("dialog", { name: "Turn on daily rename for Movies?" });
    expect(mock.saveRenameSettings).not.toHaveBeenCalled();
    // A background refresh must not replace the format being approved.
    client.setQueryData(["naming", "schemes"], { schemes: [{ name: "default", episodeTemplate: "{title}", movieTemplate: "{title}" }] });
    expect(within(dialog).getByText("{title} ({year})/{title} ({year})")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn on daily rename" }));
    await waitFor(() => expect(mock.saveRenameSettings).toHaveBeenCalledWith({ libraryId: "movies", enabled: true, scheme: "default", time: "03:30", templates: { episodeTemplate: "{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2}", movieTemplate: "{title} ({year})/{title} ({year})" } }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["jobs"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["naming"] });
  });

  it("lets an enabled policy be approved again without a change", async () => {
    mock.renameSettings.mockResolvedValue({ libraryId: "movies", enabled: true, scheme: "default", time: "04:00" });
    mock.saveRenameSettings.mockImplementation(async value => value);
    mount({ tab: "rename", initialLibraryId: "movies" });
    const button = await screen.findByRole("button", { name: "Review and save" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Save daily rename for Movies?" });
    expect(within(dialog).getByText("{title} ({year})/{title} ({year})")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and save" }));
    await waitFor(() => expect(mock.saveRenameSettings).toHaveBeenCalledWith({ libraryId: "movies", enabled: true, scheme: "default", time: "04:00", templates: { episodeTemplate: "{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2}", movieTemplate: "{title} ({year})/{title} ({year})" } }));
  });

  it("shows the example paths inside the library folder, without the folder of another library", async () => {
    mock.previewNaming.mockImplementation(async input => {
      const relativePath = input.kind === "series" ? "The Long Way/Season 01/The Long Way S01E02.mkv" : "Night Harbour (2019)/Night Harbour (2019).mkv";
      return { path: `/media/movies/${relativePath}`, relativePath, scheme: "default", kind: String(input.kind) };
    });
    mount({ tab: "rename", initialLibraryId: "tv" });
    fireEvent.click(await screen.findByRole("button", { name: "Show naming schemes" }));
    const list = await screen.findByRole("list", { name: "Saved schemes" });
    await waitFor(() => expect(list.textContent).toContain("The Long Way/Season 01/The Long Way S01E02.mkv"));
    expect(list.textContent).not.toContain("/media/movies");
  });

  it("saves a valid scheme even when the example request failed", async () => {
    mock.previewNaming.mockRejectedValue(new Error("Service offline"));
    mock.saveNamingScheme.mockResolvedValue({ set: "custom" });
    mount({ tab: "rename", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Show naming schemes" }));
    fireEvent.change(screen.getByLabelText("Scheme name"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Episode template"), { target: { value: "{series} S{season}E{episode}" } });
    fireEvent.change(screen.getByLabelText("Movie template"), { target: { value: "{title}" } });
    await screen.findByText("Service offline");
    fireEvent.click(screen.getByRole("button", { name: "Save scheme" }));
    expect(mock.saveNamingScheme).toHaveBeenCalledWith("custom", "{series} S{season}E{episode}", "{title}");
  });

  it("blocks an invalid scheme and saves a valid one", async () => {
    mock.saveNamingScheme.mockResolvedValue({ set: "plex" });
    mount({ tab: "rename", initialLibraryId: "movies" });
    fireEvent.click(await screen.findByRole("button", { name: "Show naming schemes" }));
    fireEvent.change(screen.getByLabelText("Scheme name"), { target: { value: "plex" } });
    fireEvent.change(screen.getByLabelText("Episode template"), { target: { value: "{show}/x" } });
    fireEvent.change(screen.getByLabelText("Movie template"), { target: { value: "{title} ({year})" } });
    fireEvent.change(screen.getByLabelText("Movie template"), { target: { value: "{title} ({year}) {codec}" } });
    expect(screen.getByTestId("scheme-import-only").textContent).toContain("{codec} stays empty");
    fireEvent.change(screen.getByLabelText("Movie template"), { target: { value: "{title} ({year})" } });
    fireEvent.click(screen.getByRole("button", { name: "Save scheme" }));
    expect((await screen.findByRole("alert")).textContent).toContain("unknown placeholders: {show}");
    expect(mock.saveNamingScheme).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Episode template"), { target: { value: "{series}/{series} S{seasonPad2}E{episodePad2}" } });
    await waitFor(() => expect(screen.getByTestId("scheme-draft-examples")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save scheme" }));
    await waitFor(() => expect(mock.saveNamingScheme).toHaveBeenCalledWith("plex", "{series}/{series} S{seasonPad2}E{episodePad2}", "{title} ({year})"));
  });
});
