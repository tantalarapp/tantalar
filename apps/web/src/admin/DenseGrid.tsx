/**
 * Shared dense-grid primitives:
 * a TanStack Table wrapper with sorting, text filtering, column show/hide
 * customization, sizing, ordering, and density control. Callers can persist
 * the resulting layout through their existing preference store.
 *
 * Loading and accessibility:
 *  - `loading` renders fixed-height placeholder rows so table geometry never
 *    jumps when data arrives;
 *  - an accessible caption names the grid for screen readers;
 *  - the filter input exposes an explicit label relationship.
 *
 * Phone toolbar: search fills its own row; Filters, Sort (field and
 * direction) and Customize share the next row; layouts are one icon row.
 * A search or filter with no matches shows its own message and a clear
 * action instead of the caller's empty-collection text.
 */
import { Disclosure } from "../components/Disclosure";
import { Children, createContext, Fragment, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import {
  functionalUpdate,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type Cell,
  type Column,
  type ColumnDef,
  type PaginationState,
  type RowData,
} from "@tanstack/react-table";
import { Group, Menu, TextInput, Button, Table, Box, NativeSelect, Select, Skeleton, Text, CloseButton, Checkbox, VisuallyHidden } from "@mantine/core";
import { IconTablecells, IconListBullet, IconRectangleSplit2x1, IconSquareGrid3x3, IconSquareGrid2x2, IconSquare, IconLine3HorizontalDecrease, IconMagnifyingglass, IconArrowUpArrowDown, IconArrowUp, IconArrowDown, IconSliderHorizontal3, IconCheckmark } from "symbols-react";
import { api } from "../api";
import { codecName, labelKind, metadataLabel } from "../state-label";
import { ActionNotice } from "../components/ActionNotice";
import { qualityTier } from "../components/QualityTag";
import { SegmentedButtonGroup } from "../components/SegmentedSwitch";
import "../components/artwork-flow.css";
import "./DenseGrid.css";

import { CollectionUserContext } from "./collection-user-context";
export { CollectionUserContext };
export type CollectionView = "details" | "list" | "columns" | "small" | "medium" | "large";
export interface ExplorerQuery {
  search: string;
  sort: string;
  desc: boolean;
  page: number;
  pageSize: number;
  filters: Record<string, string>;
}
export const initialExplorerQuery: ExplorerQuery = { search: "", sort: "", desc: false, page: 1, pageSize: 25, filters: {} };
const views = [
  { value: "details", label: "Details", icon: IconTablecells }, { value: "list", label: "List", icon: IconListBullet },
  { value: "columns", label: "Two columns", icon: IconRectangleSplit2x1 }, { value: "small", label: "Small tiles", icon: IconSquareGrid3x3 },
  { value: "medium", label: "Medium tiles", icon: IconSquareGrid2x2 }, { value: "large", label: "Large tiles", icon: IconSquare },
] as const;
function readLayout(value: unknown): GridLayout | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as GridLayout;
  return {
    density: p.density === "comfortable" ? "comfortable" : "dense",
    hiddenColumns: Array.isArray(p.hiddenColumns) ? p.hiddenColumns.filter(x => typeof x === "string") : [],
    view: views.some(v => v.value === p.view) ? p.view : undefined,
    columnOrder: Array.isArray(p.columnOrder) ? p.columnOrder.filter(x => typeof x === "string") : [],
    columnWidths: p.columnWidths && typeof p.columnWidths === "object" ? Object.fromEntries(Object.entries(p.columnWidths).filter(([,v]) => typeof v === "number" && Number.isFinite(v) && v >= 48 && v <= 2000)) : {},
    sorting: Array.isArray(p.sorting) ? p.sorting.filter(x => x && typeof x.id === "string" && typeof x.desc === "boolean") : [],
  };
}

declare module "@tanstack/react-table" {
  interface ColumnMeta<TData extends RowData, TValue> {
    dataType?: "number" | "time";
    labelFilter?: boolean;
    secondary?: boolean;
    /** Basic metadata shown beside the title in columns and tiles. */
    compact?: boolean;
    /** Label before the value in columns and tiles, where there is no header. */
    compactLabel?: string;
    /** Columns and tiles show the value as plain text in one line at the top, not as a tag. */
    compactText?: boolean;
    /** `status`: a line under the facts of a card, shared by the columns with this place. `labels`: a quiet line of tags after the other values, left out of small tiles. */
    compactPlace?: "status" | "labels";
    /** Only the `compact` list layout shows this value. A tile has less width. */
    compactList?: boolean;
    /** Another cell for columns and tiles, where a card has less space than a row. */
    compactCell?: (row: TData) => ReactNode;
    /**
     * Details table: when the columns do not fit, fold this one into a
     * line under the row. Lower numbers fold first. The table then never scrolls sideways.
     */
    fold?: number;
    /** Text for this value in the `summary` list layout. An empty result leaves the value out. */
    summary?: (value: unknown) => string | undefined;
    /** This column names the row: it takes the free width of the Details table and comes first on a card. Default: the first column. */
    lead?: boolean;
    /** Render the column's own cell even when its name marks it as a type, quality or state label. */
    rawCell?: boolean;
    /** Names of the two sort directions, for example "Oldest first" and "Newest first". Default: Ascending and Descending. */
    sortNames?: { readonly asc: string; readonly desc: string };
    /** A longer name for the Sort menu, where the header has little space. */
    sortLabel?: string;
  }
}

export interface DenseGridProps<T> {
  columns: ReadonlyArray<ColumnDef<T, unknown>>;
  data: readonly T[];
  testId: string;
  /** Persisted layout: visibility, order, widths, sorting, and density. */
  layout?: GridLayout;
  onLayoutChange?: (layout: GridLayout) => void;
  emptyMessage?: string;
  /** While true, placeholder rows render with stable geometry. */
  loading?: boolean;
  /** Accessible name for the table. Defaults to the test id. */
  ariaLabel?: string;
  /** Opt in to bounded client-side pages with 25/50/100 row sizes. */
  pagination?: boolean;
  /** Reset to page one when an external filter such as category changes. */
  paginationResetKey?: string | number;
  /** Make the full row the activation target instead of adding an action column. */
  onRowActivate?: (row: T) => void;
  /** A message about one row, such as an error or a check result. It takes the full width under the row. */
  rowDetail?: (row: T) => ReactNode;
  /**
   * Card views only. `button` (default) adds an Open button to each card.
   * `card` makes the whole card the target, with Enter and Space from the
   * keyboard. Buttons, links and fields inside the card keep their own action.
   */
  cardActivation?: "button" | "card";
  isRowSelected?: (row: T) => boolean;
  rowAriaLabel?: (row: T) => string;
  rowTestId?: (row: T) => string;
  /** Keep the element of a row when the row gets another place, for a list that people reorder. Default: the place. */
  rowKey?: (row: T) => string;
  /** Optional mode-specific control rendered beside the text filter. */
  toolbarStart?: ReactNode;
  searchControl?: ReactNode;
  defaultView?: CollectionView;
  /**
   * List view only. `fields` (default) labels each value. `summary` puts the
   * values after the title on one line, and keeps their labels for screen readers.
   * `compact` shows the same short fields as the tiles beside the artwork.
   */
  listLayout?: "fields" | "summary" | "compact";
  artwork?: (row: T) => ReactNode;
  filters?: readonly { id: string; label: string; options: readonly { value: string; label: string }[] }[];
  /** Remote collections return only the requested page and the full filtered count. */
  onQueryChange?: (query: ExplorerQuery) => void;
  /** Remote collections can restore search, filters and page on mount. */
  initialQuery?: ExplorerQuery;
  defaultSort?: { id: string; desc: boolean };
  total?: number;
  /**
   * Continuous scrolling: `data` is a window of the result that starts at
   * `firstIndex`. There is no pager. Each row carries data-index with its
   * result offset, and `before` and `after` sit at the ends of the rows.
   */
  continuous?: { firstIndex: number; rootRef: RefObject<HTMLDivElement | null>; before?: ReactNode; after?: ReactNode };
  /**
   * Multi-select with bulk actions. Only rows on the current page can be
   * selected: a row that leaves the page, or stops being selectable, leaves
   * the selection, so an action never reaches a row the user cannot see.
   */
  selection?: GridSelection<T>;
  /** Leading control rendered before the title and artwork of each row. */
  rowLeading?: {
    /** Accessible column header label in Details view. */
    label: string;
    /** Whether a row displays a leading control. When omitted, every row reserves the slot. */
    canRender?: (row: T) => boolean;
    render: (row: T) => ReactNode;
  };
}

