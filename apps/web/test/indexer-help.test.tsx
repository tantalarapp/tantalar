import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api, type IndexerRecord } from "../src/api";
import { formatUpcomingTime } from "../src/date";
import { describeHelp, helpLinks, LIMITS_GUIDE_HREF } from "../src/shell/indexer-help";
import { IndexersPanel } from "../src/shell/OperationsViews";

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
type Allowance = NonNullable<IndexerRecord["allowance"]>;
const indexer = (id: string, allowance: Partial<Allowance> = {}, more: Partial<IndexerRecord> = {}): IndexerRecord => ({
  id, name: `${id} name`, protocol: "newznab", baseUrl: `https://${id}.example.invalid`, hasApiKey: true, priority: 1, enabled: true, categories: [], tags: [],
  searchModes: { interactive: true, automatic: true },
  limits: { maxSearchesPerWindow: 0, windowMs: 60_000, retentionDays: 0, checkNewUploads: true, spacingSeconds: 0, repeatHours: 24, recoveryMinutes: 60 },
  allowance: { remainingWindow: null, reason: null, recoverAt: null, ...allowance }, manualFrom: null, contact: { state: "ok", at: at(-3) }, ...more,
});
const facts = (record: IndexerRecord) => Object.fromEntries(describeHelp(record).facts.map(({ label, value }) => [label, value]));
const guide = { href: LIMITS_GUIDE_HREF, label: "Indexer limits in Tantalar", host: "docs.tantalar.app" };

it("gives the own cause, use, times and action of each indexer", () => {
  const end = at(40);
  const time = formatUpcomingTime(end);
  const provider = indexer("b", { remainingWindow: 3, reason: "provider", recoverAt: end }, { manualFrom: end, limits: { ...indexer("b").limits, maxSearchesPerWindow: 20 } });
  expect(describeHelp(provider)).toMatchObject({ cause: "The indexer accepts no more requests now, so Tantalar waits.", action: { kind: "activity" } });
  expect(facts(provider)).toMatchObject({ "Searches, past 60 seconds": "17 of 20 used", "Automatic searches": `From ${time}`, "Searches by hand": `From ${time}` });
  const both = { ...provider, allowance: { ...provider.allowance!, remainingWindow: 0 } };
  expect(describeHelp(both).cause).toContain("A limit saved here is reached too");
  expect(facts(both)["Automatic searches"]).toBe(`Not before ${time}`);

  const shared = indexer("c", { remainingWindow: 0, reason: "window", recoverAt: end }, { manualFrom: end });
  const limited = { ...shared, limits: { ...shared.limits, maxSearchesPerWindow: 5 } };
  expect(describeHelp(limited)).toMatchObject({ cause: "Tantalar paused searches. Account search limit reached (5/5 in 60 seconds). This is the limit saved here for your account at the indexer. Automatic searches and searches by hand share it.", action: { kind: "account" } });
  expect(facts(limited)).toMatchObject({ "Searches, past 60 seconds": "Limit of 5 reached", "Automatic searches": `From ${time}`, "Searches by hand": `From ${time}` });
});

it("does not invent a limit for an indexer without one", () => {
  const help = describeHelp(indexer("a"));
  expect(help).toMatchObject({ cause: "Automatic searches use this indexer now.", action: { kind: "account" } });
  expect(help.advice).toContain("Tantalar sets no limit of its own.");
  expect(help.facts.map(({ label }) => label)).toEqual(["Automatic searches", "Searches by hand"]);
});

it("keeps the grab limit apart from the search limits", () => {
  const end = at(40);
  const time = formatUpcomingTime(end);
  const limits = { ...indexer("a").limits, maxGrabsPerWindow: 25, grabWindowMs: 86_400_000 };
  const full = indexer("a", {}, { limits, grabs: { used: 25, remaining: 0, recoverAt: end, reason: "limit" } });
  expect(describeHelp(full)).toMatchObject({ cause: expect.stringContaining("Tantalar paused download requests (grabs). Account grab limit reached (25/25 in 24 hours). This is the limit saved here"), action: { kind: "account" } });
  expect(facts(full)).toMatchObject({ "Grabs, past 24 hours": "Limit of 25 reached", "Automatic searches": `From ${time}`, "Searches by hand": "Possible now" });

  // The row for automatic searches has the same time.
  expect(facts(full)).not.toHaveProperty("Next grab");

  const refused = indexer("a", {}, { limits, grabs: { used: 3, remaining: 22, recoverAt: end, reason: "provider" } });
  expect(describeHelp(refused).cause).toBe("The indexer accepts no more download requests (grabs) now, so Tantalar waits. Automatic searches wait too.");
  expect(facts(refused)).toMatchObject({ "Grabs, past 24 hours": "3 of 25 used" });

  // Two pauses: the one that ends last decides when automatic searches start.
  const both = indexer("a", { reason: "window", remainingWindow: 0, recoverAt: at(5) }, { limits, grabs: { used: 25, remaining: 0, recoverAt: end, reason: "limit" } });
  expect(facts(both)["Automatic searches"]).toBe(`From ${time}`);
  // A longer pause of searches does not hide the pause of grabs.
  const hidden = indexer("a", { reason: "window", remainingWindow: 0, recoverAt: at(300) }, { limits, grabs: { used: 3, remaining: 22, recoverAt: end, reason: "provider" } });
  expect(facts(hidden)).toMatchObject({ "Next grab": `From ${time}`, "Automatic searches": `From ${formatUpcomingTime(hidden.allowance!.recoverAt)}` });
  // Without a limit the count is still there. An older server sends no count.
  expect(facts(indexer("a", {}, { grabs: { used: 4, remaining: null, recoverAt: null, reason: null } }))["Grabs, past 24 hours"]).toBe("4");
  expect(facts(indexer("a"))).not.toHaveProperty("Grabs, past 24 hours");
});

