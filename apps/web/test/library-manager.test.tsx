import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NotificationProvider } from "../src/notifications";
import { LIBRARY_DEFAULTS_KEY } from "../src/components/LibraryDefaultsSetting";
import { LibraryManager } from "../src/components/LibraryManager";
import { api } from "../src/api";

vi.mock("../src/api", () => ({
  api: {
    libraries: vi.fn(),
    createLibrary: vi.fn(),
    updateLibrary: vi.fn(),
    setLibraryEnabled: vi.fn(),
    validateLibrary: vi.fn(),
    rescanLibrary: vi.fn(),
    libraryScans: vi.fn(),
    startLibraryScan: vi.fn(),
    removeLibrary: vi.fn(),
    libraryFolders: vi.fn(),
  },
}));

const mockApi = vi.mocked(api, true);
const library = {
  id: "lib-1",
  name: "Movies",
  rootPath: "/media/movies",
  kind: "movie" as const,
  enabled: true,
  createdAt: "2026-08-24T00:00:00.000Z",
};

type Scan = Awaited<ReturnType<typeof api.libraryScans>>["scans"][number];
function scan(state: Scan["state"], extra: Partial<Scan> = {}): Scan {
  return {
    libraryId: "lib-1", state, runId: state === "idle" ? null : "run-1", trigger: state === "idle" ? null : "manual",
    startedAt: state === "idle" ? null : "2026-12-13T10:00:00.000Z", finishedAt: null, outcome: null, error: null,
    counts: null, progress: null, ...extra,
  };
}

const ROOTS = [{ path: "/media", available: true }];
function listing(path: string | null, names: string[], extra: Partial<{ parent: string | null; truncated: boolean }> = {}) {
  return {
    roots: ROOTS,
    path,
    parent: extra.parent ?? null,
    folders: names.map((name) => ({ name, path: `${path}/${name}` })),
    truncated: extra.truncated ?? false,
  };
}

function renderManager(
  onConfigured?: Parameters<typeof LibraryManager>[0]["onConfigured"],
  defaultFormOpen = false,
  duringSetup = false,
  checkOnOpen = false,
  compact = false,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}><MantineProvider env="test"><NotificationProvider userId={null} isAdmin={false} navigate={() => {}}>
      <LibraryManager defaultFormOpen={defaultFormOpen} duringSetup={duringSetup} checkOnOpen={checkOnOpen} compact={compact} onConfigured={onConfigured} />
    </NotificationProvider></MantineProvider></QueryClientProvider>,
  );
  return { ...view, client };
}

/** Control rows keep Scan library visible. The other actions are in the More menu of the row. */
async function rowAction(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "More actions for Movies" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: label }));
}

