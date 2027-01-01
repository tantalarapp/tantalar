import React, { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { ColumnDef } from "@tanstack/react-table";
import { DenseGrid, CollectionUserContext, type GridLayout } from "../src/admin/DenseGrid";
import { api } from "../src/api";
import { Disclosure } from "../src/components/Disclosure";
import { metadataLabel } from "../src/state-label";

const layoutLabels: Record<string, string> = { details: "Details", list: "List", columns: "Two columns", small: "Small tiles", medium: "Medium tiles", large: "Large tiles" };

interface RecordRow {
  id: number;
  name: string;
}

const columns: ReadonlyArray<ColumnDef<RecordRow, unknown>> = [
  { id: "id", header: "ID", accessorKey: "id", meta: { dataType: "number" } },
  { id: "name", header: "Name", accessorKey: "name" },
];

const rows = Array.from({ length: 60 }, (_, index) => ({ id: index + 1, name: `Record ${index + 1}` }));

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Grid({ data = rows }: { data?: readonly RecordRow[] }) {
  return (
    <MantineProvider>
      <DenseGrid
        columns={columns}
        data={data}
        testId="records-grid"
        ariaLabel="records"
        pagination
        paginationResetKey="all"
      />
    </MantineProvider>
  );
}

function CustomizableGrid() {
  const [layout, setLayout] = useState<GridLayout>({
    hiddenColumns: [],
    density: "dense",
    columnOrder: ["id", "name"],
  });
  return (
    <MantineProvider>
      <DenseGrid
        columns={columns}
        data={rows.slice(0, 3)}
        testId="custom-grid"
        ariaLabel="custom records"
        layout={layout}
        onLayoutChange={setLayout}
      />
    </MantineProvider>
  );
}

describe("DenseGrid opt-in pagination", () => {
  it("normalizes labels and keeps raw filter values in a panel outside the toolbar", () => {
    expect(["film", "movie", "tv", "tv_show"].map(value => metadataLabel("kind", value))).toEqual(["Movie", "Movie", "Series", "Series"]);
    expect(["uhd", "full_hd", "1080P"].map(value => metadataLabel("quality", value))).toEqual(["UHD", "Full HD", "1080p"]);
    expect(metadataLabel("state", "awaiting_import")).toBe("Awaiting import");
    render(<MantineProvider><DenseGrid testId="normalized" data={[{ title: "Movie one", kind: "film", quality: "uhd", state: "awaiting_import" }, { title: "Series two", kind: "tv", quality: "hd", state: "available" }]} columns={[
      { id: "title", header: "Title", accessorKey: "title" },
      { id: "kind", header: "Type", accessorKey: "kind", meta: { labelFilter: true } },
      { id: "quality", header: "Quality", accessorKey: "quality", meta: { labelFilter: true } },
      { id: "state", header: "State", accessorKey: "state" },
    ]} filters={[{ id: "kind", label: "Type", options: [{ value: "film", label: "film" }, { value: "tv", label: "tv" }] }]} /></MantineProvider>);
    const toggle = screen.getByRole("button", { name: "Filters", exact: true });
    fireEvent.click(toggle);
    const panel = screen.getByRole("region", { name: "Collection filters" });
    expect(panel.closest(".tantalar-dense-grid__toolbar")).toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Awaiting import").classList.contains("tantalar-metadata-tag")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Filter Type: Movie" }));
    expect(screen.getByText("Movie one")).toBeTruthy();
    expect(screen.queryByText("Series two")).toBeNull();
    expect(screen.getByRole("button", { name: "Filter Quality: UHD" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close filters" }));
    expect(screen.queryByRole("region", { name: "Collection filters" })).toBeNull();
    expect(screen.getByText("Movie one")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("Series two")).toBeTruthy();
  });
  it("keeps artwork, titles, basic labels and actions in compact views, with full metadata in list and details", () => {
    render(<MantineProvider><DenseGrid testId="compact-media" data={[{ title: "Observatory", year: 2026, rating: 7.5, actor: "Sam Lee" }]} artwork={row => <img alt={`${row.title} poster`} />} columns={[
      { id: "title", header: "Title", accessorKey: "title" },
      { id: "year", header: "Year", accessorKey: "year", meta: { compact: true, labelFilter: true } },
      { id: "rating", header: "Rating", accessorKey: "rating" },
      { id: "actor", header: "Actor", accessorKey: "actor", meta: { secondary: true } },
      { id: "actions", header: "Actions", cell: () => <button>Edit</button> },
    ]} /></MantineProvider>);
    for (const value of ["columns", "small", "medium", "large"]) {
      fireEvent.click(screen.getByRole("button", { name: `${layoutLabels[value]} layout` }));
      expect(screen.getByRole("img", { name: "Observatory poster" })).toBeTruthy();
      expect(screen.getByText("Observatory")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Filter Year: 2026" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
      expect(screen.queryByText("7.5")).toBeNull();
      expect(screen.queryByText("Sam Lee")).toBeNull();
      expect(screen.queryByText("More details")).toBeNull();
    }
    for (const value of ["list", "details"]) {
      fireEvent.click(screen.getByRole("button", { name: `${layoutLabels[value]} layout` }));
      expect(screen.getByText("7.5")).toBeTruthy();
      expect(screen.getByText("Sam Lee")).toBeTruthy();
    }
  });

  it("keeps matching rows and actions across every layout, including hidden label columns", async () => {
    const open = vi.fn(), activate = vi.fn();
    render(<MantineProvider><DenseGrid testId="explorer" ariaLabel="labels" data={rows.slice(0, 3)} onRowActivate={activate} columns={[
      { id: "name", header: "Name", accessorKey: "name" },
      { id: "id", header: "ID", accessorKey: "id", meta: { labelFilter: true } },
      { id: "actions", header: "Actions", enableHiding: false, cell: ({ row }) => <button onClick={() => open(row.original.id)}>Play</button> },
    ]} /></MantineProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Filter ID: 2" }));
    expect(screen.getByText("1–1 of 1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^ID/ }));
    for (const value of ["list", "columns", "small", "medium", "large", "details"]) {
      fireEvent.click(screen.getByRole("button", { name: `${layoutLabels[value]} layout` }));
      expect(screen.queryByText("Record 1")).toBeNull();
      expect(screen.getByText("Record 2")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
    }
    expect(open).toHaveBeenCalledTimes(6);
    expect(activate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByText("1–3 of 3")).toBeTruthy();
  });

  it("loads per-user collection preferences and saves the last change after navigation", async () => {
    vi.spyOn(api, "uiPreferences").mockResolvedValue({ preferences: { "collection:one": { hiddenColumns: [], density: "dense", view: "large", sorting: [{ id: "id", desc: true }] } } });
    const save = vi.spyOn(api, "saveUiPreferences").mockResolvedValue({ saved: true });
    const mounted = render(<MantineProvider><CollectionUserContext.Provider value="viewer-1"><DenseGrid columns={columns} data={rows.slice(0, 3)} testId="one" /></CollectionUserContext.Provider></MantineProvider>);
    await waitFor(() => expect(screen.getByRole("button", { name: "Large tiles layout" }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Two columns layout" }));
    mounted.unmount();
    await waitFor(() => expect(save).toHaveBeenCalledWith("viewer-1", { "collection:one": expect.objectContaining({ view: "columns" }) }));
    render(<MantineProvider><CollectionUserContext.Provider value="viewer-1"><DenseGrid columns={columns} data={rows.slice(0, 3)} testId="two" /></CollectionUserContext.Provider></MantineProvider>);
    expect(screen.getByRole("button", { name: "Details layout" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("activates and marks a selectable full row without an action column", () => {
    const activate = vi.fn();
    render(
      <MantineProvider>
        <DenseGrid
          columns={columns}
          data={rows.slice(0, 3)}
          testId="selectable-grid"
          ariaLabel="selectable records"
          onRowActivate={activate}
          isRowSelected={(row) => row.id === 2}
          rowAriaLabel={(row) => `Inspect ${row.name}`}
        />
      </MantineProvider>,
    );
    const row = screen.getByRole("row", { name: "Inspect Record 2" });
    expect(row.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: "Enter" });
    expect(activate).toHaveBeenCalledTimes(2);
    expect(activate).toHaveBeenLastCalledWith(rows[1]);
  });

  it("pages filtered rows and offers 25/50/100 row sizes", async () => {
    render(<Grid />);
    expect(screen.getByText("1–25 of 60")).toBeTruthy();
    expect(screen.getByText("Record 25")).toBeTruthy();
    expect(screen.queryByText("Record 26")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("26–50 of 60")).toBeTruthy();
    expect(screen.getByText("Record 26")).toBeTruthy();
    expect(screen.queryByText("Record 25")).toBeNull();

    const pageSize = screen.getByRole("combobox", { name: "Rows per page" });
    expect(Array.from((pageSize as HTMLSelectElement).options).map((option) => option.value)).toEqual(["25", "50", "100"]);
    fireEvent.change(pageSize, { target: { value: "50" } });
    expect(screen.getByText("1–50 of 60")).toBeTruthy();
  });

  it("resets for the text filter and clamps when data shrinks", async () => {
    const view = render(<Grid />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("51–60 of 60")).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "Filter records" }), { target: { value: "Record 1" } });
    expect(screen.getByText("1–11 of 11")).toBeTruthy();
    // One page of results needs no page-size or page controls.
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Rows per page" })).toBeNull();

    fireEvent.change(screen.getByRole("textbox", { name: "Filter records" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    view.rerender(<Grid data={rows.slice(0, 3)} />);
    await waitFor(() => expect(screen.getByText("1–3 of 3")).toBeTruthy());
  });

  it("lets operators hide, reorder, resize, and reset columns", async () => {
    render(<CustomizableGrid />);
    const idResizer = screen.getByRole("button", { name: "Resize ID column" });
    expect(idResizer).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resize Name column" })).toBeTruthy();
    const initialWidth = idResizer.closest("th")?.style.width;
    fireEvent.keyDown(idResizer, { key: "ArrowRight" });
    expect(idResizer.closest("th")?.style.width).not.toBe(initialWidth);

    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    fireEvent.click(await screen.findByText("Name", { exact: true, selector: "button *" }));
    expect(screen.queryByText("Record 1")).toBeNull();

    // Column toggles keep the menu open so several columns can change in one visit.
    fireEvent.click(await screen.findByText("Reset layout", { exact: true }));
    expect(screen.getByText("Record 1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    fireEvent.click(await screen.findByText("Move Name left", { exact: true }));
    const headers = screen.getAllByRole("columnheader").map((header) => header.textContent?.trim());
    expect(headers[0]).toContain("Name");
  });

  it("puts a column that a saved order does not name after its default neighbour, where it can move", async () => {
    const saved = vi.fn();
    const letters = ["a", "b", "c", "d"].map(id => ({ id, header: id.toUpperCase(), accessorKey: id }));
    const grid = (columnOrder: string[]) => <MantineProvider><DenseGrid testId="new-column" columns={letters} data={[{ a: 1, b: 2, c: 3, d: 4 }]} layout={{ hiddenColumns: [], density: "dense", columnOrder }} onLayoutChange={saved} /></MantineProvider>;
    const headers = () => screen.getAllByRole("columnheader").map(header => header.textContent);
    const { rerender } = render(grid(["d", "a", "c"]));
    expect(headers()).toEqual(["D", "A", "B", "C"]);
    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    fireEvent.click(await screen.findByText("Move B right", { exact: true }));
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ columnOrder: ["d", "a", "c", "b"] }));
    // An order that names every column stays as the person set it.
    rerender(grid(["d", "a", "c", "b"]));
    expect(headers()).toEqual(["D", "A", "C", "B"]);
  });

  it("tells a filtered no-match result apart from an empty collection and clears it in one step", async () => {
    render(<MantineProvider><DenseGrid columns={columns} data={rows.slice(0, 1)} testId="indexers-grid" ariaLabel="indexers" emptyMessage="No indexers configured." filters={[{ id: "name", label: "Name", options: [{ value: "Record 9", label: "Record 9" }] }]} /></MantineProvider>);
    const search = screen.getByRole("textbox", { name: "Filter indexers" });
    expect(search.getAttribute("autocomplete")).toBe("off");
    fireEvent.change(search, { target: { value: "Meet the fockers" } });
    expect(screen.queryByText("No indexers configured.")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("No matching indexers for “Meet the fockers”Clear search".replace(/[“”]/g, ""));
    expect(screen.queryByText(/of 0/)).toBeNull();
    fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("Record 1")).toBeTruthy();
    expect((search as HTMLInputElement).value).toBe("");

    fireEvent.change(search, { target: { value: "nothing" } });
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
    expect(screen.getByText("Record 1")).toBeTruthy();

    cleanup();
    render(<MantineProvider><DenseGrid columns={[...columns, { id: "tag", header: "Tag", accessorKey: "name", meta: { labelFilter: true } }]} data={rows.slice(0, 2)} testId="filtered" ariaLabel="records" emptyMessage="Nothing here yet." /></MantineProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Filter Tag: Record 2" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter records" }), { target: { value: "Record 1" } });
    expect(screen.getByRole("status").textContent).toContain("No matching records for");
    expect(screen.getByRole("status").textContent).toContain("with the active filters");
    fireEvent.click(screen.getByRole("button", { name: "Clear search and filters" }));
    expect(screen.getByText("1–2 of 2")).toBeTruthy();
  });

  it.each(["details", "small"] as const)("keeps the no-match actions outside the %s scroll area", view => {
    render(<MantineProvider><DenseGrid columns={columns} data={rows.slice(0, 2)} testId="local" defaultView={view} ariaLabel="records" /></MantineProvider>);
    const input = screen.getByRole("textbox", { name: "Filter records" });
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("Record 1")).toBeTruthy();
    fireEvent.change(input, { target: { value: "No result" } });
    expect(screen.getByRole("status").closest("table, [role=list]")).toBeNull();
  });

  it("keeps the true empty message for an empty collection", () => {
    render(<MantineProvider><DenseGrid columns={columns} data={[]} testId="empty" ariaLabel="indexers" emptyMessage="No indexers configured." /></MantineProvider>);
    expect(screen.getByText("No indexers configured.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/of 0/)).toBeNull();
  });

  it("groups sort field and direction in one menu and persists the choice", async () => {
    const onLayoutChange = vi.fn();
    function SortGrid() {
      const [layout, setLayout] = useState<GridLayout>({ hiddenColumns: [], density: "dense" });
      return <MantineProvider><DenseGrid columns={columns} data={rows.slice(0, 3)} testId="sort-grid" ariaLabel="sorted records" layout={layout} onLayoutChange={next => { onLayoutChange(next); setLayout(next); }} /></MantineProvider>;
    }
    render(<SortGrid />);
    // jsdom has no layout, so Mantine may keep a closed dropdown mounted. Open only when collapsed.
    const choose = async (button: string, item: RegExp) => {
      const target = screen.getByRole("button", { name: button });
      if (target.getAttribute("aria-expanded") !== "true") fireEvent.click(target);
      fireEvent.click(await screen.findByRole("menuitem", { name: item, hidden: true }));
    };
    await choose("Sort", /^Name/);
    expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).toBe("ascending");
    await choose("Sort by Name, ascending", /^Descending/);
    expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).toBe("descending");
    expect(screen.getAllByRole("row")[1]?.textContent).toContain("Record 3");
    expect(onLayoutChange).toHaveBeenLastCalledWith(expect.objectContaining({ sorting: [{ id: "name", desc: true }] }));
    await choose("Sort by Name, descending", /^Default order/);
    expect(screen.getByRole("button", { name: "Sort" })).toBeTruthy();
  });
});

describe("DenseGrid column folding", () => {
  interface Tool { name: string; version: string; health: string }
  const tools: Tool[] = [{ name: "Library", version: "0.1.0", health: "Healthy" }];
  const foldColumns: ReadonlyArray<ColumnDef<Tool, unknown>> = [
    { id: "name", header: "Name", accessorKey: "name", size: 200 },
    { id: "health", header: "Health", accessorKey: "health", size: 100, meta: { fold: 2 } },
    { id: "version", header: "Version", accessorKey: "version", size: 100, meta: { fold: 1 } },
    { id: "actions", header: "Actions", size: 150, cell: () => <button type="button">Open</button> },
  ];
  const mount = (width: number, detail?: string) => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
    render(<MantineProvider env="test"><DenseGrid testId="fold" data={tools} columns={foldColumns} rowDetail={detail ? () => <p>{detail}</p> : undefined} /></MantineProvider>);
    return { headers: screen.getAllByRole("columnheader").map(header => header.textContent), row: screen.getAllByRole("row")[1]!, body: screen.getAllByRole("rowgroup")[1]! };
  };

  it.each([
    [600, ["Name", "Health", "Version", "Actions"], []],
    [500, ["Name", "Health", "Actions"], ["Version0.1.0"]],
    [360, ["Name", "Actions"], ["Health", "Version0.1.0"]],
  ])("at %i px keeps the actions and folds what does not fit under the row", (width, expected, folded) => {
    const { headers, row, body } = mount(width);
    expect(headers).toEqual(expected);
    for (const text of ["Library", "Healthy", "0.1.0", ...folded]) expect(body.textContent).toContain(text);
    expect(within(row).getByRole("button", { name: "Open" })).toBeTruthy();
    // Folding is not a layout choice: Customize still offers each column.
    fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    expect(screen.getByRole("menuitem", { name: /^Version/ })).toBeTruthy();
  });

  it("gives a row message the full table width", () => {
    mount(360, "Verification failed");
    expect(screen.getByText("Verification failed").closest("td")!.colSpan).toBe(2);
  });
});

describe("DenseGrid rows while the page refreshes", () => {
  // A page builds its columns again at each render, and a list with running work renders each second.
  const page = (progress: number, onPause = vi.fn()) => <MantineProvider env="test"><DenseGrid testId="live" data={[{ id: 1, name: `Record ${progress}` }]} columns={[
    { id: "name", header: () => <span>Name</span>, accessorKey: "name" },
    { id: "actions", header: "Actions", cell: ({ row }) => <><Disclosure label="More"><p>Open part</p></Disclosure><button type="button" onClick={() => onPause(row.original.name)}>Pause</button></> },
  ]} /></MantineProvider>;

  it("keeps the button under a click, the focus and an open part of the row", () => {
    const onPause = vi.fn();
    const view = render(page(1));
    const button = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    button.focus();
    view.rerender(page(2, onPause));
    expect(screen.getByText("Record 2")).toBeTruthy();
    expect(button.isConnected).toBe(true);
    expect(document.activeElement).toBe(button);
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    expect(onPause).toHaveBeenCalledWith("Record 2");
  });

  it.each([
    ["with an id", (name: string) => ({ id: name, name }), undefined],
    ["that only the page can name, such as a plugin", (name: string) => ({ name }), (row: { name: string }) => `plugin-${row.name}`],
  ])("does not give the open part of a record %s to the next record when its row goes away", (_kind, record, rowTestId) => {
    const list = (names: readonly string[]) => <MantineProvider env="test"><DenseGrid<{ name: string }> testId="live" data={names.map(record)} rowTestId={rowTestId} columns={[
      { id: "name", header: "Name", accessorKey: "name" },
      { id: "actions", header: "Actions", cell: ({ row }) => <Disclosure label={`Parts of ${row.original.name}`}><input aria-label={`Name of ${row.original.name}`} /></Disclosure> },
    ]} /></MantineProvider>;
    const view = render(list(["Alpha", "Beta"]));
    fireEvent.click(screen.getByRole("button", { name: "Parts of Alpha" }));
    fireEvent.change(screen.getByLabelText("Name of Alpha"), { target: { value: "typed" } });
    view.rerender(list(["Beta"]));
    expect((screen.getByLabelText("Name of Beta") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: "Parts of Beta" }).getAttribute("aria-expanded")).toBe("false");
  });
});

it.each([false, true])("shows a changed record and a changed selection on its card (window: %s)", async windowed => {
  function Cards({ data }: { data: readonly RecordRow[] }) {
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
    const root = React.useRef<HTMLDivElement>(null);
    return <MantineProvider><DenseGrid columns={columns} data={data} testId="cards" ariaLabel="cards" defaultView="medium" pagination={false}
      {...(windowed ? { continuous: { firstIndex: 0, rootRef: root } } : {})} rowTestId={row => `card-${row.id}`}
      selection={{ rowId: row => String(row.id), selected, onChange: setSelected, rowLabel: row => row.name, actions: null }} /></MantineProvider>;
  }
  const three = rows.slice(0, 3);
  const { rerender } = render(<Cards data={three} />);
  const card = (id: number) => screen.getByTestId(`card-${id}`);
  const box = (id: number) => within(card(id)).getByRole<HTMLInputElement>("checkbox");
  fireEvent.click(box(2));
  await waitFor(() => expect(box(2).checked).toBe(true));
  expect(card(2).dataset.checked).toBe("true");
  expect(box(1).checked).toBe(false);
  // A second card adds to the selection of the first one.
  fireEvent.click(box(3));
  await waitFor(() => expect([1, 2, 3].map(id => box(id).checked)).toEqual([false, true, true]));
  fireEvent.click(box(2));
  await waitFor(() => expect([1, 2, 3].map(id => box(id).checked)).toEqual([false, false, true]));
  rerender(<Cards data={three.map(row => row.id === 1 ? { ...row, name: "A new name" } : row)} />);
  expect(card(1).textContent).toContain("A new name");
  expect(box(3).checked).toBe(true);
});
