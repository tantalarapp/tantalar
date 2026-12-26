import { afterEach, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { useRematchStage } from "../src/shell/catalog-rematch";
import type { CatalogRematchStatus } from "../src/api";

afterEach(cleanup);

const base: CatalogRematchStatus = { state: "running", total: 10, checked: 2, matched: 1, errors: 0, stage: "metadata" };

function stage(status: Partial<CatalogRematchStatus>) {
  const now = Date.now();
  return renderHook(() => useRematchStage({ ...base, serverNow: now, retryAt: now + 39_000, ...status }, now, false)).result.current;
}

it("names the limit behind each metadata wait", () => {
  expect(stage({ waitReason: "budget" })).toBe("Tantalar request budget · Retrying in 39 s");
  expect(stage({ waitReason: "gateway" })).toBe("Metadata gateway limit · Retrying in 39 s");
  expect(stage({ waitReason: "tmdb" })).toBe("TMDB rate limit · Retrying in 39 s");
  expect(stage({ waitReason: "unknown" })).toBe("Provider limit, source unknown · Retrying in 39 s");
});

it("keeps the generic text when the server does not report a reason", () => {
  expect(stage({})).toBe("Metadata limit · Retrying in 39 s");
  expect(stage({ waitReason: "future" as CatalogRematchStatus["waitReason"] })).toBe("Metadata limit · Retrying in 39 s");
});