describe("LibraryManager", () => {
  beforeAll(() => {
    window.matchMedia =
      window.matchMedia ??
      ((query: string) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList);
  });

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    mockApi.libraries.mockResolvedValue({ libraries: [] });
    mockApi.libraryFolders.mockResolvedValue(listing("/media", ["library", "downloads"]));
    mockApi.libraryScans.mockResolvedValue({ scans: [] });
  });

  it("creates a library, starts its scan on the server and reports server validation", async () => {
    mockApi.createLibrary.mockResolvedValue({ library, scan: scan("running") });
    mockApi.validateLibrary.mockResolvedValue({
      results: [{ library, ok: true, issues: [] }],
    });
    renderManager(undefined, false, true);
    await screen.findByText(/no libraries yet/i);

    fireEvent.click(screen.getByRole("button", { name: /add library/i }));
    fireEvent.change(screen.getByLabelText(/library name/i), { target: { value: "Movies" } });
    fireEvent.change(screen.getByLabelText(/^folder/i), { target: { value: "/media/movies" } });
    fireEvent.click(screen.getByRole("button", { name: /save library/i }));

    await waitFor(() => {
      expect(mockApi.createLibrary).toHaveBeenCalledWith({ name: "Movies", rootPath: "/media/movies", kind: "movie", scan: true });
    });
    await screen.findByText(/path is ready/i);
    expect(screen.getByText(/scanning it now\. you can leave this page/i)).toBeTruthy();
    expect(screen.getByTestId("library-scan-status").textContent).toBe("Scanning");
    expect(screen.getByText("You can finish setup while Tantalar scans your files.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Scanning" })).toHaveProperty("disabled", true);
    // The form can open again for the next library while the scan runs.
    expect(screen.getByRole("button", { name: /add library/i })).toHaveProperty("disabled", false);
  });

  it("distinguishes an unavailable scan status from a library with no scans", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.libraryScans.mockRejectedValue(new Error("offline"));
    renderManager();
    await screen.findByText("Scan status unavailable");
    expect(screen.queryByText("Not scanned yet")).toBeNull();
  });

  it("starts a background scan, follows its progress and reports the result", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({
      results: [{ library, ok: false, issues: [{ code: "not_writable", detail: "The directory is not writable." }] }],
    });
    mockApi.libraryScans
      .mockResolvedValueOnce({ scans: [scan("idle")] })
      .mockResolvedValueOnce({ scans: [scan("running", { progress: { phase: "cataloguing", found: 3, checked: 2, total: 3 } })] })
      .mockResolvedValue({ scans: [scan("succeeded", {
        finishedAt: "2026-12-13T10:01:00.000Z",
        counts: { checked: 3, discovered: 1, existing: 2, missingRemoved: 1, skipped: 0 },
      })] });
    mockApi.startLibraryScan.mockResolvedValue({ scan: scan("running", { progress: { phase: "discovering", found: 1, checked: 0, total: null } }), started: true });
    const { client } = renderManager();
    await screen.findByText("/media/movies", { exact: false });
    await screen.findByText("Not scanned yet");

    await rowAction("Check access");
    await screen.findByText(/directory is not writable/i);
    fireEvent.click(screen.getByRole("button", { name: /scan library/i }));
    await screen.findByText(/scan started\. you can leave this page/i);
    expect(screen.getByText("Scanning · 1 file found")).toBeTruthy();
    // The page stays usable while the scan runs.
    fireEvent.click(screen.getByRole("button", { name: "More actions for Movies" }));
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("menuitem", { name: "Check access" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("menuitem", { name: "Remove" })).toHaveProperty("disabled", true);

    await screen.findByText("Scanning · 2 of 3 files", {}, { timeout: 4000 });
    await client.invalidateQueries({ queryKey: ["library-scans"] });
    await screen.findByText(/scan complete\. 1 new file found, 2 already catalogued, 1 missing entry removed/i, {}, { timeout: 4000 });
    expect(screen.getByTestId("library-scan-status").textContent).toMatch(/^3 files · 1 new · /);
    expect(mockApi.rescanLibrary).not.toHaveBeenCalled();
  });

  it("scans a new library also outside onboarding", async () => {
    mockApi.createLibrary.mockResolvedValue({ library, scan: scan("running") });
    mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: true, issues: [] }] });
    renderManager();
    await screen.findByText(/no libraries yet/i);
    fireEvent.click(screen.getByRole("button", { name: /add library/i }));
    fireEvent.change(screen.getByLabelText(/library name/i), { target: { value: "Movies" } });
    fireEvent.change(screen.getByLabelText(/^folder/i), { target: { value: "/media/movies" } });
    fireEvent.click(screen.getByRole("button", { name: /save library/i }));
    await waitFor(() => expect(mockApi.createLibrary).toHaveBeenCalledWith({ name: "Movies", rootPath: "/media/movies", kind: "movie", scan: true }));
    await screen.findByText(/Tantalar is scanning it now/i);
  });

  it("shows the running scan after the page loads again and does not start a second one", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.libraryScans.mockResolvedValue({ scans: [scan("running", { trigger: "scheduled" })] });
    renderManager();
    await waitFor(() => expect(screen.getByTestId("library-scan-status").textContent).toBe("Scanning"));
    expect(screen.getByRole("button", { name: "Scanning" })).toHaveProperty("disabled", true);
    expect(mockApi.startLibraryScan).not.toHaveBeenCalled();
  });

  it("locks the folder and type of a scanning library but keeps its name editable", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.libraryScans.mockResolvedValue({ scans: [scan("running")] });
    renderManager();
    await screen.findByRole("button", { name: "Scanning" });
    await rowAction("Edit");
    expect(await screen.findByTestId("library-edit-scan-lock")).toBeTruthy();
    expect(screen.getByLabelText(/^folder/i)).toHaveProperty("disabled", true);
    expect(screen.getByLabelText(/media type/i)).toHaveProperty("disabled", true);
    expect(screen.getByLabelText(/library name/i)).toHaveProperty("disabled", false);
  });

  it.each([
    [scan("failed", { error: "library root does not exist: /media/movies" }), "Scan failed: the folder does not exist. Check the folder, then scan again"],
    [scan("failed", { error: "EACCES: permission denied, scandir '/media/movies'" }), "Scan failed: EACCES: permission denied, scandir 'the folder'"],
    [scan("interrupted"), "Scan stopped when the server restarted. Scan again"],
    [scan("blocked"), "Not scanned: other file work was running. Scan again"],
    [scan("skipped"), "Not scanned: the library is disabled"],
    [scan("partial", { outcome: "9 titles lost files in this library, so a disk can be absent. Tantalar kept the records of the files." }), "Files are missing, their records were kept · "],
  ])("explains a %s scan", async (status, text) => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.libraryScans.mockResolvedValue({ scans: [status] });
    renderManager();
    await screen.findByTestId("library-scan-status");
    await waitFor(() => expect(screen.getByTestId("library-scan-status").textContent).toBe(text));
  });

  describe("missing titles", () => {
    const missing = { titles: 7, names: ["Alpha (2001)", "Bravo (2002)", "Charlie (2003)", "Delta (2004)", "Echo (2005)"], list: "list-1" };
    const open = async (compact = false) => {
      mockApi.libraries.mockResolvedValue({ libraries: [library] });
      mockApi.libraryScans.mockResolvedValue({ scans: [scan("partial", { outcome: "7 titles lost files in this library, so a disk can be absent.", missing } as Partial<Scan>)] });
      renderManager(undefined, false, false, false, compact);
      fireEvent.click(await screen.findByRole("button", { name: "Remove missing titles of Movies" }));
      return within(await screen.findByRole("dialog"));
    };

    it.each([["Control", false], ["Setup", true]])("removes them after a confirmation in %s", async (_, compact) => {
      mockApi.startLibraryScan.mockResolvedValue({ scan: scan("running"), started: true });
      const dialog = await open(compact);
      expect(screen.getByTestId("library-scan-status").textContent).toMatch(/^7 titles lost files, the records were kept · /);
      expect(dialog.getByText("Remove the missing files of 7 titles?")).toBeTruthy();
      expect(dialog.getAllByRole("listitem").map((item) => item.textContent)).toEqual([...missing.names, "and 2 more"]);
      for (const text of [/cannot tell a deleted file from an absent disk/i, /only the records and matches of the missing files\. nothing is deleted from a disk/i, /does not search for these files again/i]) expect(dialog.getByText(text)).toBeTruthy();
      expect(screen.getByRole("dialog").textContent).toContain("Connect every disk of Movies first.");
      expect(mockApi.startLibraryScan).not.toHaveBeenCalled();
      fireEvent.click(dialog.getByRole("button", { name: "Remove missing titles" }));
      await waitFor(() => expect(mockApi.startLibraryScan).toHaveBeenCalledWith("lib-1", "list-1"));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.queryByRole("button", { name: "Remove missing titles of Movies" })).toBeNull();
    });

    it("removes nothing after Cancel, and says why a scan did not start", async () => {
      mockApi.startLibraryScan.mockRejectedValue(new Error("Job not found."));
      const dialog = await open();
      fireEvent.click(dialog.getByRole("button", { name: "Remove missing titles" }));
      expect(await dialog.findByText(/could not remove the missing titles of movies: job not found/i)).toBeTruthy();
      mockApi.startLibraryScan.mockClear();
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(mockApi.startLibraryScan).not.toHaveBeenCalled();
    });

    it("shows the new list when other titles are missing now", async () => {
      const dialog = await open();
      mockApi.startLibraryScan.mockRejectedValueOnce(new Error("The list of missing titles changed. Look at the new list."));
      mockApi.libraryScans.mockResolvedValue({ scans: [scan("partial", { missing: { titles: 6, names: ["Foxtrot (2006)"], list: "list-2" } } as Partial<Scan>)] });
      fireEvent.click(dialog.getByRole("button", { name: "Remove missing titles" }));
      expect(await dialog.findByText("Remove the missing files of 6 titles?")).toBeTruthy();
      expect(dialog.getByText(/the list of missing titles changed\. look at the new list/i)).toBeTruthy();
      expect(dialog.getByText("Foxtrot (2006)")).toBeTruthy();
      mockApi.startLibraryScan.mockResolvedValue({ scan: scan("running"), started: true });
      fireEvent.click(dialog.getByRole("button", { name: "Remove missing titles" }));
      await waitFor(() => expect(mockApi.startLibraryScan).toHaveBeenLastCalledWith("lib-1", "list-2"));
    });

    it("sends no confirmation with a normal scan", async () => {
      mockApi.startLibraryScan.mockResolvedValue({ scan: scan("running"), started: true });
      fireEvent.click((await open()).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: /scan library/i }));
      await waitFor(() => expect(mockApi.startLibraryScan).toHaveBeenCalledWith("lib-1"));
    });
  });

  it("reports a scan that could not start", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.startLibraryScan.mockRejectedValue(new Error("Job not found."));
    renderManager();
    await screen.findByText("/media/movies", { exact: false });
    fireEvent.click(screen.getByRole("button", { name: /scan library/i }));
    await screen.findByText(/could not start a scan of movies: job not found/i);
  });

  it("edits a library definition and marks a changed root for reconciliation", async () => {
    const updated = {
      ...library,
      name: "Films",
      rootPath: "/srv/films",
      kind: "mixed" as const,
      enabled: false,
    };
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.updateLibrary.mockResolvedValue({ library: { ...updated, enabled: true } });
    mockApi.setLibraryEnabled.mockResolvedValue({ library: updated });
    renderManager();
    await screen.findByText("/media/movies", { exact: false });

    await rowAction("Edit");
    fireEvent.change(await screen.findByLabelText(/library name/i), { target: { value: "Films" } });
    fireEvent.change(screen.getByLabelText(/media type/i), { target: { value: "mixed" } });
    fireEvent.change(screen.getByLabelText(/^folder/i), { target: { value: "/srv/films" } });
    fireEvent.click(screen.getByRole("switch", { name: /library enabled/i }));
    expect(screen.getByText(/scan required after saving/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(mockApi.updateLibrary).toHaveBeenCalledWith("lib-1", {
      name: "Films",
      rootPath: "/srv/films",
      kind: "mixed",
    }));
    expect(mockApi.setLibraryEnabled).toHaveBeenCalledWith("lib-1", false);
    expect(await screen.findByText("/srv/films", { exact: false })).toBeTruthy();
    expect(screen.getByText(/reconcile its catalog with the new root/i)).toBeTruthy();
  });

  it("keeps the editor open when server-side root validation fails", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.updateLibrary.mockRejectedValue(new Error("library root does not exist: /missing"));
    renderManager();
    await screen.findByText("/media/movies", { exact: false });

    await rowAction("Edit");
    fireEvent.change(await screen.findByLabelText(/^folder/i), { target: { value: "/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText(/\/missing does not exist inside the Tantalar container/i)).toBeTruthy();
    expect(screen.getByLabelText(/^folder/i)).toBeTruthy();
    expect(mockApi.setLibraryEnabled).not.toHaveBeenCalled();
  });

  it("enables setup continuation only after a successful current validation", async () => {
    const onConfigured = vi.fn();
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary
      .mockResolvedValueOnce({
        results: [{ library, ok: false, issues: [{ code: "root_missing", detail: "root does not exist: /media/movies" }] }],
      })
      .mockResolvedValueOnce({ results: [{ library, ok: true, issues: [] }] });
    renderManager(onConfigured);
    await screen.findByText("/media/movies", { exact: false });

    const continueButton = screen.getByRole("button", { name: /continue with this library/i });
    expect((continueButton as HTMLButtonElement).disabled).toBe(true);
    await rowAction("Check access");
    await screen.findByText(/cannot find this folder/i);
    expect((continueButton as HTMLButtonElement).disabled).toBe(true);
    expect(onConfigured).not.toHaveBeenCalled();

    await rowAction("Check access");
    await waitFor(() => expect((continueButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(continueButton);
    await waitFor(() => expect(onConfigured).toHaveBeenCalledWith([library]));
  });

  it.each([
    ["root_missing", "root does not exist: /media/movies", /cannot find this folder.*edit the library/i],
    ["root_not_directory", "/media/movies", /not a folder.*edit the library/i],
    ["root_symlink", "/media/movies -> /mnt/disk", /link to \/mnt\/disk.*edit the library/i],
    ["root_unreadable", "Tantalar cannot read /media/movies", /cannot read.*permission/i],
  ] as const)("says what to do when Check access finds %s", async (code, detail, advice) => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: false, issues: [{ code, detail }] }] });
    renderManager();
    await screen.findByText("/media/movies", { exact: false });
    await rowAction("Check access");
    const alert = (await screen.findByText("Folder needs attention")).closest("[role=alert]")!;
    expect(alert.textContent).toMatch(advice);
    expect(alert.textContent).not.toContain("root");
  });

  it("shows a read-only mount as playback only, with the steps to allow imports, and still allows setup", async () => {
    const onConfigured = vi.fn();
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({
      results: [{ library, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } }],
    });
    renderManager(onConfigured);
    await screen.findByText("/media/movies", { exact: false });
    await rowAction("Check access");

    const result = await screen.findByTestId("library-access-read-only");
    expect(mockApi.validateLibrary).toHaveBeenCalledWith("lib-1");
    expect(result.textContent).toContain("Read-only: playback only");
    expect(result.textContent).toContain("The container mounts this folder read-only.");
    expect(result.textContent).toContain("Recreate the Tantalar container.");
    await screen.findByText(/movies is read-only\. playback works, but tantalar cannot import downloads into it/i);
    await waitFor(() => expect(screen.getByRole("button", { name: /continue with this library/i })).toHaveProperty("disabled", false));
  });

  it("names file permissions when the Tantalar user cannot write", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({
      results: [{ library, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "permission" } }],
    });
    renderManager();
    await screen.findByText("/media/movies", { exact: false });
    await rowAction("Check access");
    const result = await screen.findByTestId("library-access-read-only");
    expect(result.textContent).toContain("The user that runs Tantalar cannot write to this folder.");
    expect(result.textContent).toContain("write permission on this folder");
  });

  it.each(["Check access", "Check all"])("refreshes default choices after %s", async name => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: true, issues: [], access: { read: true, write: true } }] });
    const { client } = renderManager();
    await screen.findByText("/media/movies", { exact: false });
    client.setQueryData(LIBRARY_DEFAULTS_KEY, {});
    if (name === "Check all") fireEvent.click(screen.getByRole("button", { name }));
    else await rowAction(name);
    await screen.findByTestId("library-access-ok");
    expect(client.getQueryState(LIBRARY_DEFAULTS_KEY)?.isInvalidated).toBe(true);
  });

  it("checks every library from one button and summarizes the result", async () => {
    const series = { ...library, id: "lib-2", name: "Series", rootPath: "/media/series", kind: "series" as const };
    mockApi.libraries.mockResolvedValue({ libraries: [library, series] });
    mockApi.validateLibrary.mockResolvedValue({ results: [
      { library, ok: true, issues: [], access: { read: true, write: true } },
      { library: series, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } },
    ] });
    renderManager();
    await screen.findByText("/media/series", { exact: false });
    expect(mockApi.validateLibrary).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Check all" }));
    await screen.findByText("Checked 2 libraries. 1 library is read-only: playback works, but imports into it fail.");
    expect(mockApi.validateLibrary).toHaveBeenCalledWith();
    expect(screen.getByTestId("library-access-ok").textContent).toContain("Read and write access.");
    expect(screen.getAllByTestId("library-access-read-only")).toHaveLength(1);
  });

  it("checks saved libraries once when setup opens the step", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({
      results: [{ library, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } }],
    });
    renderManager(undefined, false, true, true);
    await screen.findByTestId("library-access-read-only");
    expect(mockApi.validateLibrary).toHaveBeenCalledTimes(1);
    expect(mockApi.validateLibrary).toHaveBeenCalledWith();
  });

  it("requires explicit confirmation before removing only the definition", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.removeLibrary.mockResolvedValue({ removed: true, mediaFilesDeleted: false });
    renderManager();
    await screen.findByText("/media/movies", { exact: false });

    await rowAction("Remove");
    expect(mockApi.removeLibrary).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: /Remove .* from Tantalar\?/ });
    expect(within(dialog).getByText(/media files stay on disk/i)).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove library" }));

    await waitFor(() => expect(mockApi.removeLibrary).toHaveBeenCalledWith("lib-1"));
    await screen.findByText(/media files were not deleted/i);
  });

  it("shows the backend reason when a root cannot be created", async () => {
    mockApi.createLibrary.mockRejectedValue(new Error("library root does not exist: /missing"));
    renderManager();
    await screen.findByText(/no libraries yet/i);

    fireEvent.click(screen.getByRole("button", { name: /add library/i }));
    fireEvent.change(screen.getByLabelText(/library name/i), { target: { value: "Missing" } });
    fireEvent.change(screen.getByLabelText(/^folder/i), { target: { value: "/media/missing" } });
    fireEvent.click(screen.getByRole("button", { name: /save library/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/\/media\/missing does not exist on the Tantalar server/i));
  });

  it("keeps creation collapsed and treats zero libraries as a normal empty state", async () => {
    renderManager();

    await screen.findByText(/no libraries yet/i);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText(/library name/i)).toBeNull();

    const addButton = screen.getByRole("button", { name: /add library/i });
    expect(addButton.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(addButton);
    expect(screen.getByLabelText(/library name/i)).toBeTruthy();
  });

  it("starts creation open during onboarding without an empty grid", async () => {
    renderManager(vi.fn(), true);

    expect(screen.getByLabelText(/library name/i)).toBeTruthy();
    await waitFor(() => expect(mockApi.libraries).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText(/loading libraries/i)).toBeNull());
    expect(screen.queryByText(/no libraries yet/i)).toBeNull();
    expect(screen.queryByTestId("libraries-grid")).toBeNull();
    expect(screen.queryByText(/nothing to show/i)).toBeNull();
  });

  it("keeps genuine connection failures visible with retry guidance", async () => {
    mockApi.libraries.mockRejectedValueOnce(new Error("Failed to fetch"));
    renderManager();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/check that the server is running/i);
    expect(alert.textContent).toMatch(/failed to fetch/i);
    expect(screen.queryByText(/no libraries yet/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /retry connection/i }));
    await screen.findByText(/no libraries yet/i);
  });

  it("keeps one row action visible in Control and groups the others under More", async () => {
    mockApi.libraries.mockResolvedValue({ libraries: [library] });
    mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } }] });
    renderManager();
    const row = await screen.findByTestId("library-lib-1");
    expect(within(row).getAllByRole("button").map((button) => button.textContent)).toEqual(["Scan library", "More"]);
    const openMore = () => fireEvent.click(within(row).getByRole("button", { name: "More actions for Movies" }));
    openMore();
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Edit", "Check access", "Remove"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Check access" }));
    await waitFor(() => expect(mockApi.validateLibrary).toHaveBeenCalledWith("lib-1"));
    expect((await screen.findByTestId("library-access-read-only")).textContent).toContain("Recreate the Tantalar container.");
    await waitFor(() => expect(within(row).getByRole("button", { name: "Scan library" })).toHaveProperty("disabled", false));
    openMore();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    expect(await screen.findByRole("dialog", { name: /Remove Movies from Tantalar\?/ })).toBeTruthy();
    expect(mockApi.removeLibrary).not.toHaveBeenCalled();
  });

  describe("compact setup list", () => {
    const series = { ...library, id: "lib-2", name: "Series", rootPath: "/media/series", kind: "series" as const, enabled: false };

    it("lists each library with its type, path, access and scan state, without the grid toolbar", async () => {
      mockApi.libraries.mockResolvedValue({ libraries: [library, series] });
      mockApi.validateLibrary.mockResolvedValue({ results: [
        { library, ok: true, issues: [], access: { read: true, write: true } },
        { library: series, ok: true, issues: [], access: { read: true, write: false, writeBlockedBy: "read_only_mount" } },
      ] });
      renderManager(undefined, false, true, true, true);
      const list = await screen.findByRole("list", { name: "Libraries" });
      expect(screen.queryByTestId("libraries-grid")).toBeNull();
      expect(screen.queryByRole("button", { name: /customize/i })).toBeNull();
      const movies = within(list).getByRole("listitem", { name: "Movies" });
      expect(movies.textContent).toContain("/media/movies");
      // The type is hidden when the name already says it.
      expect(within(movies).getAllByText(/^Movies$/)).toHaveLength(1);
      expect(within(movies).getByTestId("library-scan-status").textContent).toBe("Not scanned yet");
      await waitFor(() => expect(within(movies).getByTestId("library-access-ok").textContent).toBe("Read and write"));
      // A healthy folder gets one short state, not the full explanation.
      expect(movies.textContent).not.toContain("import downloads into this folder");
      const other = within(list).getByRole("listitem", { name: "Series" });
      expect(within(other).getByText("Disabled")).toBeTruthy();
      expect(other.textContent).not.toContain("Series · ");
      expect(within(other).getByTestId("library-access-read-only").textContent).toContain("Recreate the Tantalar container.");
      for (const name of ["Check access of Movies", "Scan Movies", "Edit Movies", "Remove Movies", "Check all", "Add library"]) {
        expect(screen.getByRole("button", { name })).toHaveProperty("disabled", false);
      }
    });

    it("keeps check, scan, edit and remove working from a row", async () => {
      mockApi.libraries.mockResolvedValue({ libraries: [library] });
      mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: false, issues: [{ code: "root_missing", detail: "root does not exist: /media/movies" }] }] });
      mockApi.startLibraryScan.mockResolvedValue({ scan: scan("running"), started: true });
      renderManager(undefined, false, true, false, true);
      await screen.findByRole("list", { name: "Libraries" });

      fireEvent.click(screen.getByRole("button", { name: "Check access of Movies" }));
      await screen.findByText(/cannot find this folder/i);
      expect(screen.getByText("Needs attention")).toBeTruthy();
      expect(mockApi.validateLibrary).toHaveBeenCalledWith("lib-1");

      fireEvent.click(screen.getByRole("button", { name: "Scan Movies" }));
      await waitFor(() => expect(mockApi.startLibraryScan).toHaveBeenCalledWith("lib-1"));
      await screen.findByRole("button", { name: "Scanning Movies" });
      expect(screen.getByRole("button", { name: "Remove Movies" })).toHaveProperty("disabled", true);

      fireEvent.click(screen.getByRole("button", { name: "Edit Movies" }));
      expect(await screen.findByRole("form", { name: "Edit Movies" })).toBeTruthy();
    });

    it("confirms removal from a row", async () => {
      mockApi.libraries.mockResolvedValue({ libraries: [library] });
      mockApi.removeLibrary.mockResolvedValue({ removed: true, mediaFilesDeleted: false });
      renderManager(undefined, false, false, false, true);
      await screen.findByRole("list", { name: "Libraries" });
      fireEvent.click(screen.getByRole("button", { name: "Remove Movies" }));
      const dialog = await screen.findByRole("dialog", { name: /Remove Movies from Tantalar\?/ });
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove library" }));
      await waitFor(() => expect(mockApi.removeLibrary).toHaveBeenCalledWith("lib-1"));
    });

    it("filters a long list by name or folder", async () => {
      const many = Array.from({ length: 8 }, (_, index) => ({ ...library, id: `shelf-${index}`, name: `Shelf ${index}`, rootPath: `/media/shelf-${index}` }));
      mockApi.libraries.mockResolvedValue({ libraries: [...many, { ...series, rootPath: "/mnt/anime" }] });
      renderManager(undefined, false, false, false, true);
      const list = await screen.findByRole("list", { name: "Libraries" });
      expect(within(list).getAllByRole("listitem")).toHaveLength(9);
      fireEvent.change(screen.getByRole("textbox", { name: "Filter libraries" }), { target: { value: "anime" } });
      expect(within(screen.getByRole("list", { name: "Libraries" })).getAllByRole("listitem")).toHaveLength(1);
      expect(screen.getByText("1 of 9 libraries")).toBeTruthy();
      fireEvent.change(screen.getByRole("textbox", { name: "Filter libraries" }), { target: { value: "nothing" } });
      expect(screen.getByText("No library matches “nothing”.")).toBeTruthy();
    });

    it("keeps the type when the name does not say it", async () => {
      mockApi.libraries.mockResolvedValue({ libraries: [{ ...library, name: "Movie imports" }, { ...library, id: "lib-3", name: "tv shows", kind: "series" as const }] });
      renderManager(undefined, false, false, false, true);
      const list = await screen.findByRole("list", { name: "Libraries" });
      expect(within(within(list).getByRole("listitem", { name: "Movie imports" })).getByText("Movies")).toBeTruthy();
      expect(within(within(list).getByRole("listitem", { name: "tv shows" })).getByText("Series")).toBeTruthy();
    });

    it("shows no filter for a short list", async () => {
      mockApi.libraries.mockResolvedValue({ libraries: [library] });
      renderManager(undefined, false, false, false, true);
      await screen.findByRole("list", { name: "Libraries" });
      expect(screen.queryByRole("textbox", { name: "Filter libraries" })).toBeNull();
    });
  });

  describe("folder picker", () => {
    beforeAll(() => {
      // jsdom has no layout. Mantine scrolls the active option on arrow keys.
      HTMLElement.prototype.scrollIntoView ??= vi.fn();
    });

    async function openForm() {
      renderManager(undefined, true);
      const input = screen.getByLabelText(/^folder/i) as HTMLInputElement;
      await waitFor(() => expect(mockApi.libraryFolders).toHaveBeenCalled());
      return input;
    }

    it("browses nested folders, goes up and selects a folder with the keyboard", async () => {
      mockApi.libraryFolders.mockImplementation(async (input = {}) => {
        if (!input.path) return listing("/media", ["downloads", "library"]);
        if (input.path === "/media") return listing("/media", ["downloads", "library"]);
        if (input.path === "/media/library") return listing("/media/library", ["movies", "series"], { parent: "/media" });
        throw Object.assign(new Error("unexpected"), { code: "unavailable" });
      });
      const input = await openForm();

      fireEvent.focus(input);
      expect(await screen.findByRole("option", { name: "library" })).toBeTruthy();
      expect(screen.queryByText(/notes\.txt/)).toBeNull();

      // Down to "Use this folder", down to "downloads", down to "library", Enter opens it.
      fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
      fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
      fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(input.value).toBe("/media/library/");
      expect(await screen.findByRole("option", { name: "movies" })).toBeTruthy();
      expect(screen.getByRole("option", { name: /up to \/media/i })).toBeTruthy();

      fireEvent.click(screen.getByRole("option", { name: /up to \/media/i }));
      expect(input.value).toBe("/media/");
      fireEvent.click(await screen.findByRole("option", { name: "library" }));
      await screen.findByRole("option", { name: "movies" });

      fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(input.value).toBe("/media/library");
      expect((screen.getByLabelText(/library name/i) as HTMLInputElement).value).toBe("Library");
    });

    it("searches the current folder on the server as the user types", async () => {
      mockApi.libraryFolders.mockImplementation(async (input = {}) =>
        input.q ? listing("/media/library", ["movies"], { parent: "/media" }) : listing("/media", ["library"]));
      const input = await openForm();

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "/media/library/mov" } });
      await waitFor(() => expect(mockApi.libraryFolders).toHaveBeenLastCalledWith(
        { path: "/media/library", q: "mov" },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ));
      expect(await screen.findByRole("option", { name: "movies" })).toBeTruthy();
      expect(screen.queryByRole("option", { name: /use this folder/i })).toBeNull();
    });

    it("offers a matching media root while the user types its path", async () => {
      const input = await openForm();
      fireEvent.change(input, { target: { value: "/me" } });
      expect(await screen.findByRole("option", { name: "/media" })).toBeTruthy();
      expect(mockApi.libraryFolders.mock.calls.some(([params]) => params?.path === "/")).toBe(false);
    });

    it("explains an empty mounted root without suggesting a missing parent", async () => {
      mockApi.libraryFolders.mockResolvedValue(listing("/media", []));
      const input = await openForm();
      fireEvent.focus(input);
      expect(await screen.findByText(/check the container volume mapping for \/media/i)).toBeTruthy();
      expect(screen.queryByText(/go up/i)).toBeNull();
      expect(screen.getByRole("option", { name: "Use this folder" })).toBeTruthy();
    });

    it("preserves spaces at the end of a chosen directory name", async () => {
      mockApi.createLibrary.mockResolvedValue({ library });
      const input = await openForm();
      fireEvent.change(input, { target: { value: "/media/movies " } });
      fireEvent.click(screen.getByRole("button", { name: /save library/i }));
      await waitFor(() => expect(mockApi.createLibrary).toHaveBeenCalledWith({ name: "Movies", rootPath: "/media/movies ", kind: "movie", scan: true }));
    });

    it("flags incomplete results", async () => {
      mockApi.libraryFolders.mockResolvedValue(listing("/media", ["a", "b"], { truncated: true }));
      const input = await openForm();
      fireEvent.focus(input);
      expect(await screen.findByText(/showing the first 2 folders\. type to narrow the list/i)).toBeTruthy();
    });

    it("explains a host path outside the mounted media folder", async () => {
      mockApi.libraryFolders.mockImplementation(async (input = {}) => {
        if (input.path === "/mnt/user") throw Object.assign(new Error("outside"), { status: 403, code: "outside_roots" });
        return listing("/media", ["data"]);
      });
      const input = await openForm();
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "/mnt/user/Movies" } });

      expect(await screen.findByText("/mnt/user is outside /media")).toBeTruthy();
      expect(screen.getByText(/host paths, such as unraid \/mnt\/user shares, do not exist inside the container\. choose the same folder under \/media/i)).toBeTruthy();
    });

    it("turns a missing host path into mount guidance after saving", async () => {
      mockApi.createLibrary.mockRejectedValue(new Error("library root does not exist: /mnt/user/Movies"));
      const input = await openForm();
      fireEvent.change(input, { target: { value: "/mnt/user/Movies" } });
      expect((screen.getByLabelText(/library name/i) as HTMLInputElement).value).toBe("Movies");
      fireEvent.click(screen.getByRole("button", { name: /save library/i }));

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/\/mnt\/user\/Movies does not exist inside the Tantalar container/);
      expect(alert.textContent).toMatch(/choose the same folder under \/media, or map its share into the container and restart/i);
    });

    it("reports access denied, links and missing folders with the next step", async () => {
      const codes: Record<string, string> = { "/media/locked": "access_denied", "/media/link": "symlink", "/media/gone": "not_found" };
      mockApi.libraryFolders.mockImplementation(async (input = {}) => {
        const code = input.path ? codes[input.path] : undefined;
        if (code) throw Object.assign(new Error(code), { code });
        return listing("/media", ["locked"]);
      });
      const input = await openForm();
      fireEvent.focus(input);

      fireEvent.change(input, { target: { value: "/media/locked/" } });
      expect(await screen.findByText("Tantalar cannot read /media/locked")).toBeTruthy();
      expect(screen.getByText(/give the user that runs tantalar read access/i)).toBeTruthy();

      fireEvent.change(input, { target: { value: "/media/link/" } });
      expect(await screen.findByText("/media/link is a link")).toBeTruthy();

      fireEvent.change(input, { target: { value: "/media/gone/" } });
      expect(await screen.findByText("/media/gone does not exist")).toBeTruthy();
    });

    it("explains when no media folder is mounted and keeps manual entry", async () => {
      mockApi.libraryFolders.mockResolvedValue({ roots: [{ path: "/media", available: false }], path: null, parent: null, folders: [], truncated: false });
      mockApi.createLibrary.mockResolvedValue({ library: { ...library, rootPath: "/srv/films" } });
      mockApi.validateLibrary.mockResolvedValue({ results: [{ library, ok: true, issues: [] }] });
      const input = await openForm();
      fireEvent.focus(input);
      expect(await screen.findByText(/no media folder is mounted/i)).toBeTruthy();
      expect(screen.getByText(/map your media share to \/media and restart the container/i)).toBeTruthy();

      fireEvent.change(input, { target: { value: "/srv/films/" } });
      fireEvent.change(screen.getByLabelText(/library name/i), { target: { value: "Films" } });
      fireEvent.click(screen.getByRole("button", { name: /save library/i }));
      await waitFor(() => expect(mockApi.createLibrary).toHaveBeenCalledWith({ name: "Films", rootPath: "/srv/films", kind: "movie", scan: true }));
    });
  });
});
