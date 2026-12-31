/** The saved API keys: status, test, rotation and revocation. All keys are invented. */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import type { ApiKeyRecord } from "../src/api";
import { ApiKeyManager } from "../src/components/ApiKeyManager";

const DAY = 24 * 60 * 60_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const key = (id: string, more: Partial<ApiKeyRecord> = {}): ApiKeyRecord => ({
  id, name: id, scopes: ["events.read"], createdAt: inDays(-30), revokedAt: null, expiresAt: null, ...more,
});

let keys: ApiKeyRecord[];
let calls: Array<{ method: string; path: string; body: unknown }>;
/** Return a response to replace the normal answer, or undefined to keep it. */
let intercept: (method: string, path: string) => Response | Promise<Response> | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const revokeOnServer = (id: string) => { keys = keys.map((item) => item.id === id ? { ...item, revokedAt: inDays(0) } : item); };
const sent = (method: string) => calls.filter((call) => call.method === method);

beforeAll(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn() }));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

beforeEach(() => {
  keys = [];
  calls = [];
  intercept = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Pick<ApiKeyRecord, "name" | "scopes" | "expiresAt"> : null;
    calls.push({ method, path, body });
    const replaced = await intercept(method, path);
    if (replaced) return replaced;
    if (method === "GET") return json({ keys });
    if (method === "POST") {
      const made = key(`new-${keys.length}`, { ...body, createdAt: inDays(0) });
      keys = [...keys, made];
      return json({ key: made, secret: "tantalar_invented_replacement" });
    }
    const id = path.split("/").at(-1)!;
    if (keys.find((item) => item.id === id)?.revokedAt !== null) return json({ error: "This API key does not exist or is already revoked." }, 404);
    revokeOnServer(id);
    return json({ revoked: true });
  }));
});

const show = async (props: ComponentProps<typeof ApiKeyManager> = {}) => {
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ApiKeyManager {...props} /></QueryClientProvider></MantineProvider>);
  await waitFor(() => expect(screen.queryByText("Loading keys…")).toBeNull());
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const startRotation = async (name: string) => {
  click(`Rotate ${name}`);
  click("Create replacement");
  await screen.findByTestId("replacement-secret");
};