export interface GridSelection<T> {
  rowId: (row: T) => string;
  selected: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
  /** Rows with no available action stay unselectable. */
  canSelect?: (row: T) => boolean;
  /** Names the row in its checkbox label. */
  rowLabel: (row: T) => string;
  /** Buttons for the selected rows, shown in the selection bar. */
  actions: ReactNode;
  /** While true, the selection cannot change. */
  busy?: boolean;
}

export interface GridLayout {
  view?: CollectionView;
  hiddenColumns: readonly string[];
  density: "dense" | "comfortable";
  columnOrder?: readonly string[];
  columnWidths?: Readonly<Record<string, number>>;
  sorting?: readonly { readonly id: string; readonly desc: boolean }[];
}

const LOADING_ROWS = 5;
const PAGE_SIZES = [25, 50, 100] as const;
const check = <IconCheckmark width={12} height={12} fill="currentColor" role="img" aria-label="Selected" />;
/** A column that a saved order does not name, such as a new one, goes after the column that it follows by default. */
function completeOrder(saved: readonly string[] | undefined, ids: readonly string[]): string[] {
  const order = [...saved ?? []];
  if (order.length) ids.forEach((id, index) => { if (!order.includes(id)) order.splice(index ? order.indexOf(ids[index - 1]!) + 1 : 0, 0, id); });
  return order;
}
const headerLabel = (header: unknown, id: string) => typeof header === "string" ? header : id;

const IDENTITY = ["id", "sessionId", "itemKey", "fileId", "releaseId", "episodeKey", "versionId"] as const;
/** The record of a cell, over refreshes. A row has the key of its place, so its next record must not get an open menu of this one. */
const recordKey = (record: unknown) => IDENTITY.map(field => (record as Record<string, unknown> | null)?.[field] ?? "").join("\u0000");

/**
 * The content of a cell or a header. A page can give new column functions at each render, and `flexRender` then replaces
 * the elements. A click in progress is lost, an open menu closes and the focus goes away. This component keeps them.
 */
function Rendered<C extends object>({ content, context }: { content: ReactNode | ((context: C) => ReactNode); context: C }) {
  return typeof content === "function" ? content(context) : content;
}

/**
 * One card. It is drawn again only when a value in `from` changed: a letter in
 * the search field or a scroll does not draw hundreds of posters again. `draw`
 * is new each time, so it does not count, and `from` must name all that it uses.
 */
const ShortTags = createContext(false);
const SHORT_TAGS = 4;

/**
 * The genres or tags of a card. The tiles of one row share their height, so a long list would leave the
 * other tiles half empty. A tile shows the first tags and a button for the rest. A `label` stays with the first tag.
 */
export function TagList({ name, label, children }: { readonly name: string; readonly label?: string; readonly children: ReactNode }) {
  const short = useContext(ShortTags);
  const [open, setOpen] = useState(false);
  const tags = Children.toArray(children);
  const rest = tags.length - SHORT_TAGS;
  // One more tag takes no more room than the button.
  const folds = short && rest > 1;
  const shown = tags.slice(0, folds && !open ? SHORT_TAGS : undefined);
  // The button stays with the last tag, so it never starts a line alone.
  const last = folds ? shown.pop() : undefined;
  return <span className="tantalar-file-tags">
    {label && shown.length ? <span className="tantalar-file-tags__pair"><span className="tantalar-explorer__label">{label}</span>{shown.shift()}</span> : null}
    {shown}
    {folds ? <span className="tantalar-file-tags__pair">{last}<button type="button" className="tantalar-explorer__label-button" data-more aria-expanded={open} onClick={() => setOpen(!open)}
      aria-label={open ? `Show fewer ${name}` : `Show ${rest} more ${name}`}>{open ? "Show fewer" : `${rest} more`}</button></span> : null}
  </span>;
}

const GridCard = memo(function GridCard({ draw }: { readonly draw: () => ReactNode; readonly from: readonly unknown[] }) {
  return draw();
}, (before, after) => before.from.length === after.from.length && before.from.every((value, index) => Object.is(value, after.from[index])));

