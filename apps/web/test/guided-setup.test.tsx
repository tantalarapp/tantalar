import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ONBOARDING_STEPS, SETUP_FLOW, isSettledStep, setupBlockers, setupFrontier, type OnboardingState, type SetupFlowStepId } from "@tantalar/contracts";
import { SetupPage } from "../src/pages/SetupPage";
import { api } from "../src/api";
import { ThemeEngineProvider } from "../src/theme/engine";
import { BUILT_IN_THEMES } from "../src/theme/tokens";

vi.mock("../src/api", () => ({ api: {
  me: vi.fn(), login: vi.fn(), bootstrapAdmin: vi.fn(), onboarding: vi.fn(), onboardPreferences: vi.fn(), onboardStep: vi.fn(),
  libraries: vi.fn(), metadataStatus: vi.fn(), configureMetadata: vi.fn(), searchMedia: vi.fn(),
  diagnostics: vi.fn(), storageCheck: vi.fn(), profileAlbum: vi.fn().mockResolvedValue({ canManage: true, pictures: [], hiddenDefaults: [] }),
  backupSettings: vi.fn().mockResolvedValue({ supported: true, pendingImport: false }),
  usenetConfiguration: vi.fn(), configureUsenet: vi.fn(), testUsenetServer: vi.fn(), torrentStatus: vi.fn(), configureTorrent: vi.fn(),
  indexers: vi.fn(), createIndexer: vi.fn(), readSiteFile: vi.fn(), testIndexer: vi.fn(), testIndexerDraft: vi.fn(),
  uiPreferences: vi.fn(), saveUiPreferences: vi.fn(), themes: vi.fn(), saveTheme: vi.fn(),
} }));
const mock = vi.mocked(api);
let state: OnboardingState;
/** Result the next library check returns. */
let librariesCheck: OnboardingState["steps"]["libraries"];

function renderSetup(bootstrapRequired = false) {
  const onFinished = vi.fn(), onExit = vi.fn();
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ThemeEngineProvider adminId="admin">
      <SetupPage bootstrapRequired={bootstrapRequired} onFinished={onFinished} onExit={onExit} />
    </ThemeEngineProvider>
  </QueryClientProvider></MantineProvider>);
  return { onFinished, onExit };
}
const pending = () => Object.fromEntries(ONBOARDING_STEPS.map(id => [id, { status: "pending" }])) as OnboardingState["steps"];
const heading = (name: string) => screen.findByRole("heading", { name, level: 1 });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const railButton = (name: string) => within(screen.getByRole("navigation", { name: "Setup steps" })).getByRole("button", { name: new RegExp(`^${name}`) });