describe("saved API keys", () => {
  it("shows each active key first, with its status, permissions and expiry", async () => {
    keys = [
      key("Dashboard", { scopes: ["queue.read", "queue.write"], expiresAt: inDays(200) }),
      key("Phone", { expiresAt: inDays(5) }),
      key("Old script", { expiresAt: inDays(-1) }),
      key("Lost laptop", { revokedAt: inDays(-2) }),
    ];
    await show();
    const active = within(screen.getByRole("list", { name: "API keys" })).getAllByRole("listitem").map((row) => row.textContent!);
    expect(active).toHaveLength(2);
    expect(active.find((row) => row.startsWith("Dashboard"))).toMatch(/Active.*Expires.*Read: Downloads · Write: Downloads queue\.read, queue\.write/);
    expect(active.find((row) => row.startsWith("Phone"))).toMatch(/Expires soon.*Read: Activity events\.read/);
    click("Show 2 revoked or expired keys");
    const past = screen.getByRole("list", { name: "Revoked or expired API keys" });
    expect(past.textContent).toMatch(/Old scriptExpired/);
    expect(past.textContent).toMatch(/Lost laptopRevoked/);
    expect(within(past).queryByRole("button")).toBeNull();
    // No test exists for a general API key.
    expect(screen.queryByRole("button", { name: "Test Phone" })).toBeNull();
  });

  it("revokes only after confirmation, and keeps the record", async () => {
    keys = [key("Phone")];
    await show();
    click("Revoke Phone");
    const dialog = within(await screen.findByRole("dialog", { name: "Revoke Phone?" }));
    expect(dialog.getByText(/loses access on its next request/)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(sent("DELETE")).toHaveLength(0);

    click("Revoke Phone");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
    expect(await screen.findByRole("button", { name: "Show 1 revoked or expired key" })).toBeTruthy();
    expect(sent("DELETE").map((call) => call.path)).toEqual(["/api/v1/api-keys/Phone"]);
    await waitFor(() => expect(document.activeElement?.className).toBe("tantalar-keys"));
  });

  it("says when a revocation failed and the key is still valid", async () => {
    keys = [key("Phone")];
    intercept = (method) => method === "DELETE" ? json({ error: "database is busy" }, 500) : undefined;
    await show();
    click("Revoke Phone");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not revoke the key");
    expect(button("Revoke Phone")).toBeTruthy();
  });

  it("accepts a revocation whose answer was lost", async () => {
    keys = [key("Phone")];
    intercept = (method) => {
      if (method !== "DELETE") return undefined;
      revokeOnServer("Phone");
      return Promise.reject(new TypeError("connection closed"));
    };
    await show();
    click("Revoke Phone");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
    expect(await screen.findByRole("button", { name: "Show 1 revoked or expired key" })).toBeTruthy();
  });
});

describe("rotation of an API key", () => {
  const phone = () => key("Phone", { scopes: ["events.read", "queue.write"], expiresAt: inDays(90) });

  it("copies the name, permissions and expiry, and keeps the original until the person confirms", async () => {
    const original = phone();
    keys = [original];
    const onReplacement = vi.fn();
    await show({ onReplacement });
    click("Rotate Phone");
    expect(sent("POST")).toHaveLength(0);
    click("Create replacement");
    expect((await screen.findByTestId("replacement-secret")).textContent).toBe("tantalar_invented_replacement");
    expect(sent("POST").map((call) => call.body)).toEqual([{ name: "Phone", scopes: original.scopes, expiresAt: original.expiresAt }]);
    expect(onReplacement).toHaveBeenLastCalledWith("tantalar_invented_replacement", true);
    expect(sent("DELETE")).toHaveLength(0);
    expect(button("Revoke original key").disabled).toBe(true);
    click("Revoke original key");
    expect(sent("DELETE")).toHaveLength(0);

    fireEvent.click(screen.getByLabelText(/The replacement is installed/));
    click("Revoke original key");
    await waitFor(() => expect(screen.queryByTestId("replacement-secret")).toBeNull());
    expect(sent("DELETE").map((call) => call.path)).toEqual(["/api/v1/api-keys/Phone"]);
    expect(document.body.textContent).not.toContain("tantalar_invented_replacement");
    expect(onReplacement).toHaveBeenLastCalledWith("tantalar_invented_replacement", false);
    expect(keys.find((item) => item.id !== "Phone")?.revokedAt).toBeNull();
  });

  it("creates one replacement for a double click", async () => {
    keys = [phone()];
    await show();
    click("Rotate Phone");
    const create = button("Create replacement");
    fireEvent.click(create);
    fireEvent.click(create);
    await screen.findByTestId("replacement-secret");
    expect(sent("POST")).toHaveLength(1);
  });

  it("keeps both keys and drops the value when the panel closes early", async () => {
    keys = [phone()];
    await show();
    await startRotation("Phone");
    click("Keep both and close");
    expect(screen.queryByTestId("replacement-secret")).toBeNull();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Revoke Phone" })).toHaveLength(2));
    expect(sent("DELETE")).toHaveLength(0);
  });

  it("does not make a replacement for a key that was revoked elsewhere", async () => {
    keys = [phone()];
    await show();
    click("Rotate Phone");
    revokeOnServer("Phone");
    click("Create replacement");
    await waitFor(() => expect(sent("GET").length).toBeGreaterThan(1));
    await screen.findByRole("button", { name: "Show 1 revoked or expired key" });
    expect(sent("POST")).toHaveLength(0);
  });

  it("does not revoke the original when the replacement is no longer valid", async () => {
    keys = [phone()];
    await show();
    await startRotation("Phone");
    revokeOnServer(keys.at(-1)!.id);
    fireEvent.click(screen.getByLabelText(/The replacement is installed/));
    click("Revoke original key");
    expect((await screen.findByRole("alert")).textContent).toContain("The original key was not revoked: The replacement is no longer active.");
    expect(sent("DELETE")).toHaveLength(0);
    expect(screen.getByTestId("replacement-secret")).toBeTruthy();
  });

  it("keeps the new value on the page when the original key ends elsewhere or the list fails", async () => {
    keys = [phone(), key("Tablet")];
    await show();
    await startRotation("Phone");
    revokeOnServer("Phone");
    click("Revoke Tablet");
    fireEvent.click(await screen.findByRole("button", { name: "Revoke key" }));
    await screen.findByRole("button", { name: "Show 1 revoked or expired key" });
    expect(screen.getByTestId("replacement-secret")).toBeTruthy();

    intercept = (method) => method === "GET" ? json({ error: "list unavailable" }, 500) : undefined;
    fireEvent.click(screen.getByLabelText(/The replacement is installed/));
    click("Revoke original key");
    expect(await screen.findByText(/The original key was not revoked/)).toBeTruthy();
    expect(screen.getByTestId("replacement-secret")).toBeTruthy();
    expect(sent("DELETE")).toHaveLength(1);
  });

  it("does not speak of a lost key when the check before the creation failed", async () => {
    keys = [phone()];
    await show();
    intercept = (method) => method === "GET" ? json({ error: "list unavailable" }, 500) : undefined;
    click("Rotate Phone");
    click("Create replacement");
    await waitFor(() => expect(screen.getByRole("group", { name: "Rotate Phone" }).textContent).toContain("list unavailable"));
    expect(document.body.textContent).not.toContain("its value is lost");
    expect(sent("POST")).toHaveLength(0);
  });

  it.each([
    ["warns about a key with a lost value when the answer did not arrive", 500, true],
    ["does not warn when the server refused the request", 400, false],
  ])("%s", async (_name, status, warns) => {
    keys = [phone()];
    intercept = (method) => method === "POST" ? json({ error: "not created" }, status) : undefined;
    await show();
    click("Rotate Phone");
    click("Create replacement");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent!.includes("its value is lost")).toBe(warns);
    expect(sent("DELETE")).toHaveLength(0);
    await waitFor(() => expect(button("Create replacement").disabled).toBe(false));
  });
});

