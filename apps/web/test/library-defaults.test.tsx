import { beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LIBRARY_DEFAULTS_KEY, LibraryDefaultsSetting } from "../src/components/LibraryDefaultsSetting";
import { api, type DestinationChoice } from "../src/api";

vi.mock("../src/api", () => ({ api: { libraryDefaults: vi.fn(), saveLibraryDefaults: vi.fn() } }));
vi.mock("../src/notifications", () => ({ show: vi.fn() }));
const mock = vi.mocked(api);

const movies = (over: Partial<DestinationChoice> = {}): DestinationChoice => ({
  libraries: [{ id: "imports", name: "Movie imports" }, { id: "movies", name: "Movies" }], defaultLibraryId: null, selectedLibraryId: null, ...over,
});
const series = (over: Partial<DestinationChoice> = {}): DestinationChoice => ({
  libraries: [{ id: "tv", name: "TV" }], defaultLibraryId: null, selectedLibraryId: "tv", ...over,
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MantineProvider><QueryClientProvider client={client}><LibraryDefaultsSetting /></QueryClientProvider></MantineProvider>);
  return client;
}
const select = (name: "Movies" | "Series") => screen.getByRole("combobox", { name }) as HTMLSelectElement;

beforeEach(() => {
  cleanup(); vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});

it("saves the movie default without a change to the series default", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: series() });
  mock.saveLibraryDefaults.mockResolvedValue({ movie: movies({ defaultLibraryId: "movies", selectedLibraryId: "movies" }), series: series() });
  mount();
  await waitFor(() => expect(select("Movies").disabled).toBe(false));
  expect(select("Movies").value).toBe("");
  expect([...select("Movies").options].map(option => option.textContent)).toEqual(["No default", "Movie imports", "Movies"]);
  expect(screen.getByText("Tantalar asks for a library each time you add a movie.")).toBeTruthy();
  expect(screen.getByText("Only one library can take new series, so Tantalar selects it.")).toBeTruthy();
  fireEvent.change(select("Movies"), { target: { value: "movies" } });
  await waitFor(() => expect(mock.saveLibraryDefaults).toHaveBeenCalledWith({ movie: "movies" }));
  await waitFor(() => expect(select("Movies").value).toBe("movies"));
  expect(screen.getByText("New movies start in this library.")).toBeTruthy();
  expect(select("Series").value).toBe("");
});

it("clears a default with No default", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: series({ defaultLibraryId: "tv" }) });
  mock.saveLibraryDefaults.mockResolvedValue({ movie: movies(), series: series() });
  mount();
  await waitFor(() => expect(select("Series").value).toBe("tv"));
  fireEvent.change(select("Series"), { target: { value: "" } });
  await waitFor(() => expect(mock.saveLibraryDefaults).toHaveBeenCalledWith({ series: null }));
});

it("names an unavailable default and keeps it out of the choices", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies({ defaultLibraryId: "archive", unavailableDefault: { id: "archive", name: "Archive" } }), series: series() });
  mount();
  await waitFor(() => expect(select("Movies").value).toBe("archive"));
  expect([...select("Movies").options].map(option => [option.textContent, option.disabled]))
    .toEqual([["No default", false], ["Archive (unavailable)", true], ["Movie imports", false], ["Movies", false]]);
  expect(screen.getByText("Archive cannot take new movies. Choose another library.")).toBeTruthy();
  expect(screen.getByText("It is disabled, removed, read-only or for another media type.")).toBeTruthy();
});

it("disables a media type that has no writable library", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: { libraries: [], defaultLibraryId: null, selectedLibraryId: null } });
  mount();
  await waitFor(() => expect(select("Movies").disabled).toBe(false));
  expect(select("Series").disabled).toBe(true);
  expect(screen.getByText("No enabled, writable library accepts series.")).toBeTruthy();
});