it("does not state a value that it does not know", () => {
  expect(facts(indexer("a", { reason: "provider", recoverAt: null }))["Automatic searches"]).toBe("Paused, end not known");
  expect(facts(indexer("a", {}, { enabled: false }))).toMatchObject({ "Automatic searches": "Off", "Searches by hand": "Off" });
  expect(facts(indexer("a", { reason: "provider", recoverAt: at(-1) }))["Automatic searches"]).toBe("Possible now");
});

it("links to the saved guide of each indexer, and always to the guide of Tantalar", () => {
  expect(helpLinks(indexer("a", {}, { name: "Known brand", documentationUrl: "https://help.example/limits" }))).toEqual([
    { href: "https://help.example/limits", label: "Guide for this indexer", host: "help.example" }, guide]);
  expect(helpLinks(indexer("b"))).toEqual([guide]);
  expect(helpLinks(indexer("a", {}, { documentationUrl: LIMITS_GUIDE_HREF }))).toHaveLength(1);
  // Only the path of its feeds identifies the program. A name or a host does not.
  expect(helpLinks({ baseUrl: "http://127.0.0.1:9117/api/v2.0/indexers/all/results/torznab/" }).map(({ label }) => label)).toEqual(["Jackett guide", guide.label]);
  expect(helpLinks({ baseUrl: "https://jackett.example/api" })).toEqual([guide]);
  expect(helpLinks({ baseUrl: "not an address" })).toEqual([guide]);
});

it.each(["javascript:alert(1)", "http://help.example", "data:text/html,x", "https://user:word@help.example", "https://help.example/?apikey=1"])("never makes a link of %s", (documentationUrl) => {
  expect(helpLinks(indexer("a", {}, { documentationUrl }))).toEqual([guide]);
});

describe("the panel", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 14, 0) });
    Object.defineProperty(window, "matchMedia", { writable: true, value: vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(api, "indexers").mockImplementation(async () => ({ indexers: [
      indexer("a", { remainingWindow: 0, reason: "window", recoverAt: at(55) }, { documentationUrl: "https://help.example/limits" }),
      indexer("b", { reason: "provider", recoverAt: at(10) }, { protocol: "site", manualFrom: at(10) }),
    ] }));
    vi.spyOn(api, "indexerActivity").mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const button = (id: string) => screen.getByRole("button", { name: `Help for ${id} name` });
  // Without a layout, the panel seems to be scrolled out of view, so it is hidden here.
  const panel = (id: string) => [...document.querySelectorAll<HTMLElement>("[role=dialog].tantalar-indexer-help")].find((node) => node.querySelector("h3")?.textContent === `${id} name`) ?? null;
  async function mount() {
    render(<MantineProvider><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><IndexersPanel /></QueryClientProvider></MantineProvider>);
    await tick(50);
  }

  it("opens by mouse, stays while the mouse is in it, and closes after it leaves", async () => {
    await mount();
    fireEvent.pointerEnter(button("a"), { pointerType: "mouse" });
    await tick(500);
    expect(panel("a")).toBeTruthy();
    fireEvent.pointerLeave(button("a"), { pointerType: "mouse" });
    await tick(100);
    fireEvent.pointerEnter(panel("a")!, { pointerType: "mouse" });
    await tick(1_000);
    expect(panel("a")).toBeTruthy();
    fireEvent.pointerLeave(panel("a")!, { pointerType: "mouse" });
    await tick(1_000);
    expect(panel("a")).toBeNull();
  });

  it("stays open after a click and a refresh, shows one indexer at a time, and closes with Escape", async () => {
    await mount();
    fireEvent.click(button("a"));
    await tick(35_000);
    expect(within(panel("a")!).getByRole("link", { name: /Guide for this indexer/, hidden: true }).getAttribute("rel")).toBe("noopener noreferrer");
    fireEvent.click(button("b"));
    await tick(500);
    expect(panel("a")).toBeNull();
    expect(within(panel("b")!).getAllByRole("link", { hidden: true }).map((link) => link.getAttribute("href"))).toEqual([LIMITS_GUIDE_HREF]);
    act(() => within(panel("b")!).getByRole("link", { hidden: true }).focus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await tick(500);
    expect(panel("b")).toBeNull();
    expect(document.activeElement).toBe(button("b"));
  });

  it("opens the limit or the activity of its own indexer", async () => {
    await mount();
    fireEvent.click(button("b"));
    await tick(500);
    fireEvent.click(within(panel("b")!).getByRole("button", { name: "View activity", hidden: true }));
    await tick(500);
    expect(screen.getByRole("dialog", { name: "b name activity" })).toBeTruthy();
    fireEvent.click(button("a"));
    await tick(500);
    fireEvent.click(within(panel("a")!).getByRole("button", { name: "Change limits", hidden: true }));
    await tick(500);
    const form = within(screen.getByRole("form", { name: "Edit indexer" }));
    expect(form.getByRole("button", { name: "Account limits" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(form.getByRole("button", { name: "Advanced settings" }));
    await tick(500);
    expect(form.getByLabelText<HTMLInputElement>("Documentation address").value).toBe("https://help.example/limits");
  });
});
