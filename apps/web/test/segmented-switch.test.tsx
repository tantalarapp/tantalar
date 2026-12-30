import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { SegmentedButtonGroup, SegmentedSwitch } from "../src/components/SegmentedSwitch";

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(cleanup);

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe("SegmentedSwitch", () => {
  it("renders a shared segmented radio group without item borders", () => {
    const onChange = vi.fn();
    const { container } = render(
      <MantineProvider>
        <SegmentedSwitch
          aria-label="Chart period"
          value="7"
          onChange={onChange}
          data={[
            { value: "live", label: "Live" },
            { value: "7", label: "7 days" },
            { value: "30", label: "30 days" },
          ]}
        />
      </MantineProvider>,
    );

    const root = container.querySelector(".tantalar-segmented");
    expect(root).not.toBeNull();
    expect(root?.hasAttribute("data-with-items-borders")).toBe(false);
    expect(screen.getByRole("radiogroup", { name: "Chart period" })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    expect(onChange).toHaveBeenCalledWith("30");
  });

  it("renders SegmentedButtonGroup with pressed state and shared classes", () => {
    const onChange = vi.fn();
    const { container } = render(
      <MantineProvider>
        <SegmentedButtonGroup
          aria-label="Layout"
          value="list"
          onChange={onChange}
          options={[
            { value: "details", label: "Details", ariaLabel: "Details layout", content: "Details" },
            { value: "list", label: "List", ariaLabel: "List layout", content: "List" },
          ]}
        />
      </MantineProvider>,
    );

    expect(container.querySelector(".tantalar-segmented-group")).not.toBeNull();
    expect(screen.getByRole("button", { name: "List layout" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Details layout" }).getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Details layout" }));
    expect(onChange).toHaveBeenCalledWith("details");
  });

  it("is the only source module that imports Mantine SegmentedControl directly", () => {
    const srcRoot = join(import.meta.dirname, "../src");
    const offenders = listSourceFiles(srcRoot)
      .filter((file) => relative(srcRoot, file) !== "components/SegmentedSwitch.tsx")
      .filter((file) => /\bSegmentedControl\b/.test(readFileSync(file, "utf8")))
      .map((file) => relative(srcRoot, file));

    expect(offenders).toEqual([]);
  });
});
