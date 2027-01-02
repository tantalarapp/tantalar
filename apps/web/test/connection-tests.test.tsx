/** Connection tests in setup and in the news server editor: progress, a lasting result and safe failure text. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SetupDownloads, type DownloadMode } from "../src/pages/setup/SetupDownloads";
import { AcquisitionControl } from "../src/shell/OperationsViews";
import { api } from "../src/api";
import { indexerTestFailure, usenetTestFailure } from "../src/connection-test";

vi.mock("../src/api", async (original) => ({
  ...await original<typeof import("../src/api")>(),
  api: {
    usenetConfiguration: vi.fn(), configureUsenet: vi.fn(), testUsenetServer: vi.fn(), torrentStatus: vi.fn(), configureTorrent: vi.fn(),
    indexers: vi.fn(), createIndexer: vi.fn(), readSiteFile: vi.fn(), testIndexer: vi.fn(), plugins: vi.fn(), vpnStatus: vi.fn(),
  },
}));
const mock = vi.mocked(api) as unknown as Record<string, ReturnType<typeof vi.fn>>;

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const usenet = (servers: object[] = []) => ({ ready: true, servers, downloadRoots: ["/media/downloads"], limitations: { starttls: false, par2: true, archives: true } });
const saved = { id: "primary", name: "Primary", host: "news.example.test", port: 563, tls: "implicit", username: "reader", priority: 0, connections: 4, hasPassword: true, passwordSource: "stored" };
const indexer = (id: string, name: string) => ({ id, name, protocol: "newznab", baseUrl: `https://${id}.example.test`, enabled: true });
const button = (scope: ReturnType<typeof within>, name: string) => scope.getByRole("button", { name }) as HTMLButtonElement;
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
  cleanup();
  for (const fn of Object.values(mock)) fn.mockReset();
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  mock.usenetConfiguration!.mockResolvedValue(usenet());
  mock.torrentStatus!.mockResolvedValue({ downloadRootsConfigured: 1 });
  mock.indexers!.mockResolvedValue({ indexers: [] });
  mock.plugins!.mockResolvedValue({ plugins: [{ manifest: { id: "dev.tantalar.plugin.usenet-native", version: "0.1.0", provides: [] }, state: "healthy", restartCount: 0 }] });
});

describe("setup news server test", () => {
  const open = async () => {
    render(<MantineProvider><QueryClientProvider client={client()}><SetupDownloads mode="usenet" onModeChange={vi.fn()} disabled={false} /></QueryClientProvider></MantineProvider>);
    const section = within(await screen.findByRole("region", { name: "Download files" }));
    fireEvent.change(section.getByLabelText(/^News server/), { target: { value: "news.example.test" } });
    fireEvent.change(section.getByLabelText(/^Username/), { target: { value: "reader" } });
    fireEvent.change(section.getByLabelText(/^Password/), { target: { value: "fixture-pass" } });
    return section;
  };

  it("shows progress on the test button only, and then a lasting success", async () => {
    const reply = deferred<object>();
    mock.testUsenetServer!.mockReturnValue(reply.promise);
    const section = await open();
    fireEvent.click(button(section, "Test connection"));
    expect(section.getByRole("status").textContent).toBe("Testing connection to news.example.test:563…");
    expect(button(section, "Test connection").getAttribute("data-loading")).toBe("true");
    expect(button(section, "Save provider").getAttribute("data-loading")).toBeNull();
    fireEvent.click(button(section, "Test connection"));
    expect(mock.testUsenetServer).toHaveBeenCalledTimes(1);
    await act(async () => { reply.resolve({ ok: true, server: {} }); });
    expect(section.getByRole("status").textContent).toBe("Connected to news.example.test:563. Save the provider to use it.");
    expect(button(section, "Test connection").disabled).toBe(false);
  });

  it("clears the result on an edit and ignores the reply for the old values", async () => {
    const late = deferred<object>();
    mock.testUsenetServer!.mockReturnValue(late.promise);
    const section = await open();
    fireEvent.click(button(section, "Test connection"));
    fireEvent.change(section.getByLabelText(/^News server/), { target: { value: "news2.example.test" } });
    expect(section.getByRole("status").textContent).toBe("");
    await act(async () => { late.resolve({ ok: true, server: {} }); });
    expect(section.queryByText(/Connected to/)).toBeNull();
  });

  it("reports a failure as an alert without the raw service text", async () => {
    mock.testUsenetServer!.mockRejectedValue(new Error("NNTP authentication failed (481): credentials rejected"));
    const section = await open();
    fireEvent.click(button(section, "Test connection"));
    const alert = await section.findByRole("alert");
    expect(alert.textContent).toContain("Check the username and password");
    expect(alert.textContent).not.toMatch(/NNTP|481/);
  });

  it("does not report success for a reply without ok", async () => {
    mock.testUsenetServer!.mockResolvedValue({});
    const section = await open();
    fireEvent.click(button(section, "Test connection"));
    expect((await section.findByRole("alert")).textContent).toContain("unexpected reply");
  });

  it("locks the fields during a save", async () => {
    const save = deferred<object>();
    mock.configureUsenet!.mockReturnValue(save.promise);
    const section = await open();
    fireEvent.click(button(section, "Save provider"));
    expect(section.getByRole("status").textContent).toBe("Saving provider…");
    expect(section.getByLabelText(/^News server/).closest("fieldset")!.disabled).toBe(true);
    await act(async () => { save.reject(new Error("Another Usenet server save is in progress. Try again when it finishes.")); });
    expect(section.getByRole("alert").textContent).toContain("Another Usenet server save is in progress.");
  });
});

describe("setup indexer test", () => {
  const view = (mode: DownloadMode, queries: QueryClient) => <MantineProvider><QueryClientProvider client={queries}><SetupDownloads mode={mode} onModeChange={vi.fn()} disabled={false} /></QueryClientProvider></MantineProvider>;
  const open = async () => {
    const queries = client();
    const page = render(view("usenet", queries));
    const section = within(await screen.findByRole("region", { name: "Search for releases" }));
    return { section, show: (mode: DownloadMode) => page.rerender(view(mode, queries)) };
  };
  const row = (name: string) => within(screen.getByText(name).closest("li")!);

  it("keeps each result under its own indexer", async () => {
    mock.indexers!.mockResolvedValue({ indexers: [indexer("one", "First"), indexer("two", "Second")] });
    const reply = deferred<object>();
    mock.testIndexer!.mockReturnValueOnce(reply.promise).mockResolvedValueOnce({ ok: false, code: "auth_failed", detail: "provider rejected the configured api key" });
    const { section } = await open();
    fireEvent.click(await section.findByRole("button", { name: "Test First" }));
    expect(row("First").getByRole("status").textContent).toBe("Testing First…");
    expect(button(section, "Test Second").disabled).toBe(true);
    await act(async () => { reply.resolve({ ok: true, detail: "caps fetched" }); });
    expect(row("First").getByRole("status").textContent).toBe("First responded.");
    fireEvent.click(button(section, "Test Second"));
    expect((await row("Second").findByRole("alert")).textContent).toContain("Second did not accept the API key.");
    expect(row("First").getByRole("status").textContent).toBe("First responded.");
  });

  it("explains an automatic pause and does not call it a connection failure", async () => {
    mock.indexers!.mockResolvedValue({ indexers: [indexer("one", "First")] });
    mock.testIndexer!.mockResolvedValue({ ok: false, code: "unavailable", detail: "First: provider request limit, paused until 2999-01-02T10:00:00.000Z" });
    const { section } = await open();
    fireEvent.click(await section.findByRole("button", { name: "Test First" }));
    const text = (await row("First").findByRole("alert")).textContent!;
    expect(text).toContain("Tantalar paused it until");
    expect(text).toContain("starts again automatically");
    expect(text).not.toMatch(/2999-01-02T|did not respond|provider/);
  });

  it("says that a new indexer was saved when its first test does not finish", async () => {
    mock.createIndexer!.mockResolvedValue({ indexer: indexer("new", "New one") });
    mock.testIndexer!.mockRejectedValue(Object.assign(new Error("socket hang up"), { status: 500 }));
    const { section } = await open();
    fireEvent.change(await section.findByLabelText(/^Indexer name/), { target: { value: "New one" } });
    fireEvent.change(section.getByLabelText(/^Indexer URL/), { target: { value: "https://new.example.test" } });
    mock.indexers!.mockResolvedValue({ indexers: [indexer("new", "New one")] });
    fireEvent.click(button(section, "Save and test indexer"));
    const alert = await section.findByRole("alert");
    expect(alert.textContent).toMatch(/^New one saved\. /);
    expect(alert.textContent).not.toContain("socket hang up");
  });

  it("does not carry a result to the other download type", async () => {
    mock.indexers!.mockResolvedValue({ indexers: [indexer("one", "First")] });
    const late = deferred<object>();
    mock.testIndexer!.mockReturnValue(late.promise);
    const { section, show } = await open();
    fireEvent.click(await section.findByRole("button", { name: "Test First" }));
    show("torrent");
    await act(async () => { late.resolve({ ok: true }); });
    expect(await screen.findByRole("button", { name: "Save and test indexer" })).toBeTruthy();
    expect(screen.queryByText(/First responded/)).toBeNull();
  });
});

describe("news server editor test", () => {
  const open = async () => {
    const queries = client();
    render(<MantineProvider><QueryClientProvider client={queries}><AcquisitionControl adminId="admin-1" activeSection="usenet" /></QueryClientProvider></MantineProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Primary" }));
    return { pane: within(await screen.findByRole("dialog", { name: "Edit Primary" })), queries };
  };
  beforeEach(() => { mock.usenetConfiguration!.mockResolvedValue(usenet([saved])); });

  it("uses a status for progress and an alert for a safe failure", async () => {
    const reply = deferred<object>();
    mock.testUsenetServer!.mockReturnValue(reply.promise);
    const { pane } = await open();
    fireEvent.click(button(pane, "Test connection"));
    expect(pane.getByRole("status").textContent).toBe("Testing connection to news.example.test:563…");
    await act(async () => { reply.reject(new Error("kill switch: tunnel wg-1 health=down")); });
    expect(pane.getByRole("alert").textContent).toContain("The VPN is not connected");
    expect(pane.getByRole("alert").textContent).not.toMatch(/kill switch|wg-1/);
    expect(pane.getByRole("status").textContent).toBe("");
  });

  it("names the missing fields and sends no test", async () => {
    const { pane } = await open();
    fireEvent.change(pane.getByLabelText(/^Host/), { target: { value: "" } });
    fireEvent.click(button(pane, "Test connection"));
    expect(mock.testUsenetServer).not.toHaveBeenCalled();
    expect(pane.getByRole("alert").textContent).toBe("Complete the required fields, then test again.");
  });

  it("explains in the editor why test and save are off after a failed refresh", async () => {
    const { pane, queries } = await open();
    mock.usenetConfiguration!.mockRejectedValue(new Error("offline"));
    await act(async () => { await queries.refetchQueries({ queryKey: ["admin", "usenet-configuration"] }); });
    await waitFor(() => expect(button(pane, "Test connection").disabled).toBe(true));
    expect(pane.getByText(/Test and save are off until the server list loads/)).toBeTruthy();
    mock.usenetConfiguration!.mockResolvedValue(usenet([saved]));
    fireEvent.click(button(pane, "Load again"));
    await waitFor(() => expect(button(pane, "Test connection").disabled).toBe(false));
  });
});

describe("failure text", () => {
  it.each([
    ["NNTP authentication failed (502): connection limit reached", /connection limit/],
    ["NNTP authentication failed (502): account download limit reached", /download limit/],
    ["NNTP authentication failed (482): account inactive", /account is not active/],
    ["NNTP authentication failed (481): access rejected", /username and password/],
    ["NNTP password is not configured", /password/],
    ["Choose one password source.", /Choose one password option/],
    ["secret environment reference is not available for server Primary", /environment variable/],
    ["NNTP TLS certificate validation failed", /certificate/],
    ["NNTP TLS connection timed out", /in time/],
    ["NNTP TLS connection failed", /TLS port/],
    ["NNTP server rejected the connection (400)", /refused/],
    ["Save the server to remove its password.", /^Save the server to remove its password\.$/],
    ["The temporary test password could not be removed. Check the server secret store.", /temporary test password/],
    ["ECONNRESET at 192.0.2.4", /^Could not connect\. Check the host/],
  ])("turns %s into an action", (raw, expected) => {
    const text = usenetTestFailure(new Error(raw));
    expect(text).toMatch(expected);
    expect(text).not.toMatch(/NNTP|\(\d{3}\)|ECONNRESET|192\.0\.2\.4/);
  });

  it.each([
    ["unavailable", "provider reported rate limiting (HTTP 429)", /request limit/],
    ["unavailable", "First is waiting until 2999-01-02T10:00:00.000Z between requests", /Test again after/],
    ["parse_error", "caps response had no categories or search functions", /not as an indexer/],
    ["unavailable", "provider unavailable (HTTP 503)", /problem at its end/],
    ["unavailable", "the site asks for a browser check, which Tantalar cannot pass", /browser check/],
    ["unavailable", "This indexer changed or was removed during the test. Test it again.", /changed or was removed/],
    ["unavailable", "getaddrinfo ENOTFOUND one.example.test", /did not respond/],
  ])("turns the indexer reply %s: %s into an action", (code, detail, expected) => {
    const text = indexerTestFailure("First", { code, detail });
    expect(text).toMatch(expected);
    expect(text).not.toMatch(/HTTP|caps|ENOTFOUND|2999-01-02T/);
  });

  it("tells a missing address apart from no answer", () => {
    const failure = (detail: string, draft = false) => indexerTestFailure("First", { code: "unavailable", detail }, draft);
    expect(failure("provider returned HTTP 404")).toBe("First answered, but there is no indexer at this address (HTTP 404). Check the address, then test again.");
    expect(failure("provider returned HTTP 302")).toMatch(/answered with an error \(HTTP 302\)/);
    expect(failure("The indexer did not answer within 10 seconds.")).toMatch(/did not respond/);
    expect(failure("provider reported rate limiting (HTTP 429)", true)).toBe("First reached its request limit. Test again later.");
  });
});
