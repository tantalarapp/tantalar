// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusIndicator, StatusMark, type StatusTone } from "../src/components/StatusIndicator";
import { BUILT_IN_THEMES, contrastRatio, DEFAULT_TOKENS, LIGHT_TOKENS, type TokenMap } from "../src/theme/tokens";

afterEach(cleanup);

const TONES: readonly StatusTone[] = ["success", "warning", "danger", "active", "info", "neutral", "unknown"];
const css = readFileSync(join(import.meta.dirname, "../src/components/status-indicator.css"), "utf8");

describe("status indicator", () => {
  it("gives each tone its own glyph and hides the glyph from a screen reader", () => {
    render(<>{TONES.map(tone => <StatusIndicator key={tone} tone={tone} data-testid={tone}>Label</StatusIndicator>)}</>);
    const shapes = TONES.map(tone => {
      const status = screen.getByTestId(tone);
      expect(status.textContent).toBe("Label");
      const mark = status.querySelector(".tantalar-status__mark")!;
      expect(mark.getAttribute("aria-hidden")).toBe("true");
      return [...mark.querySelectorAll("path")].map(path => path.getAttribute("d")).join();
    });
    expect(new Set(shapes).size).toBe(TONES.length);
  });

  it("keeps the class of the caller", () => {
    const { container } = render(<><StatusIndicator tone="active" className="place">Scanning</StatusIndicator><StatusMark tone="danger" /></>);
    expect(container.firstElementChild!.className).toBe("tantalar-status place");
    expect(container.lastElementChild!.getAttribute("data-tone")).toBe("danger");
  });
});

/** The step that the style sheet adds to a token on a dark theme. */
function lift(tone: string, token: string): string {
  const step = new RegExp(`"dark"\\] \\.tantalar-status__mark\\[data-tone="${tone}"\\] \\{ --status-fill: rgb\\(from var\\([^)]*\\) (.*)\\); \\}`).exec(css)![1]!;
  const add = ["r", "g", "b"].map(channel => Number(new RegExp(`calc\\(${channel} \\+ (\\d+)\\)`).exec(step)?.[1] ?? 0));
  return `#${add.map((value, index) => Math.min(255, parseInt(token.slice(1 + index * 2, 3 + index * 2), 16) + value).toString(16).padStart(2, "0")).join("")}`;
}

describe("status colours", () => {
  it("gives the chosen fills in the default dark theme", () => {
    expect(["success", "warning", "danger"].map(tone => lift(tone, DEFAULT_TOKENS[`color-${tone}`]!))).toEqual(["#62dfaa", "#ffca78", "#ff8d93"]);
  });

  const themes: Array<[string, "dark" | "light", TokenMap]> = [
    ["default dark", "dark", DEFAULT_TOKENS], ["default light", "light", { ...DEFAULT_TOKENS, ...LIGHT_TOKENS }],
    ...BUILT_IN_THEMES.map((theme): [string, "dark" | "light", TokenMap] => [theme.name, theme.scheme, { ...DEFAULT_TOKENS, ...(theme.scheme === "light" ? LIGHT_TOKENS : {}), ...theme.tokens }]),
  ];
  it.each(themes)("keeps each circle and its glyph clear in %s", (_name, scheme, tokens) => {
    const fills = ["success", "warning", "danger"].map(tone => scheme === "dark" ? lift(tone, tokens[`color-${tone}`]!) : tokens[`color-${tone}`]!);
    for (const fill of [...fills, tokens["color-text-dimmed"]!, tokens["color-primary"]!]) {
      for (const surface of ["color-bg", "color-surface", "color-surface-raised"]) expect(contrastRatio(fill, tokens[surface]!)).toBeGreaterThanOrEqual(3);
    }
    expect(contrastRatio(tokens["color-primary"]!, tokens["color-primary-contrast"]!)).toBeGreaterThanOrEqual(3);
  });
});
