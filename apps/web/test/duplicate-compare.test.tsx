import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../src/api";
import { DuplicateCompare } from "../src/shell/DuplicateCompare";

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DuplicateCompare", () => {
  it("describes top-level library files clearly instead of showing /", async () => {
    vi.spyOn(api, "previewDuplicateRemoval").mockResolvedValue({
      token: "tok-1",
      reason: "item",
      recycleBinDays: 14,
      keep: { fileId: "f1", path: "Signal Hill (2024) 2160p.mkv", quality: "2160p", sizeBytes: 4_000_000_000 },
      remove: { fileId: "f2", path: "Signal Hill (2024) 1080p.mkv", quality: "1080p", sizeBytes: 2_000_000_000 },
    } as Awaited<ReturnType<typeof api.previewDuplicateRemoval>>);

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MantineProvider env="test">
        <QueryClientProvider client={client}>
          <DuplicateCompare fileId="f2" onRecycled={vi.fn()} />
        </QueryClientProvider>
      </MantineProvider>,
    );

    expect(await screen.findByText("Both files are in the top folder of the library")).toBeTruthy();
    expect(screen.queryByText("Both files are in /")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Move to recycle bin" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Signal Hill (2024) 2160p.mkv stays in the top folder of the library.");
    expect(dialog.textContent).not.toContain("stays in /.");
  });
});