export function DenseGrid<T>({
  columns,
  data,
  testId,
  layout: controlledLayout,
  onLayoutChange: controlledChange,
  emptyMessage,
  loading,
  ariaLabel,
  pagination: paginationOption = true,
  paginationResetKey,
  onRowActivate,
  rowDetail,
  cardActivation = "button",
  isRowSelected,
  rowAriaLabel,
  rowTestId,
  rowKey,
  toolbarStart,
  searchControl,
  defaultView = "details",
  listLayout = "fields",
  artwork,
  filters = [],
  onQueryChange,
  initialQuery,
  defaultSort,
  total,
  continuous,
  selection,
  rowLeading,
}: DenseGridProps<T>) {
  const paginationEnabled = paginationOption && !continuous;
  const userId = useContext(CollectionUserContext);
  const filterPanelId = useId();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const preferenceKey = `collection:${testId}`;
  const storageKey = `tantalar.explorer.${userId}.${testId}`;
  const touched = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [localLayout, setLocalLayout] = useState<GridLayout>(() => {
    try { if (userId) return readLayout(JSON.parse(localStorage.getItem(storageKey) ?? "null")) ?? { hiddenColumns: [], density: "dense", view: defaultView }; } catch { /* Storage is optional. */ }
    return { hiddenColumns: [], density: "dense", view: defaultView };
  });
  const [saveError, setSaveError] = useState(false);
  const layout = controlledLayout ?? localLayout;
  const onLayoutChange = (next: GridLayout) => {
    touched.current = true;
    if (controlledChange) { controlledChange(next); return; }
    setLocalLayout(next);
    if (!userId) return;
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Account preferences still persist. */ }
    clearTimeout(saveTimer.current);
    // Keep the last save scheduled when navigating away; serialize resize/layout writes.
    saveTimer.current = setTimeout(() => {
      saveQueue.current = saveQueue.current.catch(() => undefined).then(() => api.saveUiPreferences(userId, { [preferenceKey]: next }))
        .then(() => setSaveError(false)).catch(() => setSaveError(true));
    }, 300);
  };
  useEffect(() => {
    if (!userId || controlledLayout) return;
    let cancelled = false;
    void api.uiPreferences(userId).then(({ preferences }) => {
      const saved = readLayout(preferences[preferenceKey]);
      if (!cancelled && !touched.current) setLocalLayout(saved ?? { hiddenColumns: [], view: defaultView, density: preferences.gridDensity === "comfortable" ? "comfortable" : "dense" });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [userId, preferenceKey, controlledLayout]);
  const sorting = [...(layout.sorting ?? [])].filter(sort => columns.some(column => column.id === sort.id));
  if (!sorting.length && defaultSort) sorting.push(defaultSort);
  const columnSizing = { ...(layout.columnWidths ?? {}) };
  const [globalFilter, setGlobalFilter] = useState(initialQuery?.search ?? "");
  const [columnFilters, setColumnFilters] = useState<{ id: string; value: string }[]>(() => Object.entries(initialQuery?.filters ?? {}).map(([id, value]) => ({ id, value })));
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: Math.max(0, (initialQuery?.page ?? 1) - 1), pageSize: initialQuery?.pageSize ?? 25 });
  const hidden = new Set(layout.hiddenColumns.filter(id => columns.find(c => c.id === id)?.enableHiding !== false));
  if (columns.length && columns.every(c => hidden.has(String(c.id)))) hidden.delete(String(columns[0]!.id));
  const columnIds = columns.map(column => String(column.id ?? "")).filter(Boolean);
  const columnOrder = completeOrder(layout.columnOrder, columnIds);
  const visibleColumns = columns.filter(c => !hidden.has(String(c.id ?? "")));
  if (columnOrder.length) visibleColumns.sort((a, b) => columnOrder.indexOf(String(a.id)) - columnOrder.indexOf(String(b.id)));
  const view = layout.view ?? defaultView;
  const boxRef = useRef<HTMLDivElement>(null);
  const [boxWidth, setBoxWidth] = useState(0);
  const foldable = columns.some(column => column.meta?.fold !== undefined);
  useLayoutEffect(() => {
    const node = boxRef.current;
    if (!foldable || !node) return;
    const measure = () => setBoxWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [foldable]);
  const hasLeading = Boolean(rowLeading && (rowLeading.canRender ? data.some(rowLeading.canRender) : true));
  const leadingColumnWidth = layout.density === "comfortable" ? 60 : 52;
  const widthOf = (column: ColumnDef<T, unknown>) => columnSizing[String(column.id)] ?? column.size ?? 150;
  let columnsWidth = visibleColumns.reduce((sum, column) => sum + widthOf(column), (selection ? 36 : 0) + (hasLeading ? leadingColumnWidth : 0));
  const folded = new Set<string>();
  if (foldable && view === "details" && boxWidth > 0) {
    const order = visibleColumns.filter(column => column.meta?.fold !== undefined).sort((a, b) => a.meta!.fold! - b.meta!.fold!);
    for (const column of order) {
      if (columnsWidth <= boxWidth) break;
      folded.add(String(column.id));
      columnsWidth -= widthOf(column);
    }
  }
  // When nothing more can fold, the first data column takes the space that is left.
  const namedLead = visibleColumns.find(column => column.meta?.lead)?.id;
  const leadColumn = foldable ? namedLead ?? visibleColumns.find(column => !folded.has(String(column.id)) && ("accessorKey" in column || "accessorFn" in column))?.id : undefined;
  const leadShrinks = foldable && boxWidth > 0 && columnsWidth > boxWidth;
  const cellWidth = (id: string, size: number) => id === leadColumn && (leadShrinks || (id === namedLead && !columnSizing[id])) ? undefined : size;
  const queryChangeRef = useRef(onQueryChange);
  queryChangeRef.current = onQueryChange;
  const searchText = globalFilter.trim();
  const queryKey = JSON.stringify({ search: searchText, sort: sorting[0]?.id ?? "", desc: sorting[0]?.desc ?? false, page: pagination.pageIndex + 1, pageSize: pagination.pageSize, filters: Object.fromEntries(columnFilters.map(f => [f.id, f.value])) });
  const [submittedQuery, setSubmittedQuery] = useState(queryKey);
  const pendingQuery = Boolean(onQueryChange) && submittedQuery !== queryKey;
  useEffect(() => {
    if (!queryChangeRef.current) return;
    const timer = window.setTimeout(() => {
      queryChangeRef.current?.(JSON.parse(queryKey) as ExplorerQuery);
      setSubmittedQuery(queryKey);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [queryKey]);
  const tableData = useMemo(() => [...data], [data]);
  const table = useReactTable({
    data: tableData,
    autoResetPageIndex: false,
    ...(rowKey ? { getRowId: rowKey } : {}),
    defaultColumn: { filterFn: (row, id, filter) => {
      const value = row.getValue(id);
      return (Array.isArray(value) ? value : [value]).some(item => String(item).toLowerCase() === String(filter).toLowerCase());
    } },
    columns: [...columns],
    manualFiltering: Boolean(onQueryChange),
    manualSorting: Boolean(onQueryChange),
    manualPagination: Boolean(onQueryChange),
    rowCount: onQueryChange ? total ?? 0 : undefined,
    state: { sorting, globalFilter: searchText, columnSizing, columnFilters, columnVisibility: Object.fromEntries([...hidden, ...folded].map(id => [id, false])), columnOrder, ...(paginationEnabled ? { pagination } : {}) },
    onSortingChange: (updater) => {
      onLayoutChange({ ...layout, sorting: functionalUpdate(updater, sorting) });
      setPagination(current => ({ ...current, pageIndex: 0 }));
    },
    onColumnSizingChange: updater => onLayoutChange({ ...layout, columnWidths: functionalUpdate(updater, columnSizing) }),
    columnResizeMode: "onChange",
    onGlobalFilterChange: setGlobalFilter,
    ...(paginationEnabled ? { onPaginationChange: setPagination } : {}),
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    ...(paginationEnabled ? { getPaginationRowModel: getPaginationRowModel() } : {}),
    globalFilterFn: "includesString",
  });

  const itemsRef = useRef<HTMLDivElement>(null);
  const [gridColumns, setColumns] = useState(1);
  useLayoutEffect(() => {
    const node = itemsRef.current;
    if (!continuous || !node) return;
    const measure = () => setColumns(Math.max(1, getComputedStyle(node).gridTemplateColumns.split(" ").filter(Boolean).length));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [Boolean(continuous), view]);

  const filteredRowCount = onQueryChange ? total ?? 0 : table.getFilteredRowModel().rows.length;
  // A restored remote page waits for its first count before it is clamped.
  const counted = useRef(!initialQuery);
  if (!loading) counted.current = true;
  useEffect(() => {
    if (!paginationEnabled || !counted.current) return;
    setPagination((current) => {
      const finalPage = Math.max(0, Math.ceil(filteredRowCount / current.pageSize) - 1);
      return current.pageIndex > finalPage ? { ...current, pageIndex: finalPage } : current;
    });
  }, [filteredRowCount, paginationEnabled, loading]);

  const resetKey = useRef(paginationResetKey);
  useEffect(() => {
    if (!paginationEnabled || (initialQuery && resetKey.current === paginationResetKey)) return;
    resetKey.current = paginationResetKey;
    setPagination((current) => current.pageIndex === 0 ? current : { ...current, pageIndex: 0 });
  }, [paginationEnabled, paginationResetKey]);

  const toggleColumn = (id: string) => {
    if (!onLayoutChange || !layout) return;
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else if (visibleColumns.length > 1) next.add(id);
    onLayoutChange({ ...layout, hiddenColumns: [...next] });
  };

  const moveColumn = (id: string, direction: -1 | 1) => {
    if (!onLayoutChange || !layout) return;
    const order = columnOrder.length ? columnOrder.filter(key => columnIds.includes(key)) : [...columnIds];
    const current = order.indexOf(id);
    const target = current + direction;
    if (current < 0 || target < 0 || target >= order.length) return;
    [order[current], order[target]] = [order[target]!, order[current]!];
    onLayoutChange({ ...layout, columnOrder: order });
  };

  const resetLayout = () => {
    if (!onLayoutChange || !layout) return;

    onLayoutChange({
      view: defaultView,
      hiddenColumns: [],
      density: "dense",
      columnOrder: columns.map((column) => String(column.id ?? "")).filter(Boolean),
      columnWidths: {},
      sorting: [],
    });
  };

  const applyFilter = (id: string, value: string) => {
    setColumnFilters(current => [...current.filter(f => f.id !== id), ...(value ? [{ id, value }] : [])]);
    setPagination(current => ({ ...current, pageIndex: 0 }));
  };
  // Quality labels share one tier scale across the app. Other values in a quality column, such as "Inherited", stay neutral.
  const tierOf = (field: string, value: unknown) => {
    if (labelKind(field) !== "quality") return undefined;
    const tier = qualityTier(value);
    return tier === "unknown" && String(value ?? "").trim().toLowerCase() !== "unknown" ? undefined : tier;
  };
  // Every list gives a codec the colour of its tag.
  const codecOf = (field: string, value: unknown) => labelKind(field) === "codec" ? codecName(value) : undefined;
  const renderValue = (cell: Cell<T, unknown>) => {
    const content = <Rendered key={`${rowTestId?.(cell.row.original) ?? ""}${recordKey(cell.row.original)}`} content={cell.column.columnDef.cell} context={cell.getContext()} />;
    if (cell.column.columnDef.meta?.rawCell) return content;
    if (!cell.column.columnDef.meta?.labelFilter) {
      const value = cell.getValue();
      const field = labelKind(cell.column.id) ? cell.column.id : typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : cell.column.id;
      const kind = labelKind(field);
      return kind && (typeof value === "string" || typeof value === "number") && value !== ""
        ? <span className="tantalar-metadata-tag" data-kind={kind} data-tier={tierOf(field, value)} data-codec={codecOf(field, value)}>{metadataLabel(field, value)}</span>
        : content;
    }
    const raw = cell.getValue();
    const values = (Array.isArray(raw) ? raw : [raw]).filter(value => value !== null && value !== undefined && value !== "").map(String);
    const label = typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : cell.column.id;
    const buttons = (subset: string[]) => subset.map(value => <button type="button" className="tantalar-explorer__label-button" key={value} data-tier={tierOf(cell.column.id, value)} data-codec={codecOf(cell.column.id, value)} aria-label={`Filter ${label}: ${metadataLabel(cell.column.id, value)}`} onClick={() => applyFilter(cell.column.id, value)}>{metadataLabel(cell.column.id, value)}</button>);
    if (compact && (cell.column.columnDef.meta?.compactLabel || cell.column.columnDef.meta?.compactPlace)) return <TagList name={cell.column.id} label={cell.column.columnDef.meta.compactPlace === "labels" ? cell.column.columnDef.meta.compactLabel : undefined}>{buttons(values)}</TagList>;
    return values.length ? <span className="tantalar-explorer__labels">{buttons(values.slice(0, 3))}{values.length > 3 ? <Disclosure label={`${values.length - 3} more`} ariaLabel={`${values.length - 3} more, ${label.toLowerCase()}`} className="tantalar-explorer__more-labels">{buttons(values.slice(3))}</Disclosure> : null}</span> : "—";
  };
  const artworkColumn = columns.find(column => column.meta?.lead)?.id ?? table.getVisibleLeafColumns()[0]?.id;
  const renderCell = (cell: Cell<T, unknown>) => view === "details" && artwork && cell.column.id === artworkColumn
    ? <div className="tantalar-explorer__table-title"><div>{artwork(cell.row.original)}</div><span>{renderValue(cell)}</span></div>
    : renderValue(cell);
  const hasValue = (cell: Cell<T, unknown>) => Array.isArray(cell.getValue()) ? (cell.getValue() as unknown[]).length > 0 : cell.getValue() != null && cell.getValue() !== "";
  const renderFolded = (cells: Cell<T, unknown>[]) => {
    const values = cells.filter(cell => folded.has(cell.column.id) && (!cell.column.accessorFn || (hasValue(cell) && cell.getValue() !== "—")));
    return values.length ? <dl className="tantalar-grid-folded">{values.map(cell => <div key={cell.id}>
      {/* A button names itself. */}
      <dt hidden={!cell.column.accessorFn}>{headerLabel(cell.column.columnDef.header, cell.column.id)}</dt><dd>{renderValue(cell)}</dd>
    </div>)}</dl> : null;
  };
  /** A value that is only an ID, such as the one of a library, shows the name that its filter gives it. */
  const filterValueLabel = (id: string, value: string) => {
    const label = metadataLabel(id, value);
    const option = filters.find(filter => filter.id === id)?.options.find(entry => entry.value === value)?.label;
    return label === value && option && !option.includes(value) ? option : label;
  };
  const leadFirst = (cells: Cell<T, unknown>[]) => namedLead ? [...cells].sort((a, b) => Number(b.column.id === namedLead) - Number(a.column.id === namedLead)) : cells;
  const compact = view !== "details" && (view !== "list" || listLayout === "compact");
  const tileView = view === "small" || view === "medium" || view === "large";
  /** List and Columns show the artwork beside the title. What starts below the artwork uses the full width of the card. */
  const besideArtwork = Boolean(artwork) && view !== "details" && !tileView;
  const renderLeading = (row: T) => rowLeading && (!rowLeading.canRender || rowLeading.canRender(row)) ? rowLeading.render(row) : null;
  const renderCompact = (cell: Cell<T, unknown>) => cell.column.columnDef.meta?.compactCell?.(cell.row.original) ?? renderValue(cell);
  const renderCompactFields = (cells: Cell<T, unknown>[], leading?: ReactNode) => {
    const fields = cells.filter(cell => cell.column.accessorFn && !cell.column.columnDef.meta?.secondary);
    const [title] = fields;
    const basics = table.getAllLeafColumns().some(column => column.columnDef.meta?.compact)
      ? fields.filter(cell => cell !== title && cell.column.columnDef.meta?.compact && (view === "list" || !cell.column.columnDef.meta.compactList))
      : fields.slice(1, 3);
    const shown = basics.filter(hasValue);
    const placed = (place: "status" | "labels") => cells.filter(cell => cell.column.columnDef.meta?.compactPlace === place && hasValue(cell));
    const status = placed("status");
    const labels = view === "small" ? [] : placed("labels");
    const facts = shown.filter(cell => cell.column.columnDef.meta?.compactText);
    // Neighbours with the same label share it, each on its own line.
    const groups: { label?: string; cells: Cell<T, unknown>[] }[] = [];
    for (const cell of shown.filter(cell => !facts.includes(cell))) {
      const label = cell.column.columnDef.meta?.compactLabel;
      const last = groups.at(-1);
      if (label && last?.label === label) last.cells.push(cell);
      else groups.push({ label, cells: [cell] });
    }
    return <>
      {title ? (
        hasLeading && tileView
          ? <div className="tantalar-explorer__primary-row">{leading ? <div className="tantalar-explorer__leading">{leading}</div> : null}<div className="tantalar-explorer__field" data-primary>{renderValue(title)}</div></div>
          : <div className="tantalar-explorer__field" data-primary>{renderValue(title)}</div>
      ) : null}
      {facts.length ? <div className="tantalar-explorer__facts">{facts.map(cell => <span key={cell.id}>{renderCompact(cell)}</span>)}</div> : null}
      {status.length ? <div className="tantalar-explorer__status">{status.map(cell => <span key={cell.id}>{renderCompact(cell)}</span>)}</div> : null}
      <div className="tantalar-explorer__basics">{groups.map(({ label, cells: group }) => label
        ? <div key={group[0]!.id} data-labelled={label}><span className="tantalar-explorer__label">{label}</span><div className="tantalar-explorer__group">{group.map(cell => <div key={cell.id}>{renderCompact(cell)}</div>)}</div></div>
        : <div key={group[0]!.id}>{renderCompact(group[0]!)}</div>)}</div>
      {labels.length ? <ShortTags value={view !== "list"}><div className="tantalar-explorer__tags">{labels.map(cell => <span key={`${cell.column.id}${recordKey(cell.row.original)}`}>
        {renderCompact(cell)}
      </span>)}</div></ShortTags> : null}
      {cells.filter(cell => !cell.column.accessorFn).map(cell => <div key={cell.id} className="tantalar-explorer__field" data-action>{renderCompact(cell)}</div>)}
    </>;
  };
  const renderFields = (cells: Cell<T, unknown>[]) => cells.filter(cell => !cell.column.accessorFn || hasValue(cell)).map((cell, index) => <div key={cell.id} className="tantalar-explorer__field" data-primary={index === 0 || undefined} data-action={!cell.column.accessorFn || undefined}>
                  {index > 0 && cell.column.accessorFn ? <span className="tantalar-explorer__label">{typeof cell.column.columnDef.header === "string" ? cell.column.columnDef.header : cell.column.id}</span> : null}
                  <div>{renderCell(cell)}</div>
                </div>);
  const summaryList = view === "list" && listLayout === "summary";
  const renderSummary = (cells: Cell<T, unknown>[]) => {
    const [title, ...rest] = cells.filter(cell => cell.column.accessorFn);
    const values = rest.filter(hasValue).flatMap(cell => {
      const summary = cell.column.columnDef.meta?.summary;
      const content = summary ? summary(cell.getValue()) : renderValue(cell);
      return content ? [{ cell, content }] : [];
    });
    return <>
      <div className="tantalar-explorer__summary">
        {title ? <div className="tantalar-explorer__field" data-primary>{(hasValue(title) ? title.column.columnDef.meta?.summary?.(title.getValue()) : undefined) ?? renderValue(title)}</div> : null}
        {values.length ? <div className="tantalar-explorer__summary-line">{values.map(({ cell, content }, index) => <Fragment key={cell.id}>
          {index > 0 ? " " : null}
          <span><VisuallyHidden component="span">{headerLabel(cell.column.columnDef.header, cell.column.id)}: </VisuallyHidden>{content}
            {/* The no-break space keeps the dot on the line of the value before it. */}
            {index < values.length - 1 ? <span aria-hidden="true">{"\u00a0·"}</span> : null}</span>
        </Fragment>)}</div> : null}
      </div>
      {cells.filter(cell => !cell.column.accessorFn).map(cell => <div key={cell.id} className="tantalar-explorer__field" data-action>{renderValue(cell)}</div>)}
    </>;
  };
  const pageRows = table.getRowModel().rows;
  const selectableRows = selection ? pageRows.filter(row => selection.canSelect?.(row.original) ?? true) : [];
  const selectableIds = selectableRows.map(row => selection!.rowId(row.original));
  const checkedIds = selection ? selectableIds.filter(id => selection.selected.has(id)) : [];
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectableKey = selectableIds.join("\u0000");
  // Drop rows that left the page or can no longer be acted on.
  useEffect(() => {
    const current = selectionRef.current;
    if (!current || current.busy || pendingQuery) return;
    const visible = new Set(selectableKey ? selectableKey.split("\u0000") : []);
    if ([...current.selected].some(id => !visible.has(id))) current.onChange(new Set([...current.selected].filter(id => visible.has(id))));
  }, [selectableKey, selection?.selected, selection?.busy, pendingQuery]);
  const lastToggled = useRef<string | null>(null);
  const toggleRow = (row: T, checked: boolean, range: boolean) => {
    if (!selection) return;
    const id = selection.rowId(row);
    const next = new Set(selection.selected);
    const from = range && lastToggled.current ? selectableIds.indexOf(lastToggled.current) : -1;
    const to = selectableIds.indexOf(id);
    // Shift-click selects or clears every selectable row between the last click and this one.
    const ids = from >= 0 && to >= 0 ? selectableIds.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
    for (const each of ids) {
      if (checked) next.add(each);
      else next.delete(each);
    }
    lastToggled.current = id;
    selection.onChange(next);
  };
  const allChecked = selectableIds.length > 0 && checkedIds.length === selectableIds.length;
  const toggleAll = () => {
    if (!selection) return;
    const next = new Set(selection.selected);
    for (const id of selectableIds) {
      if (allChecked) next.delete(id);
      else next.add(id);
    }
    selection.onChange(next);
  };
  const rowChecked = (row: T) => Boolean(selection && selection.selected.has(selection.rowId(row)));
  const rowCheckbox = (row: T) => {
    if (!selection) return null;
    const enabled = selection.canSelect?.(row) ?? true;
    return <Checkbox
      size="sm"
      className="tantalar-explorer__check"
      aria-label={`Select ${selection.rowLabel(row)}`}
      checked={enabled && rowChecked(row)}
      disabled={!enabled || selection.busy}
      onChange={event => toggleRow(row, event.currentTarget.checked, (event.nativeEvent as globalThis.MouseEvent).shiftKey)}
    />;
  };
  // The stripe follows the place in the full result, so rows that load above never flip it.
  const striped = (index: number) => ((continuous?.firstIndex ?? 0) + index) % 2 === 0 || undefined;
  const padding = layout?.density === "dense" ? "4px 8px" : "8px 12px";
  const leafCount = visibleColumns.length - folded.size;

  const filtering = Boolean(searchText) || columnFilters.length > 0;
  const clearSearchAndFilters = () => {
    setGlobalFilter("");
    setColumnFilters([]);
    setPagination(current => ({ ...current, pageIndex: 0 }));
  };
  const sortColumn = sorting[0] ? table.getAllLeafColumns().find(column => column.id === sorting[0]!.id) : undefined;
  const sortNameOf = (column: Column<T, unknown>) => column.columnDef.meta?.sortLabel ?? headerLabel(column.columnDef.header, column.id);
  const sortLabel = sortColumn ? sortNameOf(sortColumn) : "";
  const sortNames = sortColumn?.columnDef.meta?.sortNames ?? { asc: "Ascending", desc: "Descending" };
  /** The direction that a click on a sort field starts with. A field with its own first direction does not pass it on to the next one. */
  const startsDescending = (column: Column<T, unknown>) => column.id !== sortColumn?.id && column.columnDef.sortDescFirst !== undefined ? column.columnDef.sortDescFirst
    : column.id !== sortColumn?.id && sortColumn?.columnDef.sortDescFirst !== undefined ? false : sorting[0]?.desc ?? false;
  const noun = (ariaLabel ?? "").trim().toLowerCase() || "results";
  // A search or filter with no matches must not reuse the caller's "nothing configured" text.
  const emptyState = filtering ? (
    <div className="tantalar-explorer__empty" role="status">
      <Text size="sm">No matching {noun}{searchText ? <> for <q>{searchText}</q></> : null}{columnFilters.length ? " with the active filters" : ""}</Text>
      <Button variant="default" size="compact-sm" onClick={clearSearchAndFilters}>
        {searchText && columnFilters.length ? "Clear search and filters" : searchText ? "Clear search" : "Clear all filters"}
      </Button>
    </div>
  ) : <Text size="sm" c="dimmed">{emptyMessage ?? "Nothing to show."}</Text>;
  const showPageControls = filteredRowCount > PAGE_SIZES[0] || pagination.pageSize !== PAGE_SIZES[0] || pagination.pageIndex > 0;

  return (
    <Box ref={boxRef} data-testid={testId} className="tantalar-explorer" data-view={view} data-list={view === "list" && listLayout !== "fields" ? listLayout : undefined} data-density={layout.density} data-has-leading={hasLeading || undefined} data-beside-artwork={besideArtwork || undefined} data-selecting={checkedIds.length > 0 || undefined} aria-busy={loading || pendingQuery || undefined}>
      <div className="tantalar-dense-grid__toolbar">
        <div className="tantalar-explorer__primary">
          {toolbarStart}
          {searchControl ? <div className="tantalar-explorer__search">{searchControl}</div> : <TextInput
            aria-label={`Filter ${ariaLabel ?? testId}`}
            placeholder="Search"
            autoComplete="off"
            enterKeyHint="search"
            value={globalFilter}
            leftSection={<IconMagnifyingglass width={14} height={14} fill="currentColor" aria-hidden="true" />}
            rightSection={globalFilter ? <CloseButton size="sm" aria-label="Clear search" onClick={() => { setGlobalFilter(""); setPagination(current => ({ ...current, pageIndex: 0 })); }} /> : null}
            onChange={(e) => {
              setGlobalFilter(e.currentTarget.value);
              if (paginationEnabled) setPagination((current) => ({ ...current, pageIndex: 0 }));
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && globalFilter) { e.preventDefault(); setGlobalFilter(""); setPagination(current => ({ ...current, pageIndex: 0 })); }
            }}
            className="tantalar-explorer__search"
          />}
        </div>
        <div className="tantalar-explorer__controls">
          {filters.length ? <Button variant="default" className="tantalar-explorer__control" aria-expanded={filtersOpen} aria-controls={filterPanelId} leftSection={<IconLine3HorizontalDecrease width={16} height={16} fill="currentColor" aria-hidden="true" />} onClick={() => setFiltersOpen(open => !open)}>Filters{columnFilters.length ? ` (${columnFilters.length})` : ""}</Button> : null}
          <Menu shadow="sm" position="bottom-end">
            <Menu.Target>
              <Button variant="default" className="tantalar-explorer__control" aria-haspopup="menu"
                aria-label={sortColumn ? `Sort by ${sortLabel}, ${(sorting[0]!.desc ? sortNames.desc : sortNames.asc).toLowerCase()}` : "Sort"}
                leftSection={<IconArrowUpArrowDown width={16} height={16} fill="currentColor" aria-hidden="true" />}
                rightSection={sortColumn ? (sorting[0]!.desc ? <IconArrowDown width={12} height={12} fill="currentColor" aria-hidden="true" /> : <IconArrowUp width={12} height={12} fill="currentColor" aria-hidden="true" />) : null}>
                <span className="tantalar-explorer__control-text">{sortColumn ? sortLabel : "Sort"}</span>
              </Button>
            </Menu.Target>
            <Menu.Dropdown className="tantalar-explorer__menu">
              <Menu.Label>Sort by</Menu.Label>
              <Menu.Item onClick={() => table.setSorting([])} rightSection={sortColumn ? null : check}>Default order</Menu.Item>
              {table.getAllLeafColumns().filter(c => c.getCanSort()).map(c => (
                <Menu.Item key={c.id} onClick={() => table.setSorting([{ id: c.id, desc: startsDescending(c) }])} rightSection={sortColumn?.id === c.id ? check : null}>
                  {sortNameOf(c)}
                </Menu.Item>
              ))}
              <Menu.Divider />
              <Menu.Label>Direction</Menu.Label>
              <Menu.Item disabled={!sortColumn} onClick={() => table.setSorting([{ id: sorting[0]!.id, desc: false }])} rightSection={sortColumn && !sorting[0]!.desc ? check : null}>{sortNames.asc}</Menu.Item>
              <Menu.Item disabled={!sortColumn} onClick={() => table.setSorting([{ id: sorting[0]!.id, desc: true }])} rightSection={sortColumn && sorting[0]!.desc ? check : null}>{sortNames.desc}</Menu.Item>
            </Menu.Dropdown>
          </Menu>
          <Menu shadow="sm" position="bottom-end">
            <Menu.Target>
              <Button variant="default" className="tantalar-explorer__control" aria-haspopup="menu" leftSection={<IconSliderHorizontal3 width={16} height={16} fill="currentColor" aria-hidden="true" />}>Customize</Button>
            </Menu.Target>
            <Menu.Dropdown className="tantalar-explorer__menu">
              <Menu.Label>Columns</Menu.Label>
              {columns.map((c) => {
                const id = String(c.id ?? "");
                if (!id) return null;
                return (
                  <Menu.Item
                    key={id}
                    closeMenuOnClick={false}
                    disabled={c.enableHiding === false || (!hidden.has(id) && visibleColumns.length === 1)}
                    onClick={() => toggleColumn(id)}
                    rightSection={hidden.has(id) ? undefined : check}
                  >
                    {headerLabel(c.header, id)}
                  </Menu.Item>
                );
              })}
              <Menu.Divider />
              <Menu.Label>Order</Menu.Label>
              {visibleColumns.map((column, index) => {
                const id = String(column.id ?? "");
                const name = headerLabel(column.header, id);
                return (
                  <Box key={`order-${id}`}>
                    <Menu.Item closeMenuOnClick={false} disabled={index === 0} onClick={() => moveColumn(id, -1)}>Move {name} left</Menu.Item>
                    <Menu.Item closeMenuOnClick={false} disabled={index === visibleColumns.length - 1} onClick={() => moveColumn(id, 1)}>Move {name} right</Menu.Item>
                  </Box>
                );
              })}
              <Menu.Divider />
              <Menu.Item closeMenuOnClick={false} onClick={() => onLayoutChange({ ...layout, density: layout.density === "dense" ? "comfortable" : "dense" })} rightSection={layout.density === "comfortable" ? check : null}>
                Comfortable spacing
              </Menu.Item>
              <Menu.Item color="red" onClick={resetLayout}>Reset layout</Menu.Item>
            </Menu.Dropdown>
          </Menu>
          <SegmentedButtonGroup
            aria-label="Layout"
            className="tantalar-explorer__layouts"
            itemClassName="tantalar-explorer__layout"
            value={view}
            onChange={(nextView) => onLayoutChange({ ...layout, view: nextView })}
            options={views.map(({ value, label, icon: Icon }) => ({
              value,
              label,
              ariaLabel: `${label} layout`,
              tooltip: label,
              content: <Icon width={16} height={16} fill="currentColor" aria-hidden="true" />,
            }))}
          />
        </div>
      </div>
      {filtersOpen && filters.length ? <section id={filterPanelId} aria-label="Collection filters" className="tantalar-explorer__filter-panel">
        <Group justify="space-between"><Text fw={600} size="sm">Filter by</Text><Button variant="subtle" size="compact-xs" onClick={() => setFiltersOpen(false)}>Close filters</Button></Group>
        <div className="tantalar-explorer__filter-fields">
          {filters.map(filter => <Select searchable clearable key={filter.id} label={filter.label} placeholder="All" value={columnFilters.find(f => f.id === filter.id)?.value ?? null} data={filter.options.map(option => ({ ...option, label: labelKind(filter.id) && labelKind(filter.id) !== "codec" ? metadataLabel(filter.id, option.value) : option.label }))} onChange={value => applyFilter(filter.id, value ?? "")} />)}
        </div>
      </section> : null}
      {columnFilters.length ? <Group gap="xs" mb="sm" className="tantalar-explorer__active-filters" aria-label="Active filters">{columnFilters.map(filter => <button type="button" className="tantalar-explorer__label-button" key={filter.id} data-codec={codecOf(filter.id, filter.value)} aria-label={`Remove ${filters.find(f => f.id === filter.id)?.label ?? filter.id}: ${filterValueLabel(filter.id, String(filter.value))} filter`} onClick={() => applyFilter(filter.id, "")}>{filters.find(f => f.id === filter.id)?.label ?? filter.id}: {filterValueLabel(filter.id, String(filter.value))} ×</button>)}<Button size="compact-xs" variant="subtle" onClick={() => { setColumnFilters([]); setPagination(current => ({ ...current, pageIndex: 0 })); }}>Clear filters</Button></Group> : null}
      <ActionNotice message={saveError ? "Account preference sync failed. Layout is saved on this device." : null} title="Layout saved locally" severity="warning" />
      {selection ? <VisuallyHidden role="status">{checkedIds.length ? `${checkedIds.length} selected` : ""}</VisuallyHidden> : null}
      {selection && selectableIds.length > 0 ? (
        <div className="tantalar-explorer__selection" role="group" aria-label="Selection" data-active={checkedIds.length > 0 || undefined}>
          {/* Keep one select-all control across layouts so the first tick never inserts a toolbar above the rows. */}
          <Checkbox
            size="sm"
            className="tantalar-explorer__check"
            aria-label={allChecked ? "Clear the selection on this page" : "Select all rows on this page"}
            checked={allChecked}
            indeterminate={checkedIds.length > 0 && !allChecked}
            disabled={selection.busy}
            onChange={toggleAll}
          />
          <Text size="sm" fw={600} className="tantalar-tabular">{checkedIds.length ? `${checkedIds.length} selected` : `Select all ${selectableIds.length}`}</Text>
          {checkedIds.length ? <>
            <div className="tantalar-explorer__selection-actions">{selection.actions}</div>
            <Button variant="subtle" color="gray" size="compact-sm" className="tantalar-explorer__selection-clear" aria-label="Clear selection" disabled={selection.busy} onClick={() => selection.onChange(new Set())}>Clear</Button>
          </> : null}
        </div>
      ) : null}
      <div ref={continuous?.rootRef} className={continuous ? "tantalar-explorer__window" : undefined} style={{ display: continuous ? undefined : "contents" }}>
      {continuous?.before}
      {view !== "details" ? (
        <div ref={itemsRef} className="tantalar-explorer__items" role="list" aria-label={ariaLabel ?? testId}>
          {loading && !data.length ? Array.from({ length: LOADING_ROWS }, (_, i) => <Skeleton key={i} height={80} />) : table.getRowModel().rows.map((row, index) => {
            const place = continuous ? continuous.firstIndex + index : undefined;
            // Keep each row in the column it has in the full result, so rows added or removed above never reflow it.
            const startColumn = index === 0 && continuous && gridColumns > 1 ? (continuous.firstIndex % gridColumns) + 1 : undefined;
            // A cell of another grid can show something that is not in its record, such as the time, so those cards are always drawn.
            const from = continuous ? [row.original, place, startColumn, view, listLayout, layout, columns, artwork, rowDetail, onRowActivate, cardActivation, isRowSelected, rowAriaLabel, rowTestId, selection, rowLeading] : [{}];
            // In a window, the place in the full result keeps a card when rows above it come or go.
            return <GridCard key={place ?? row.id} from={from} draw={() => {
            const rowNote = rowDetail?.(row.original);
            const detail = rowNote ? <div className="tantalar-explorer__detail">{rowNote}</div> : null;
            const leading = renderLeading(row.original);
            const leadingSlotBeforeArt = hasLeading && !tileView;
            const media = artwork ? (
              leadingSlotBeforeArt ? (
                <div className="tantalar-explorer__media">
                  <div className="tantalar-explorer__leading" aria-hidden={!leading || undefined}>{leading}</div>
                  <div className="tantalar-explorer__artwork">
                    {selection ? <div className="tantalar-explorer__select">{rowCheckbox(row.original)}</div> : null}
                    {artwork(row.original)}
                  </div>
                </div>
              ) : (
                <div className="tantalar-explorer__artwork">
                  {selection ? <div className="tantalar-explorer__select">{rowCheckbox(row.original)}</div> : null}
                  {artwork(row.original)}
                </div>
              )
              ) : leadingSlotBeforeArt ? <div className="tantalar-explorer__leading" aria-hidden={!leading || undefined}>{leading}</div> : null;
            const visible = row.getVisibleCells();
            const cells = leadFirst(compact ? row.getAllCells().filter(cell => cell.column.getIsVisible()) : visible.filter(cell => !cell.column.columnDef.meta?.secondary));
            const renderCells = (shown: Cell<T, unknown>[]) => compact ? renderCompactFields(shown, tileView ? leading : undefined) : (summaryList ? renderSummary : renderFields)(shown);
            const more = !compact && visible.some(cell => cell.column.columnDef.meta?.secondary && hasValue(cell)) ? <Disclosure label="More details" className="tantalar-explorer__more">{renderFields(visible.filter(cell => cell.column.columnDef.meta?.secondary))}</Disclosure> : null;
            const open = onRowActivate && cardActivation === "button" ? <Button variant="subtle" aria-pressed={isRowSelected?.(row.original)} onClick={() => onRowActivate(row.original)}>{rowAriaLabel?.(row.original) ?? "Open"}</Button> : null;
            return <article data-testid={rowTestId?.(row.original)} role="listitem" className="tantalar-explorer__item" data-selected={isRowSelected?.(row.original) || undefined} data-checked={rowChecked(row.original) || undefined} data-selectable={selection ? true : undefined}
              data-index={place}
              data-stripe={view === "list" ? striped(index) : undefined}
              style={startColumn ? { gridColumnStart: startColumn } : undefined}
              {...(onRowActivate && cardActivation === "card" ? {
                "data-activatable": true,
                tabIndex: 0,
                "aria-label": rowAriaLabel?.(row.original),
                onClick: (event: MouseEvent<HTMLElement>) => {
                  // Actions inside the card, and text selection, never open the card.
                  if ((event.target as HTMLElement).closest("button,a,input,select,textarea,summary,label,[role=menuitem],.tantalar-explorer__select,.tantalar-explorer__leading")) return;
                  if (window.getSelection()?.toString()) return;
                  onRowActivate(row.original);
                },
                onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
                  if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    onRowActivate(row.original);
                  }
                },
              } : {})}>
              {selection && !artwork ? <div className="tantalar-explorer__select">{rowCheckbox(row.original)}</div> : null}
              {besideArtwork ? <>
                <div className="tantalar-explorer__body tantalar-artwork-flow">
                  {media}
                  <div className="tantalar-explorer__fields tantalar-artwork-flow__copy">{renderCells(cells.filter(cell => cell.column.accessorFn))}</div>
                </div>
                {cells.filter(cell => !cell.column.accessorFn).map(cell => <div key={cell.id} className="tantalar-explorer__field" data-action>{compact ? renderCompact(cell) : renderValue(cell)}</div>)}
                {more || detail || open ? <div className="tantalar-explorer__below">{more}{detail}{open}</div> : null}
              </> : <>
                {media}
                <div className="tantalar-explorer__fields">{renderCells(cells)}{more}{detail}{open}</div>
              </>}
            </article>;
            }} />;
          })}
        </div>
      ) : <Table.ScrollContainer minWidth={foldable ? 0 : 400}>
        <Table
          withRowBorders={false}
          captionSide="top"
          className={layout?.density === "dense" ? "tantalar-grid-table tantalar-grid-dense" : "tantalar-grid-table"}
          aria-label={ariaLabel ?? testId}
          style={{ minWidth: foldable && boxWidth > 0 ? undefined : table.getTotalSize() + (selection ? 36 : 0) + (hasLeading ? leadingColumnWidth : 0), tableLayout: "fixed" }}
        >
          <Table.Thead>
            {table.getHeaderGroups().map((hg) => (
              <Table.Tr key={hg.id}>
                {selection ? <Table.Th className="tantalar-grid-select" style={{ padding }} aria-label="Select" /> : null}
                {hasLeading ? <Table.Th className="tantalar-grid-leading" style={{ padding }} aria-label={rowLeading!.label} /> : null}
                {hg.headers.map((h) => (
                  <Table.Th
                    key={h.id}
                    data-action={!h.column.accessorFn || undefined}
                    className={h.column.columnDef.meta?.dataType ? "tantalar-tabular" : undefined}
                    aria-sort={
                      h.column.getIsSorted() === "asc"
                        ? "ascending"
                        : h.column.getIsSorted() === "desc"
                          ? "descending"
                          : "none"
                    }
                    style={{ cursor: h.column.getCanSort() && !loading ? "pointer" : undefined, padding, width: cellWidth(h.column.id, h.getSize()), position: "relative" }}
                    onClick={h.column.getToggleSortingHandler()}
                    onKeyDown={(e) => {
                      if ((e.key === "Enter" || e.key === " ") && h.column.getCanSort()) {
                        e.preventDefault();
                        h.column.getToggleSortingHandler()?.(e);
                      }
                    }}
                    tabIndex={h.column.getCanSort() && !loading ? 0 : -1}
                  >
                    {h.isPlaceholder ? null : <Rendered content={h.column.columnDef.header} context={h.getContext()} />}
                    {h.column.getIsSorted() ? (h.column.getIsSorted() === "asc" ? " ▲" : " ▼") : ""}
                    {h.column.getCanResize() ? (
                      <button
                        type="button"
                        className="tantalar-grid-resizer"
                        aria-label={`Resize ${String(h.column.columnDef.header ?? h.column.id)} column`}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => { event.stopPropagation(); h.column.resetSize(); }}
                        onKeyDown={(event) => {
                          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                          event.preventDefault();
                          event.stopPropagation();
                          table.setColumnSizing((current) => ({
                            ...current,
                            [h.column.id]: Math.max(48, h.column.getSize() + (event.key === "ArrowRight" ? 16 : -16)),
                          }));
                        }}
                        onMouseDown={h.getResizeHandler()}
                        onTouchStart={h.getResizeHandler()}
                      />
                    ) : null}
                  </Table.Th>
                ))}
              </Table.Tr>
            ))}
          </Table.Thead>
          <Table.Tbody className={loading && !data.length ? "tantalar-grid-loading" : undefined}>
            {loading && !data.length ? (
              Array.from({ length: LOADING_ROWS }, (_, i) => (
                <Table.Tr key={`loading-${i}`} data-stripe={i % 2 === 0 || undefined}>
                  {Array.from({ length: leafCount + (selection ? 1 : 0) + (hasLeading ? 1 : 0) }, (_, j) => (
                    <Table.Td key={j} style={{ padding }}>
                      <Skeleton height={12} radius="sm" />
                    </Table.Td>
                  ))}
                </Table.Tr>
              ))
            ) : (
              table.getRowModel().rows.map((row, index) => {
                const message = rowDetail?.(row.original);
                const values = folded.size ? renderFolded(row.getAllCells()) : null;
                const detail = values || message ? <>{values}{message}</> : null;
                const activate = onRowActivate ? (event: MouseEvent) => { if (!(event.target as HTMLElement).closest("button,a,input,select,textarea,summary,.tantalar-grid-select,.tantalar-grid-leading")) onRowActivate(row.original); } : undefined;
                // The folded values are a part of the row, so they open it too.
                const detailActivates = Boolean(values && activate);
                const stripe = striped(index);
                const checked = rowChecked(row.original) || undefined;
                return <Fragment key={row.id}><Table.Tr
                  data-has-detail={detail ? true : undefined}
                  data-stripe={stripe}
                  data-index={continuous ? continuous.firstIndex + index : undefined}
                  data-testid={rowTestId?.(row.original)}
                  className={onRowActivate ? "tantalar-grid-row-action" : undefined}
                  data-selected={isRowSelected?.(row.original) || undefined}
                  data-checked={checked}
                  aria-selected={isRowSelected ? Boolean(isRowSelected(row.original)) : undefined}
                  aria-label={rowAriaLabel?.(row.original)}
                  tabIndex={onRowActivate ? 0 : undefined}
                  onClick={activate}
                  onKeyDown={onRowActivate ? (event) => {
                    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      onRowActivate(row.original);
                    }
                  } : undefined}
                >
                  {selection ? <Table.Td className="tantalar-grid-select" style={{ padding }}>{rowCheckbox(row.original)}</Table.Td> : null}
                  {hasLeading ? <Table.Td className="tantalar-grid-leading" style={{ padding }}>{renderLeading(row.original)}</Table.Td> : null}
                  {row.getVisibleCells().map((cell) => (
                    <Table.Td
                      key={cell.id}
                      className={cell.column.columnDef.meta?.dataType ? "tantalar-tabular" : undefined}
                      data-lead={cell.column.id === leadColumn || undefined}
                      data-action={!cell.column.accessorFn || undefined}
                      style={{ padding, width: cellWidth(cell.column.id, cell.column.getSize()) }}
                    >
                      {renderCell(cell)}
                    </Table.Td>
                  ))}
                </Table.Tr>
                {detail ? <Table.Tr className="tantalar-grid-detail" data-stripe={stripe} data-checked={checked} data-activatable={detailActivates || undefined} data-selected={isRowSelected?.(row.original) || undefined} onClick={detailActivates ? activate : undefined}><Table.Td colSpan={leafCount + (selection ? 1 : 0) + (hasLeading ? 1 : 0)} style={{ padding }}>{detail}</Table.Td></Table.Tr> : null}
                </Fragment>;
              })
            )}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>}
      {continuous?.after}
      </div>
      {!loading && !pendingQuery && table.getRowModel().rows.length === 0 ? emptyState : null}
      {paginationEnabled && filteredRowCount > 0 ? (
        <div className="tantalar-explorer__pagination" role="group" aria-label={`${ariaLabel ?? testId} pagination`}>
          <Text size="xs" c="dimmed" className="tantalar-tabular" aria-live="polite">
            {pagination.pageIndex * pagination.pageSize + 1}–{Math.min(
              (pagination.pageIndex + 1) * pagination.pageSize,
              filteredRowCount,
            )} of {filteredRowCount}
          </Text>
          {showPageControls ? <div className="tantalar-explorer__page-controls">
            <label className="tantalar-explorer__page-size">
              <NativeSelect
                aria-label="Rows per page"
                size="xs"
                value={String(pagination.pageSize)}
                data={PAGE_SIZES.map(String)}
                onChange={(event) => {
                  table.setPageSize(Number(event.currentTarget.value));
                  table.setPageIndex(0);
                }}
              />
              <Text component="span" size="xs" c="dimmed">per page</Text>
            </label>
            <Button size="compact-sm" variant="default" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>Previous</Button>
            <Button size="compact-sm" variant="default" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>Next</Button>
          </div> : null}
        </div>
      ) : null}
    </Box>
  );
}
