import React, { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const findInLibrary = vi.hoisted(() => vi.fn());
vi.mock("../src/api", () => ({ api: { findInLibrary } }));
import { MediaSearch } from "../src/media/MediaSearch";

const compact = { matches: false };
beforeAll(() => {
  Object.defineProperty(window, "matchMedia", { writable: true, value: (query: string) => ({
    matches: query.includes("max-width") && compact.matches, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  }) });
});

const film = { fileId: "f1", itemKey: "m1", kind: "movie", libraryId: "films", title: "Doctor Strange", year: 2016, metadataSnapshot: { runtimeMinutes: 115 } };
const show = { fileId: "f2", itemKey: "s1:S01E01", kind: "series", libraryId: "tv", title: "Doctor Who", episodeCount: 12 };
const answer = { items: [film, show], total: 2, people: [{ name: "Doc Brown", fileId: "f1", titles: 1 }], peopleFirst: false };

function mount(strict = false) {
  const client = new QueryClient();
  render(<MantineProvider env="test"><QueryClientProvider client={client}>{strict ? <StrictMode><MediaSearch /></StrictMode> : <MediaSearch />}</QueryClientProvider></MantineProvider>);
}
const field = () => screen.getByRole("combobox") as HTMLInputElement;
const type = (value: string) => fireEvent.change(field(), { target: { value } });

beforeEach(() => { compact.matches = false; window.location.hash = "#/home"; findInLibrary.mockResolvedValue(answer); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("lists titles and people, and the arrows and Enter open the chosen one", async () => {
  mount();
  fireEvent.keyDown(window, { key: "/" });
  expect(document.activeElement).toBe(field());
  type("doc");
  expect(await screen.findByText("Movie · 2016 · 115 min")).toBeTruthy();
  expect(screen.getByText("Series · 12 episodes")).toBeTruthy();
  expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(field(), { key: "ArrowDown" });
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(window.location.hash).toBe("#/title/f2");
  expect(field().value).toBe("");
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("opens the page of a person", async () => {
  mount();
  type("doc");
  fireEvent.click(await screen.findByText("Doc Brown"));
  expect(window.location.hash).toBe("#/people/Doc%20Brown");
});

it("waits for the answer to the full text when Enter comes first", async () => {
  mount();
  type("doc");
  await screen.findByText("Doctor Strange");
  let send!: (value: unknown) => void;
  findInLibrary.mockReturnValue(new Promise(resolve => { send = resolve; }));
  type("doctor who");
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(window.location.hash).toBe("#/home");
  await waitFor(() => expect(findInLibrary).toHaveBeenLastCalledWith("doctor who", expect.anything()));
  await act(async () => send({ items: [show], total: 1, people: [] }));
  await waitFor(() => expect(window.location.hash).toBe("#/title/f2"));
});

it("says when nothing matches, and offers a second try after a failure", async () => {
  findInLibrary.mockResolvedValueOnce({ items: [], total: 0, people: [] });
  mount();
  type("zzz");
  expect(screen.queryByText(/Nothing in your library/)).toBeNull();
  expect(await screen.findByText("Nothing in your library matches “zzz”.")).toBeTruthy();
  findInLibrary.mockRejectedValueOnce(new Error("down"));
  type("doc");
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Doctor Strange")).toBeTruthy();
});

it("does not start a new search with the results of an old one, and closes when Tab leaves", async () => {
  mount();
  type("doc");
  await screen.findByText("Doctor Strange");
  type("");
  findInLibrary.mockReturnValue(new Promise(() => {}));
  type("war");
  expect(screen.queryByText("Doctor Strange")).toBeNull();
  await waitFor(() => expect(findInLibrary).toHaveBeenLastCalledWith("war", expect.anything()));
  expect(screen.queryByText("Doctor Strange")).toBeNull();
  expect(screen.getAllByText("Searching…").length).toBeGreaterThan(0);
  const outside = document.body.appendChild(document.createElement("button"));
  fireEvent.blur(field(), { relatedTarget: outside });
  expect(screen.queryByTestId("media-search-panel")).toBeNull();
  outside.remove();
});

it("puts the person on top when the server says so, and Enter opens that person", async () => {
  findInLibrary.mockResolvedValue({ ...answer, peopleFirst: true });
  mount();
  type("doc brown");
  await screen.findByText("Doc Brown");
  expect(screen.getAllByRole("option").map(option => option.getAttribute("data-testid"))).toEqual(["media-search-person", "media-search-title", "media-search-title"]);
  expect(screen.getAllByRole("option")[0]!.getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(window.location.hash).toBe("#/people/Doc%20Brown");
});

it("stops pictures that still load when the text changes, and removes a list that is too old", async () => {
  mount();
  type("doc");
  await screen.findByText("Doctor Strange");
  const portrait = document.querySelector<HTMLImageElement>("[data-testid=media-search-person] img")!;
  Object.defineProperty(portrait, "complete", { value: false });
  findInLibrary.mockReturnValue(new Promise(() => {}));
  type("doctor");
  expect(portrait.isConnected).toBe(false);
  expect(portrait.hasAttribute("src")).toBe(false);
  expect(screen.getByText("Doctor Strange")).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("Doctor Strange")).toBeNull());
  expect(screen.getAllByText("Searching…").length).toBeGreaterThan(0);
});

it("keeps the pictures of new results in StrictMode", async () => {
  const complete = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
  findInLibrary.mockResolvedValue({ ...answer, items: [{ ...film, artworkUrl: "/poster.jpg" }] });
  mount(true);
  type("doc");
  await screen.findByText("Doctor Strange");
  const pictures = [...document.querySelectorAll("[role=option] img")];
  expect(pictures.map(picture => picture.getAttribute("src"))).toEqual(["/poster.jpg", expect.stringContaining("/headshot?name=Doc%20Brown")]);
  complete.mockRestore();
});

it("does not bring an old list back when more letters follow a slow answer", async () => {
  mount();
  type("doc");
  await screen.findByText("Doctor Strange");
  findInLibrary.mockReturnValue(new Promise(() => {}));
  type("doct");
  await waitFor(() => expect(screen.queryByText("Doctor Strange")).toBeNull());
  type("docto");
  expect(screen.queryByText("Doctor Strange")).toBeNull();
});

it("opens from a button on a phone, and Cancel closes it", async () => {
  compact.matches = true;
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Search movies, series and people" }));
  expect(document.activeElement).toBe(field());
  expect(field().placeholder).toBe("Titles and people");
  type("doc");
  await screen.findByText("Doctor Strange");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("combobox")).toBeNull();
});