describe("test of an API key", () => {
  it("tests the pasted value against the selected key, and tests a replacement without a paste", async () => {
    keys = [key("Phone")];
    const onTest = vi.fn(async (secret: string) => secret === "tantalar_wrong" ? { ok: false, message: "Different key." } : { ok: true, message: "Connected." });
    await show({ onTest });
    click("Test Phone");
    fireEvent.change(screen.getByLabelText("Key value"), { target: { value: " tantalar_wrong " } });
    click("Run test");
    expect((await screen.findByRole("alert")).textContent).toBe("Different key.");
    expect(onTest).toHaveBeenLastCalledWith("tantalar_wrong", "Phone");

    await startRotation("Phone");
    click("Test replacement");
    expect(await screen.findByText("Connected.")).toBeTruthy();
    expect(onTest).toHaveBeenLastCalledWith("tantalar_invented_replacement", "new-1");
  });

  it("does not show a late result for a value that changed in the meantime", async () => {
    keys = [key("Phone")];
    let answer: (outcome: { ok: boolean; message: string }) => void = () => undefined;
    await show({ onTest: () => new Promise((resolve) => { answer = resolve; }) });
    click("Test Phone");
    fireEvent.change(screen.getByLabelText("Key value"), { target: { value: "tantalar_first" } });
    click("Run test");
    fireEvent.change(screen.getByLabelText("Key value"), { target: { value: "tantalar_second" } });
    answer({ ok: true, message: "Connected." });
    await waitFor(() => expect(button("Run test").disabled).toBe(false));
    expect(screen.queryByText("Connected.")).toBeNull();
  });

  it("explains why a test cannot run", async () => {
    keys = [key("Phone")];
    await show({ onTest: vi.fn(), testBlocked: "The server is off." });
    expect(button("Test Phone").disabled).toBe(true);
    expect(screen.getByText("The server is off.")).toBeTruthy();
    expect(button("Rotate Phone").disabled).toBe(false);
  });
});

describe("a long list of API keys", () => {
  it("finds a permission by its visible name and labels unfamiliar permissions", async () => {
    keys = [key("Player", { scopes: ["serving.read"] }), key("Custom", { scopes: ["future.scope"] }),
      ...Array.from({ length: 8 }, (_, index) => key(`Client ${index}`, { scopes: ["events.read"] }))];
    await show();
    const search = screen.getByRole("searchbox", { name: "Search API keys" });
    fireEvent.change(search, { target: { value: "playback" } });
    expect(screen.getByText("Player")).toBeTruthy();
    expect(screen.getByText("1 key")).toBeTruthy();
    fireEvent.change(search, { target: { value: "future.scope" } });
    expect(screen.getByText("Custom").closest("li")!.textContent).toContain("Other permissions future.scope");
  });

  it("has a search and pages, and keeps the key in rotation visible", async () => {
    keys = Array.from({ length: 20 }, (_, index) => key(`Client ${String(index).padStart(2, "0")}`, { createdAt: inDays(-index - 1) }));
    await show();
    const rows = () => within(screen.getByRole("list", { name: "API keys" })).getAllByRole("listitem").map((row) => row.textContent!);
    expect(rows()).toHaveLength(8);
    await startRotation("Client 00");
    click("Next page");
    expect(screen.getByTestId("replacement-secret")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search API keys" }), { target: { value: "client 17" } });
    expect(rows().some((row) => row.startsWith("Client 17"))).toBe(true);
    expect(screen.getByTestId("replacement-secret")).toBeTruthy();
    expect(screen.getByText("1 key")).toBeTruthy();
  });
});