beforeEach(() => {
  cleanup(); vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  state = { version: 2, steps: pending(), currentStep: "experience", mediaEnabled: false, acquisitionMode: "none", titleFileId: null, metadataQuery: "", complete: false };
  state.steps.administrator = { status: "done" };
  state.steps.appearance = { status: "configured" };
  localStorage.clear();
  mock.uiPreferences.mockResolvedValue({ preferences: {} });
  mock.saveUiPreferences.mockResolvedValue({ saved: true } as never);
  mock.themes.mockResolvedValue({ themes: [] });
  librariesCheck = { status: "done", detail: "1 library folder is reachable." };
  mock.me.mockResolvedValue({ user: { id: "admin", username: "admin", role: "admin" } } as Awaited<ReturnType<typeof api.me>>);
  mock.libraries.mockResolvedValue({ libraries: [] } as unknown as Awaited<ReturnType<typeof api.libraries>>);
  mock.diagnostics.mockResolvedValue({ ready: true, missingCapabilities: [], transcoder: { ffmpegAvailable: false } } as unknown as Awaited<ReturnType<typeof api.diagnostics>>);
  mock.storageCheck.mockResolvedValue({ dialect: "sqlite", status: "ok", freeBytes: 6_650_000_000, issues: [] });
  mock.metadataStatus.mockResolvedValue({ provider: "tmdb", mode: "hosted", state: "ready", configured: true, directKeyConfigured: false });
  mock.usenetConfiguration.mockResolvedValue({ ready: false, servers: [], downloadRoots: ["/media/downloads"], limitations: { starttls: false, par2: true, archives: true } });
  mock.indexers.mockResolvedValue({ indexers: [] });
  mock.onboarding.mockImplementation(async () => structuredClone(state));
  // A small model of the server: it refuses steps past the first undecided one.
  mock.onboardPreferences.mockImplementation(async preferences => {
    if (preferences.currentStep && setupFrontier(state) !== "final-health"
      && SETUP_FLOW.indexOf(preferences.currentStep) > SETUP_FLOW.indexOf(setupFrontier(state))) {
      throw new Error("Finish or skip a step first.");
    }
    if (preferences.acquisitionMode && preferences.acquisitionMode !== state.acquisitionMode) state.steps.acquisition = { status: "pending" };
    state = { ...state, ...preferences };
    return structuredClone(state);
  });
  mock.onboardStep.mockImplementation(async (id, action) => {
    const step = id as SetupFlowStepId;
    if (id === "final-health") {
      if (setupBlockers(state).length) throw new Error("Finish or skip these steps first: Downloads.");
      state.complete = true;
    }
    state.steps[step] = action === "skip" ? { status: "skipped" }
      : id === "libraries" ? librariesCheck
        : id === "acquisition" ? state.acquisitionMode === "none" ? { status: "skipped", detail: "Downloads left for later." } : { status: "done", detail: "News server and indexer connections work. No download was started." }
          : id === "metadata" ? { status: "configured", detail: "Built-in metadata is selected." }
            : id === "appearance" ? { status: "configured" } : { status: "done" };
    if (isSettledStep(state.steps[step])) state.currentStep = setupFrontier(state);
    return structuredClone(state);
  });
});