it("shows a server rejection and reloads the saved values", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: series() });
  mock.saveLibraryDefaults.mockRejectedValue(new Error("Choose an enabled, writable library that accepts movies."));
  mount();
  await waitFor(() => expect(select("Movies").disabled).toBe(false));
  fireEvent.change(select("Movies"), { target: { value: "imports" } });
  expect(await screen.findByText(/Not saved: Choose an enabled, writable library that accepts movies\./)).toBeTruthy();
  await waitFor(() => expect(mock.libraryDefaults).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(select("Movies").value).toBe(""));
});

it("keeps both selects enabled and focused while a save runs, and shows the save state beside the field", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: series() });
  let finish!: (value: Awaited<ReturnType<typeof api.saveLibraryDefaults>>) => void;
  mock.saveLibraryDefaults.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  mount();
  expect(screen.getByRole("heading", { level: 2, name: "Default libraries for new titles" })).toBeTruthy();
  await waitFor(() => expect(select("Movies").disabled).toBe(false));
  select("Movies").focus();
  fireEvent.change(select("Movies"), { target: { value: "imports" } });
  expect(await screen.findByText("Saving…")).toBeTruthy();
  expect(select("Movies").disabled).toBe(false);
  expect(select("Series").disabled).toBe(false);
  expect(document.activeElement).toBe(select("Movies"));
  expect(select("Movies").value).toBe("imports");
  expect(select("Movies").getAttribute("aria-busy")).toBe("true");
  expect(select("Movies").getAttribute("aria-disabled")).toBe("true");
  expect(select("Series").getAttribute("aria-disabled")).toBe("true");
  // A rapid second change waits for nothing and sends nothing: one save at a time.
  fireEvent.change(select("Movies"), { target: { value: "movies" } });
  fireEvent.change(select("Series"), { target: { value: "tv" } });
  expect(mock.saveLibraryDefaults).toHaveBeenCalledTimes(1);
  expect(select("Movies").value).toBe("imports");
  expect(select("Series").value).toBe("");
  finish({ movie: movies({ defaultLibraryId: "imports", selectedLibraryId: "imports" }), series: series() });
  await waitFor(() => expect(screen.getByTestId("library-default-movie-status").textContent).toBe("Saved. New movies start in Movie imports."));
  expect(select("Movies").value).toBe("imports");
  expect(select("Movies").hasAttribute("aria-disabled")).toBe(false);
  expect(screen.getByTestId("library-default-series-status").textContent).toBe("");
  expect(document.activeElement).toBe(select("Movies"));
  // After the save, the next change saves.
  mock.saveLibraryDefaults.mockResolvedValue({ movie: movies({ defaultLibraryId: "movies", selectedLibraryId: "movies" }), series: series() });
  fireEvent.change(select("Movies"), { target: { value: "movies" } });
  await waitFor(() => expect(mock.saveLibraryDefaults).toHaveBeenLastCalledWith({ movie: "movies" }));
  await waitFor(() => expect(select("Movies").value).toBe("movies"));
});

it("removes old save feedback when an access check leaves no writable destination", async () => {
  mock.libraryDefaults.mockResolvedValue({ movie: movies(), series: series() });
  mock.saveLibraryDefaults.mockResolvedValue({ movie: movies({ defaultLibraryId: "movies", selectedLibraryId: "movies" }), series: series() });
  const client = mount();
  await waitFor(() => expect(select("Movies").disabled).toBe(false));
  fireEvent.change(select("Movies"), { target: { value: "movies" } });
  await screen.findByText("Saved. New movies start in Movies.");
  client.setQueryData(LIBRARY_DEFAULTS_KEY, {
    movie: movies({ libraries: [], defaultLibraryId: "movies", unavailableDefault: { id: "movies", name: "Movies" } }),
    series: series(),
  });
  await screen.findByText("Movies (unavailable)");
  expect(screen.getByTestId("library-default-movie-status").textContent).toBe("");
  expect(screen.getByText("No enabled, writable library accepts movies.")).toBeTruthy();
  expect(screen.queryByText(/Choose another library/)).toBeNull();
});
