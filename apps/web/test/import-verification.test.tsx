import { beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ImportVerificationSetting } from "../src/components/ImportVerificationSetting";
import { api } from "../src/api";

vi.mock("../src/api", () => ({ api: { importVerification: vi.fn(), saveImportVerification: vi.fn() } }));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));
const mock = vi.mocked(api);

function mount() {
  render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ImportVerificationSetting /></QueryClientProvider></MantineProvider>);
}

beforeEach(() => {
  cleanup(); vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});

it("explains the extra reads and saves the administrator's opt-in", async () => {
  mock.importVerification.mockResolvedValue({ strict: false });
  mock.saveImportVerification.mockResolvedValue({ strict: true });
  mount();
  const toggle = await screen.findByRole("switch", { name: /Read each copy back/ });
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  expect((toggle as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText(/another 50 GB of reads/)).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() => expect(mock.saveImportVerification).toHaveBeenCalledWith(true));
  await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
});

it("keeps the saved value when a save fails", async () => {
  mock.importVerification.mockResolvedValue({ strict: true });
  mock.saveImportVerification.mockRejectedValue(new Error("csrf required"));
  mount();
  const toggle = await screen.findByRole("switch", { name: /Read each copy back/ });
  await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
  fireEvent.click(toggle);
  await waitFor(() => expect(mock.saveImportVerification).toHaveBeenCalledWith(false));
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  expect((toggle as HTMLInputElement).checked).toBe(true);
});

it("offers a retry when the setting cannot load", async () => {
  mock.importVerification.mockRejectedValue(new Error("admin only"));
  mount();
  expect(await screen.findByText("Copy verification is unavailable")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(mock.importVerification).toHaveBeenCalledTimes(2));
});