describe("Guided setup", () => {
  it("creates an account, then asks how the user will watch", async () => {
    mock.bootstrapAdmin.mockResolvedValue({ ok: true } as never); mock.login.mockResolvedValue({ csrfToken: "test" } as never);
    renderSetup(true);
    await heading("Create your account");
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "password-admin-1" } });
    click("Create account");
    await heading("How you watch");
    expect(mock.bootstrapAdmin).toHaveBeenCalledWith("admin", "password-admin-1");
    expect(mock.login).toHaveBeenCalledWith("admin", "password-admin-1");
  });

  it("offers restore only as an explicit choice, with a short warning", async () => {
    mock.bootstrapAdmin.mockResolvedValue({ ok: true } as never); mock.login.mockResolvedValue({ csrfToken: "test" } as never);
    renderSetup(true);
    expect(screen.queryByLabelText("Backup file")).toBeNull();
    click("Restore from a backup instead");
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: "password-admin-1" } });
    click("Create account and continue");
    await heading("Restore from a backup");
    expect(screen.getByText(/replaces all settings, accounts and saved passwords/)).toBeTruthy();
    await screen.findByLabelText("Backup file");
    click("Set up from scratch instead");
    await heading("How you watch");
  });

  it("keeps the account step short, with the picture editor behind a button", async () => {
    state.steps.administrator = { status: "pending" }; state.currentStep = "administrator";
    renderSetup();
    await heading("Account");
    await screen.findByText("Administrator");
    expect(screen.queryByText(/Import configuration/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save picture" })).toBeNull();
    click("Change picture");
    await screen.findByRole("button", { name: "Done" });
  });

  it("finishes Control-only setup with optional steps skipped and no metadata search or key", async () => {
    const { onFinished } = renderSetup();
    await heading("How you watch");
    // Pending experience step does not pre-select "Another app" before a choice is made.
    expect(screen.getByRole("radio", { name: /^Another app/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("radio", { name: /^Tantalar in this browser/ }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /^Another app/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
    click("Continue");
    await heading("Libraries");
    click("Skip for now");
    await heading("Downloads");
    expect(screen.queryByRole("button", { name: "Skip for now" })).toBeNull();
    click("Continue");
    await heading("Metadata");
    expect((await screen.findByRole("radio", { name: /^Built-in/ })).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByLabelText(/Title to search/)).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false));
    click("Continue");
    await heading("Review");
    expect(screen.getByText("Metadata: Built-in metadata is selected.")).toBeTruthy();
    expect(screen.getByText("Tantalar")).toBeTruthy();
    await screen.findByText("The server is ready.");
    click("Finish setup");
    await waitFor(() => expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ complete: true, mediaEnabled: false })));
    expect(mock.searchMedia).not.toHaveBeenCalled();
    expect(mock.configureMetadata).not.toHaveBeenCalled();
  });

  it("offers themes after Account, saves the choice to this account, and keeps setup moving", async () => {
    state.steps.appearance = { status: "pending" }; state.currentStep = "appearance";
    renderSetup();
    await heading("Appearance");
    expect(screen.getByText(/Other accounts keep their own choice/)).toBeTruthy();
    // The colour editor stays closed until the user asks for it.
    expect(screen.queryByText("Custom colours")).toBeNull();
    // The untouched default is the first theme, and it shows as selected.
    expect(screen.getByRole("button", { name: "Use Tantalar theme" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Use Midnight blue theme" }).getAttribute("aria-pressed")).toBe("false");
    const paper = BUILT_IN_THEMES.find(theme => theme.name === "Warm paper")!;
    click("Use Warm paper theme");
    await waitFor(() => expect(mock.saveUiPreferences).toHaveBeenCalledWith("admin", { colorScheme: paper.scheme, themeId: null, tokenOverrides: paper.tokens }));
    expect(mock.onboardStep).not.toHaveBeenCalled();
    click("Continue");
    await heading("How you watch");
    expect(mock.onboardStep).toHaveBeenCalledWith("appearance", "complete");
    expect(state.steps.appearance.status).toBe("configured");
  });

  it("reports a rejected theme selection without opening the editor", async () => {
    state.steps.appearance = { status: "pending" }; state.currentStep = "appearance";
    mock.saveUiPreferences.mockRejectedValueOnce(new Error("Cannot save this selection."));
    renderSetup();
    await heading("Appearance");
    click("Use Graphite theme");
    expect((await screen.findByRole("alert")).textContent).toContain("Cannot save this selection.");
    expect(screen.queryByText("Custom colours")).toBeNull();
  });

  it("keeps Continue off while made-up colours are not saved", async () => {
    state.steps.appearance = { status: "pending" }; state.currentStep = "appearance";
    renderSetup();
    await heading("Appearance");
    click("Make your own");
    await screen.findByText("Custom colours");
    click("Edit Accent");
    fireEvent.change(screen.getByLabelText("Accent hex value"), { target: { value: "#2e7d43" } });
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Save your colours, or select Revert changes.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Hide colour editor" }) as HTMLButtonElement).disabled).toBe(true);
    click("Revert changes");
    await waitFor(() => expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false));
    expect(mock.saveTheme).not.toHaveBeenCalled();
  });

  it("checks an imported theme file before it reaches the preview", async () => {
    state.steps.appearance = { status: "pending" }; state.currentStep = "appearance";
    renderSetup();
    await heading("Appearance");
    const input = document.querySelector<HTMLInputElement>('input[type="file"][accept="application/json,.json"]')!;
    const file = (body: unknown) => new File([JSON.stringify(body)], "theme.json", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file({ tokens: { "--tantalar-color-primary": "url(https://example.com)" } })] } });
    expect((await screen.findByTestId("theme-errors")).textContent).toMatch(/color-primary|Accent/i);
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(input, { target: { files: [file({ name: "Imported", tokens: { "--tantalar-color-primary": "#2e7d43" } })] } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true));
    expect(screen.getByDisplayValue("Imported")).toBeTruthy();
    expect(mock.saveUiPreferences).not.toHaveBeenCalled();
  });

  it("locks steps after the first undecided one", async () => {
    renderSetup();
    await heading("How you watch");
    expect((railButton("Libraries") as HTMLButtonElement).disabled).toBe(true);
    expect((railButton("Review") as HTMLButtonElement).disabled).toBe(true);
    expect((railButton("Account") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Finish setup" })).toBeNull();
  });

  it("finishes a draft stuck on pending First title and Playback", async () => {
    // The server marks Appearance skipped for drafts saved before that step existed.
    state.steps = { ...pending(), administrator: { status: "done" }, appearance: { status: "skipped" }, experience: { status: "done" }, libraries: { status: "skipped" },
      acquisition: { status: "skipped" }, metadata: { status: "done", detail: "A real metadata title search succeeded." } };
    state.currentStep = "final-health"; state.mediaEnabled = true;
    const { onFinished } = renderSetup();
    await heading("Review");
    expect(screen.queryByText(/First title|Playback/)).toBeNull();
    expect(screen.queryByText("Finish or skip these steps first")).toBeNull();
    await screen.findByText("The server is ready.");
    click("Finish setup");
    await waitFor(() => expect(onFinished).toHaveBeenCalledWith(expect.objectContaining({ complete: true })));
  });

  it("names each blocker on the review with a link back, and keeps Finish off", async () => {
    state.steps = { ...pending(), administrator: { status: "done" }, appearance: { status: "configured" }, experience: { status: "done" }, libraries: { status: "skipped" }, metadata: { status: "configured" } };
    state.complete = true; state.currentStep = "final-health"; state.acquisitionMode = "usenet";
    renderSetup();
    await heading("Review");
    const blockers = screen.getByRole("alert");
    expect(within(blockers).getByText("Finish or skip these steps first")).toBeTruthy();
    await screen.findByText("The server is ready.");
    expect((screen.getByRole("button", { name: "Finish setup" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Finish or skip the steps above first.")).toBeTruthy();
    fireEvent.click(within(blockers).getByRole("button", { name: "Go to Downloads" }));
    await heading("Downloads");
    expect(mock.onboardPreferences).toHaveBeenCalledWith({ currentStep: "acquisition" });
  });

  it("shows a failed check inline and stays on the step", async () => {
    librariesCheck = { status: "failed", detail: "Tantalar cannot open Films. Check the folder path." };
    state.steps.experience = { status: "done" }; state.currentStep = "libraries";
    renderSetup();
    await heading("Libraries");
    click("Check and continue");
    expect((await screen.findByRole("alert")).textContent).toContain("Tantalar cannot open Films. Check the folder path.");
    expect(screen.getByRole("heading", { name: "Libraries", level: 1 })).toBeTruthy();
  });

  it("keeps Continue disabled while the metadata settings load", async () => {
    state.steps = { ...state.steps, experience: { status: "done" }, libraries: { status: "skipped" }, acquisition: { status: "skipped" } };
    state.currentStep = "metadata";
    mock.metadataStatus.mockReturnValueOnce(new Promise(() => {}));
    renderSetup();
    await heading("Metadata");
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("saves a personal TMDB key only on request and reports the result inline", async () => {
    state.steps = { ...state.steps, experience: { status: "done" }, libraries: { status: "skipped" }, acquisition: { status: "skipped" } };
    state.currentStep = "metadata";
    mock.configureMetadata.mockRejectedValueOnce(new Error("TMDB rejected the API key. Update it and retry."))
      .mockResolvedValueOnce({ provider: "tmdb", mode: "direct", state: "ready", configured: true, directKeyConfigured: true });
    renderSetup();
    await heading("Metadata");
    fireEvent.click(await screen.findByRole("radio", { name: /^Your own TMDB key/ }));
    expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Save your key, or choose built-in metadata.")).toBeTruthy();
    expect(mock.configureMetadata).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("TMDB API key"), { target: { value: "bad" } });
    click("Save and check");
    expect((await screen.findByRole("alert")).textContent).toContain("TMDB rejected the API key");
    mock.metadataStatus.mockResolvedValue({ provider: "tmdb", mode: "direct", state: "ready", configured: true, directKeyConfigured: true });
    fireEvent.change(screen.getByLabelText("TMDB API key"), { target: { value: "good" } });
    click("Save and check");
    await screen.findByText("Key saved. TMDB accepted it.");
    expect(mock.configureMetadata).toHaveBeenLastCalledWith("good");
    await waitFor(() => expect((screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("sets up Usenet with one server and one indexer", async () => {
    state.steps = { ...state.steps, experience: { status: "done" }, libraries: { status: "skipped" } };
    state.currentStep = "acquisition";
    mock.configureUsenet.mockResolvedValue({ ready: true, servers: [], downloadRoots: ["/media/downloads"], limitations: { starttls: false, par2: true, archives: true } });
    mock.createIndexer.mockResolvedValue({ indexer: { id: "news", name: "News" } } as Awaited<ReturnType<typeof api.createIndexer>>);
    mock.testIndexer.mockResolvedValue({ ok: true });
    renderSetup();
    await heading("Downloads");
    fireEvent.click(screen.getByRole("radio", { name: /^Usenet/ }));
    await waitFor(() => expect(mock.onboardPreferences).toHaveBeenCalledWith({ acquisitionMode: "usenet" }));
    await screen.findByText("/media/downloads");
    const download = within(screen.getByRole("region", { name: "Download files" }));
    const search = within(screen.getByRole("region", { name: "Search for releases" }));
    expect(download.getByText(/Usenet provider/)).toBeTruthy();
    expect(search.getByText(/separate indexer/)).toBeTruthy();
    fireEvent.change(download.getByLabelText(/^News server/), { target: { value: "news.example.com" } });
    fireEvent.change(download.getByLabelText(/^Username/), { target: { value: "user" } });
    fireEvent.change(download.getByLabelText(/^Password/), { target: { value: "secret" } });
    click("Save provider");
    await screen.findByText("Usenet provider saved.");
    expect(mock.configureUsenet).toHaveBeenCalledWith([expect.objectContaining({ host: "news.example.com", port: 563, username: "user", password: "secret", confirmPassword: "secret" })]);
    fireEvent.change(search.getByLabelText(/^Indexer name/), { target: { value: "News" } });
    fireEvent.change(search.getByLabelText(/^Indexer URL/), { target: { value: "https://indexer.example.com" } });
    fireEvent.change(search.getByLabelText("Indexer API key"), { target: { value: "key" } });
    mock.testIndexerDraft.mockResolvedValue({ ok: true });
    click("Test indexer");
    await screen.findByText("News responded. Settings have not been saved.");
    expect(mock.createIndexer).not.toHaveBeenCalled();
    expect(mock.testIndexerDraft).toHaveBeenCalledWith({ protocol: "newznab", baseUrl: "https://indexer.example.com", apiKey: "key" });
    fireEvent.change(search.getByLabelText(/^Indexer URL/), { target: { value: "https://indexer.example.com/api" } });
    expect(screen.queryByText("News responded. Settings have not been saved.")).toBeNull();
    click("Save and test indexer");
    await screen.findByText("News saved. News responded.");
    expect(mock.createIndexer).toHaveBeenCalledWith(expect.objectContaining({ protocol: "newznab", baseUrl: "https://indexer.example.com/api", apiKey: "key" }));
    expect(onboardingPayloads()).not.toContain("secret");
  });

  it("does not pretend a setup load error means completion", async () => {
    mock.onboarding.mockRejectedValueOnce(new Error("offline"));
    const { onFinished } = renderSetup();
    await screen.findByRole("button", { name: "Retry setup" });
    expect(onFinished).not.toHaveBeenCalled();
    click("Retry setup");
    await heading("How you watch");
  });
});

function onboardingPayloads(): string {
  return JSON.stringify([...mock.onboardPreferences.mock.calls, ...mock.onboardStep.mock.calls]);
}

describe("database storage on Review", () => {
  const review = () => {
    state.steps = { ...pending(), administrator: { status: "done" }, appearance: { status: "configured" }, experience: { status: "done" },
      libraries: { status: "skipped" }, acquisition: { status: "skipped" }, metadata: { status: "configured" } };
    state.currentStep = "final-health";
  };
  const database = () => screen.getByTestId("setup-database");
  const finishButton = () => screen.getByRole("button", { name: "Finish setup" }) as HTMLButtonElement;
  const unsafe = { dialect: "sqlite", status: "error", freeBytes: 6_650_000_000, issues: [{
    code: "unsafe_location",
    message: "The database is on an Unraid user share. SQLite files there can split between disks.",
    remedy: "Stop Tantalar. Map the database folder to a cache-only path. Start Tantalar, then check again.",
  }] } as const;

  it("checks once when Review opens and lets a ready database finish", async () => {
    review();
    const { onFinished } = renderSetup();
    await heading("Review");
    expect(await within(database()).findByText("SQLite. 6.2 GB free.")).toBeTruthy();
    expect(mock.storageCheck).toHaveBeenCalledTimes(1);
    await screen.findByText("The server is ready.");
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    click("Finish setup");
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(mock.storageCheck).toHaveBeenCalledTimes(1);
  });

  it("holds Finish on a storage error with the next steps, and releases it after a good check", async () => {
    review();
    mock.storageCheck.mockResolvedValueOnce(unsafe);
    renderSetup();
    await heading("Review");
    expect(await within(database()).findByText(unsafe.issues[0].remedy)).toBeTruthy();
    expect(within(database()).getByText(unsafe.issues[0].message)).toBeTruthy();
    expect(finishButton().disabled).toBe(true);
    expect(screen.getByText("Fix the database storage problem, then check again.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Check database storage again" }));
    expect(await within(database()).findByText("SQLite. 6.2 GB free.")).toBeTruthy();
    expect(within(database()).queryByText(unsafe.issues[0].message)).toBeNull();
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    expect(mock.storageCheck).toHaveBeenCalledTimes(2);
  });

  it("does not hold Finish when the server has no storage check or the check fails", async () => {
    review();
    mock.storageCheck.mockRejectedValueOnce(Object.assign(new Error("This server cannot check database storage."), { status: 503, code: "storage-check-unavailable" }));
    renderSetup();
    await heading("Review");
    expect(await within(database()).findByText("This server does not report database storage.")).toBeTruthy();
    await waitFor(() => expect(finishButton().disabled).toBe(false));

    mock.storageCheck.mockRejectedValueOnce(Object.assign(new Error("The storage check did not finish. Check again."), { status: 500, code: "storage-check-failed" }));
    fireEvent.click(screen.getByRole("button", { name: "Check database storage again" }));
    expect(await within(database()).findByText(/The database check did not finish/)).toBeTruthy();
    expect(finishButton().disabled).toBe(false);
  });
});

describe("first setup torrent site file", () => {
  it("reads a Cardigann site file and saves it as a torrent indexer during setup", async () => {
    state.steps.experience = { status: "done" };
    state.steps.libraries = { status: "done" };
    state.currentStep = "acquisition";
    state.acquisitionMode = "torrent";
    mock.torrentStatus.mockResolvedValue({ downloadRootsConfigured: true, downloadRoots: ["/downloads/torrents"] });
    mock.indexers.mockResolvedValue({ indexers: [] });
    mock.readSiteFile.mockResolvedValue({
      site: {
        name: "Public Archive",
        links: ["https://archive.example.com"],
        browserCheck: false,
        settings: [{ name: "sort", label: "Sort order", type: "text", default: "seeders" }],
      },
    });
    mock.createIndexer.mockResolvedValue({
      indexer: { id: "idx-site", name: "Public Archive", protocol: "site", baseUrl: "https://archive.example.com", enabled: true },
    });
    mock.testIndexer.mockResolvedValue({ ok: true });

    renderSetup();
    await heading("Downloads");
    fireEvent.click(await screen.findByRole("button", { name: "Site file (.yml)" }));
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept=".yml,.yaml"]')!;
    const siteFile = new File(["id: public-archive\nname: Public Archive\n"], "public-archive.yml", { type: "text/yaml" });
    Object.defineProperty(siteFile, "text", { value: async () => "id: public-archive\nname: Public Archive\n" });
    fireEvent.change(fileInput, { target: { files: [siteFile] } });

    await waitFor(() => expect(mock.readSiteFile).toHaveBeenCalledWith("id: public-archive\nname: Public Archive\n"));
    expect(await screen.findByDisplayValue("Public Archive")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save and test indexer" }));
    await waitFor(() => expect(mock.createIndexer).toHaveBeenCalledWith(expect.objectContaining({
      name: "Public Archive",
      protocol: "site",
      baseUrl: "https://archive.example.com",
      siteFile: "id: public-archive\nname: Public Archive\n",
      enabled: true,
    })));
    expect(await screen.findByText("Public Archive saved. Public Archive responded.")).toBeTruthy();
  });
});
