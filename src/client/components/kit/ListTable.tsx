import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMediaQuery } from "../../lib/use-media-query";
import type { CSSProperties, ReactNode } from "react";
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  DollarSign,
  Edit2,
  MoreHorizontal,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { DatePicker } from "../date-input";
import { EmptyState, LoadError, Loading, StatusBadge, useMenuDismiss } from "../ui";
import { defaultCurrency, money } from "../../lib/format";
import { useToast } from "../toast";
import { useDebouncedValue } from "../../lib/use-debounced-value";
import { FEEDBACK_URL } from "../../../shared/app-info";
import {
  allMatchingSelection,
  emptySelection,
  isSelected,
  selectedCount,
  selectedRowsOf,
  staleSelectionMessage,
  toggleRows,
} from "./list-selection";
import type { ServerSelection } from "./list-selection";
import { listUrlStateKey, toListUrlState } from "./list-url-state";
import type { ListUrlState } from "./list-url-state";

/** Primitive top-level values of a row (rawJson and nested objects excluded), lower-cased for matching. */
function rowSearchText(row: unknown): string {
  if (!row || typeof row !== "object") return String(row ?? "").toLowerCase();
  const parts: string[] = [];
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    if (k === "rawJson" || v === null || v === undefined) continue;
    if (typeof v === "string" || typeof v === "number") parts.push(String(v));
  }
  return parts.join(" \u0000 ").toLowerCase();
}

// ---------- Cell Helpers ----------

export function StackedCell({
  primary,
  secondary,
  primaryHref,
  accentBarColor,
  accentBarLabel,
}: {
  primary: ReactNode;
  secondary?: ReactNode;
  primaryHref?: boolean;
  accentBarColor?: string;
  /** What the bar's colour means, for screen readers and as a tooltip. */
  accentBarLabel?: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "stretch", gap: 10 }}>
      {accentBarColor && (
        <span
          {...(accentBarLabel
            ? { role: "img", "aria-label": accentBarLabel, title: accentBarLabel }
            : { "aria-hidden": true })}
          style={{
            width: 3,
            borderRadius: 2,
            background: accentBarColor,
            flex: "none",
          }}
        />
      )}
      <div style={{ minWidth: 0 }}>
        <div className="cell-main" style={primaryHref ? { color: "var(--accent)" } : undefined}>
          {primary}
        </div>
        {secondary !== undefined && secondary !== null && secondary !== "" && (
          <div className="cell-sub">{secondary}</div>
        )}
      </div>
    </div>
  );
}

export function AmountStatusCell({
  amount,
  currency,
  status,
  subtext,
  hasAttachment,
}: {
  amount: number | string | null | undefined;
  currency?: string | null;
  status?: string | null;
  subtext?: ReactNode;
  hasAttachment?: boolean;
}) {
  const cur = currency || undefined;
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
        {hasAttachment && <Paperclip size={13} style={{ color: "var(--text-muted)" }} />}
        <span style={{ fontWeight: 500, color: "var(--ui-navy)", fontSize: 14 }}>
          {money(amount, cur)}
        </span>
        <span style={{ fontSize: 11.5, color: "var(--text-muted)", textTransform: "uppercase" }}>
          {cur}
        </span>
      </div>
      {status && <StatusBadge status={status} />}
      {subtext && <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{subtext}</div>}
    </div>
  );
}

// ---------- Filter & Column Types ----------

export type FilterField = {
  key: string;
  label: string;
  type?: "select" | "text" | "date";
  options?: Array<{ value: string; label: string } | string>;
  placeholder?: string;
  match?: (row: any, filterVal: string) => boolean;
};

export type ListColumn<T> = {
  key: string;
  header: ReactNode;
  subHeader?: ReactNode;
  secondaryHeader?: ReactNode;
  num?: boolean;
  sortable?: boolean;
  width?: string | number;
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
  secondarySortValue?: (row: T) => string | number;
};

export type RowAction<T> = {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onClick: (row: T) => void;
  /** Show the action only for rows where this returns true (e.g. Restore only on archived rows). */
  isVisible?: (row: T) => boolean;
};

/**
 * How the rows of a bulk action were chosen. With `allMatching`, they are every row the server
 * matched ("Select all N matching") except `excluded`: an action the server runs itself can send
 * this, so the server resolves the same list again and refuses if it no longer has `total` rows.
 */
export type BulkSelection =
  | { allMatching: false }
  | {
      allMatching: true;
      /** The page's filters (ListServerMode.filters) when Select all was chosen. */
      filters: Record<string, unknown> | undefined;
      /** The table's search, sort and view when Select all was chosen. */
      query: Omit<ListServerQuery, "page" | "pageSize">;
      /** How many rows matched. */
      total: number;
      /** Keys of the rows unticked since. */
      excluded: string[];
    };

export type BulkAction<T> = {
  label: string;
  icon?: ReactNode;
  danger?: boolean;
  onClick: (selectedRows: T[], clearSelection: () => void, selection: BulkSelection) => void;
  /** Show the action only for these selections (e.g. Edit and Duplicate for one row). */
  isVisible?: (selectedRows: T[]) => boolean;
};

/**
 * A stored visibilityState (the server's and FreshBooks' vis_state: 0 active, 1 deleted, 2 archived)
 * as the table's view: 0 active, 1 archived, 2 deleted. Reading it unmapped showed deleted rows
 * under "archived" and archived ones under "deleted" (R5 payments bug 5).
 */
export function tableVisibility(stored: unknown): number {
  const v = Number(stored) || 0;
  return v === 1 ? 2 : v === 2 ? 1 : v;
}

/** "Currency" → "Currencies", "Status" → "Statuses", "Type" → "Types" (the All option of a filter). */
export function pluralLabel(label: string): string {
  if (/[^aeiou]y$/i.test(label)) return `${label.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/i.test(label)) return `${label}es`;
  return `${label}s`;
}

/** What a server-paged table asks for (ListTableProps.server). */
export type ListServerQuery = {
  search: string;
  sortKey: string | null;
  sortDir: 1 | -1;
  page: number;
  pageSize: number;
  /** The Advanced Search fields (filterFields) that have a value. */
  filters: Record<string, string>;
  /** The Archived / Deleted toggle. */
  view: "active" | "archived" | "deleted";
};

/**
 * A table whose rows the server filters, sorts and pages (large books): `rows` is the current
 * page, `total` every matching row. The table reports its search, sort and page through
 * `onQueryChange`, and "Select all N matching" asks `selectAll` for every matching row.
 */
export type ListServerMode<T> = {
  total: number;
  onQueryChange: (query: ListServerQuery) => void;
  selectAll?: () => Promise<T[]>;
  /**
   * The page's own filters (status, client, dates, a card…), besides the table's search and
   * Advanced Search. A change is a new list: the selection is cleared and paging starts again.
   */
  filters?: Record<string, unknown>;
};

export interface ListTableProps<T> {
  title: string;
  rows: T[];
  columns: ListColumn<T>[];
  rowKey: (row: T, index: number) => string;
  onRowClick?: (row: T) => void;
  /** Shows the square 26x26px green [+] button next to the section title */
  onQuickAdd?: () => void;
  quickAddTitle?: string;
  /** Optional dashed "+ New Expense" / "+ New Entry" full-width button row above table body */
  dashedAddRow?: { label: string; onClick: () => void };
  /** Optional banner row inside table header (e.g. duplicate expense notice) */
  noticeBanner?: ReactNode;
  /** Search & Advanced Search */
  searchPlaceholder?: string;
  showSearch?: boolean;
  advancedLabel?: string;
  filterPredicate?: (row: T, query: string) => boolean;
  filterFields?: FilterField[];
  advancedSearchContent?: ReactNode;
  headerRightExtra?: ReactNode;
  /** Checkboxes & bulk actions */
  selectable?: boolean;
  bulkActions?: BulkAction<T>[];
  onBulkArchive?: (rows: T[]) => void;
  onBulkDelete?: (rows: T[]) => void;
  /** Restore archived or deleted rows: offered for a selection with any (#342). */
  onBulkRestore?: (rows: T[]) => void;
  onBulkMarkPaid?: (rows: T[]) => void;
  onBulkMarkSent?: (rows: T[]) => void;
  /** Floating hover action pill on rows */
  onEditRow?: (row: T) => void;
  onDuplicateRow?: (row: T) => void;
  onAddPaymentRow?: (row: T) => void;
  onArchiveRow?: (row: T) => void;
  /** Restore an archived or deleted row: the row's Restore in place of Archive. */
  onRestoreRow?: (row: T) => void;
  onDeleteRow?: (row: T) => void;
  /** Rows that can't be deleted (an online payment) get no Delete action, alone or in a selection. */
  canDeleteRow?: (row: T) => boolean;
  onSendEmailRow?: (row: T) => void;
  moreRowActions?: RowAction<T>[];
  /** Archived & Deleted toggle + Feedback footer */
  resourceLabel?: string;
  /**
   * The row's view in the table's own terms: 0 active, 1 archived, 2 deleted. Without it, the row's
   * stored visibilityState is read in the server's (FreshBooks') terms, 1 deleted and 2 archived
   * (tableVisibility).
   */
  getVisibilityState?: (row: T) => number | null | undefined;
  showArchivedToggle?: boolean;
  showShareFeedback?: boolean;
  pageSizeDefault?: number;
  loading?: boolean;
  /**
   * The rows failed to load: show "Couldn't load" with Retry in place of the empty state, so a
   * failed request never looks like an empty list.
   */
  loadError?: unknown;
  onRetry?: () => void;
  emptyMessage?: string;
  /**
   * Ask before deleting rows (default false): every delete handler asks itself, with the record's
   * name and whether it can be restored, so the table asking too meant two dialogs (#523).
   */
  confirmDelete?: boolean;
  /** Rows filtered, sorted and paged by the server (see ListServerMode). */
  server?: ListServerMode<T>;
  /** The column sorted first (newest first), when it isn't the first sortable one. */
  defaultSortKey?: string;
  /**
   * Keep the search, sort, page and page size in the URL (list-url-state.ts): `values` are the
   * URL's, `onChange` gets the table's whenever they change (write them with `replace`).
   */
  urlState?: { values: ListUrlState; onChange: (next: ListUrlState) => void };
}

/** How long list search waits after the last keystroke before asking the server. */
export const SEARCH_DEBOUNCE_MS = 250;

/**
 * The row Delete confirmation. Lists with a "deleted" view keep deleted rows there to restore
 * (#523): say so rather than "can't be undone".
 */
export function deleteConfirmMessage(count: number, restorable: boolean): string {
  const what = count === 1 ? "this item" : `${count} items`;
  return restorable
    ? `Delete ${what}? You can restore ${count === 1 ? "it" : "them"} from the deleted view.`
    : `Delete ${what}? This can't be undone.`;
}

/** Narrow touch screens, where a list's last cell is past the right edge (styles.css uses the same). */
const NARROW_TOUCH_QUERY = "(hover: none) and (max-width: 640px)";

export function ListTable<T>({
  title,
  rows,
  columns,
  rowKey,
  onRowClick,
  onQuickAdd,
  quickAddTitle = "Create New",
  dashedAddRow,
  noticeBanner,
  searchPlaceholder = "Search",
  showSearch = true,
  advancedLabel,
  filterPredicate,
  filterFields,
  advancedSearchContent,
  headerRightExtra,
  selectable = true,
  bulkActions,
  onBulkArchive,
  onBulkDelete,
  onBulkRestore,
  onBulkMarkPaid,
  onBulkMarkSent,
  onEditRow,
  onDuplicateRow,
  onAddPaymentRow,
  onArchiveRow,
  onRestoreRow,
  onDeleteRow,
  canDeleteRow,
  onSendEmailRow,
  moreRowActions,
  resourceLabel,
  getVisibilityState,
  showArchivedToggle = true,
  showShareFeedback = false,
  pageSizeDefault = 30,
  loading = false,
  loadError,
  onRetry,
  emptyMessage = "No matching records found.",
  confirmDelete = false,
  server,
  defaultSortKey,
  urlState,
}: ListTableProps<T>) {
  const toast = useToast();
  const rowIdBase = useId();
  const firstSortableKey = defaultSortKey ?? columns.find((c) => c.sortable)?.key ?? null;
  const initialUrl = urlState?.values ?? {};
  const [search, setSearch] = useState(initialUrl.q ?? "");
  const [advOpen, setAdvOpen] = useState(false);
  const [draftFilters, setDraftFilters] = useState<Record<string, string>>({});
  const [appliedFilters, setAppliedFilters] = useState<Record<string, string>>({});
  const [sortKey, setSortKey] = useState<string | null>(() =>
    initialUrl.sort && columns.some((c) => c.sortable && c.key === initialUrl.sort)
      ? initialUrl.sort
      : firstSortableKey,
  );
  const [sortDir, setSortDir] = useState<1 | -1>(initialUrl.dir === "asc" ? 1 : -1);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [openMoreRowKey, setOpenMoreRowKey] = useState<string | null>(null);
  // On narrow touch screens the last cell is off to the right, so the row's action pill goes under
  // the first cell instead, next to the amount and status (#542). Same query as styles.css.
  const pillInFirstCell = useMediaQuery(NARROW_TOUCH_QUERY);
  const [bulkMoreOpen, setBulkMoreOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"active" | "archived" | "deleted">(
    initialUrl.view ?? "active",
  );
  const [page, setPage] = useState(initialUrl.page ?? 1);
  const [pageSize, setPageSize] = useState(initialUrl.per ?? pageSizeDefault);

  // URL state: report the table's search, sort and paging, and follow the URL when it changes
  // from outside (Back, a link to the same page with other params).
  const onUrlChange = urlState?.onChange;
  const tableUrlKey = listUrlStateKey(
    toListUrlState(
      { search, sortKey, sortDir, page, pageSize, view: viewMode },
      { sortKey: firstSortableKey, pageSize: pageSizeDefault },
    ),
  );
  const urlKey = urlState ? listUrlStateKey(urlState.values) : null;
  // What the table last had in step with the URL, and what it has sent that the URL may not show
  // yet (typing runs ahead of the router): those coming back are not changes from outside.
  const syncedKey = useRef(urlKey);
  const sentKeys = useRef<string[]>([]);
  useEffect(() => {
    if (urlKey === null) return;
    const sent = sentKeys.current.indexOf(urlKey);
    if (sent >= 0) {
      sentKeys.current = sentKeys.current.slice(sent + 1);
      return;
    }
    if (urlKey === syncedKey.current) return;
    syncedKey.current = urlKey;
    sentKeys.current = [];
    if (urlKey === tableUrlKey) return;
    const v = urlState!.values;
    setSearch(v.q ?? "");
    setSortKey(
      v.sort && columns.some((c) => c.sortable && c.key === v.sort) ? v.sort : firstSortableKey,
    );
    setSortDir(v.dir === "asc" ? 1 : -1);
    setPage(v.page ?? 1);
    setPageSize(v.per ?? pageSizeDefault);
    setViewMode(v.view ?? "active");
    // Only when the URL changes: the table's own changes go the other way.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlKey]);
  useEffect(() => {
    if (!onUrlChange || tableUrlKey === syncedKey.current) return;
    syncedKey.current = tableUrlKey;
    sentKeys.current = [...sentKeys.current.slice(-20), tableUrlKey];
    onUrlChange(
      toListUrlState(
        { search, sortKey, sortDir, page, pageSize, view: viewMode },
        { sortKey: firstSortableKey, pageSize: pageSizeDefault },
      ),
    );
    // tableUrlKey covers every value read here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableUrlKey, onUrlChange]);

  const defaultVisibilityExtractor = (row: any): number => {
    if (getVisibilityState) {
      const v = getVisibilityState(row);
      if (typeof v === "number") return v;
    }
    const v =
      row?.visibilityState ??
      row?.visibility_state ??
      row?.rawJson?.vis_state ??
      row?.rawJson?.visibility_state ??
      0;
    return tableVisibility(v);
  };

  // Server mode: the server filters, sorts and pages; tell it what this table asks for.
  const onQueryChange = server?.onQueryChange;
  // Typing asks the server once the typing pauses, not once per keystroke (#523); clearing the
  // box shows the whole list straight away.
  const typedSearch = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);
  const serverSearch = search.trim() === "" ? "" : typedSearch;
  const filtersKey = JSON.stringify(
    Object.fromEntries(Object.entries(appliedFilters).filter(([, v]) => Boolean(v))),
  );
  useEffect(() => {
    onQueryChange?.({
      search: serverSearch,
      sortKey,
      sortDir,
      page,
      pageSize,
      filters: JSON.parse(filtersKey) as Record<string, string>,
      view: viewMode,
    });
  }, [onQueryChange, serverSearch, sortKey, sortDir, page, pageSize, filtersKey, viewMode]);
  // Server mode: some rows (from any page), or every matching row except those unticked since.
  const [selection, setSelection] = useState<ServerSelection<T>>(emptySelection);
  const [selectingAll, setSelectingAll] = useState(false);
  // What the list was when Select all was chosen (sent with bulk actions on every matching row).
  const allSnapshot = useRef<Extract<BulkSelection, { allMatching: true }> | null>(null);
  const pageFiltersKey = JSON.stringify(server?.filters ?? null);
  const queryKey = JSON.stringify([search.trim(), sortKey, sortDir, filtersKey, viewMode]);
  const listKey = `${queryKey}|${pageFiltersKey}`;
  const lastListKey = useRef(listKey);
  const lastPageFiltersKey = useRef(pageFiltersKey);
  useEffect(() => {
    // A new search, sort or filter is a new list: what was selected no longer applies.
    if (lastListKey.current === listKey) return;
    lastListKey.current = listKey;
    setSelectedIds(new Set());
    setSelection(emptySelection());
    allSnapshot.current = null;
    // The page's own filters changed (the table resets paging itself for its search and sort).
    if (lastPageFiltersKey.current !== pageFiltersKey) {
      lastPageFiltersKey.current = pageFiltersKey;
      setPage(1);
    }
  }, [listKey, pageFiltersKey]);

  // Filter by active / archived / deleted visibilityState, search text, and advanced filters
  const filteredRows = useMemo(() => {
    if (server) return rows;
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      const vis = defaultVisibilityExtractor(row);
      if (viewMode === "active" && vis !== 0) return false;
      if (viewMode === "archived" && vis !== 1) return false;
      if (viewMode === "deleted" && vis !== 2) return false;

      // Default matching looks at the row's own top-level values plus each column's sort value,
      // never at rawJson or key names (so "paid" doesn't match every row with a paid* field).
      let text: string | null = null;
      const searchText = () => {
        if (text === null) {
          const colVals = columns
            .map((c) => (c.sortValue ? String(c.sortValue(row)) : ""))
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          text = `${rowSearchText(row)} ${colVals}`;
        }
        return text;
      };

      if (q) {
        if (filterPredicate) {
          if (!filterPredicate(row, q)) return false;
        } else if (!searchText().includes(q)) {
          return false;
        }
      }

      if (filterFields) {
        for (const field of filterFields) {
          const val = appliedFilters[field.key];
          if (!val) continue;
          if (field.match) {
            if (!field.match(row, val)) return false;
          } else {
            if (!searchText().includes(val.toLowerCase())) return false;
          }
        }
      }
      return true;
    });
  }, [rows, columns, search, viewMode, appliedFilters, filterPredicate, filterFields]);

  // Sort rows
  const sortedRows = useMemo(() => {
    if (server || !sortKey) return filteredRows;
    const col = columns.find((c) => c.key === sortKey);
    if (!col?.sortValue) return filteredRows;
    return [...filteredRows].sort((a, b) => {
      const av = col.sortValue!(a);
      const bv = col.sortValue!(b);
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      return 0;
    });
  }, [filteredRows, sortKey, sortDir, columns]);

  const total = server ? server.total : sortedRows.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const startIdx = (safePage - 1) * pageSize;
  const pageRows = server ? sortedRows : sortedRows.slice(startIdx, startIdx + pageSize);
  // Fewer rows than the page asked for (a filter changed): back to the last page there is. Not
  // before the server has answered (a total of 0), so a link to page 3 stays on page 3.
  useEffect(() => {
    if (server && !loading && total > 0 && page > pageCount) setPage(pageCount);
  }, [server, loading, total, page, pageCount]);

  const pageRowKeys = pageRows.map((r, i) => rowKey(r, startIdx + i));
  const isRowSelected = (k: string) => (server ? isSelected(selection, k) : selectedIds.has(k));
  const allPageSelected = pageRowKeys.length > 0 && pageRowKeys.every(isRowSelected);
  const allMatching = server ? selection.kind === "all" : false;
  // The key of a row in the Select all answer (rowKey takes the row's index as a fallback only).
  const keyOfMatching = (r: T) => rowKey(r, 0);

  /** Server mode keeps the selected rows themselves: they may be on another page. */
  const toggleServerRows = (keys: string[], on: boolean) => {
    const byKey = new Map(pageRowKeys.map((k, i) => [k, pageRows[i]]));
    setSelection((prev) => toggleRows(prev, keys, on, byKey));
  };

  const toggleSelectAllPage = () => {
    if (server) return toggleServerRows(pageRowKeys, !allPageSelected);
    const next = new Set(selectedIds);
    if (allPageSelected) {
      for (const k of pageRowKeys) next.delete(k);
    } else {
      for (const k of pageRowKeys) next.add(k);
    }
    setSelectedIds(next);
  };

  const toggleSelectRow = (k: string) => {
    if (server) return toggleServerRows([k], !isSelected(selection, k));
    const next = new Set(selectedIds);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setSelectedIds(next);
  };

  const selectedRows = useMemo(() => {
    if (!server) return sortedRows.filter((r, i) => selectedIds.has(rowKey(r, i)));
    return selectedRowsOf(selection, (r) => rowKey(r, 0));
  }, [server, sortedRows, selectedIds, rowKey, selection]);
  const selectedTotal = server ? selectedCount(selection) : selectedRows.length;

  const clearSelection = () => {
    setSelectedIds(new Set());
    setSelection(emptySelection());
    allSnapshot.current = null;
  };

  /** "Select all N matching": every row the server matched, not only this page. */
  const selectAllMatching = async () => {
    if (!server?.selectAll) return;
    setSelectingAll(true);
    const startedFor = listKey;
    try {
      const all = await server.selectAll();
      // The list changed while the answer was on its way: it isn't this list's rows.
      if (lastListKey.current !== startedFor) return;
      setSelection(allMatchingSelection(all, keyOfMatching));
      allSnapshot.current = {
        allMatching: true,
        filters: server.filters,
        query: {
          search: search.trim(),
          sortKey,
          sortDir,
          filters: JSON.parse(filtersKey) as Record<string, string>,
          view: viewMode,
        },
        total: all.length,
        excluded: [],
      };
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't select every row", "error");
    } finally {
      setSelectingAll(false);
    }
  };

  /**
   * Run a bulk action on the selected rows. On "every matching row", the server is asked for the
   * list again first: if it changed, nothing runs (bulk actions never reach rows no longer listed).
   */
  const runBulk = async (fn: (rows: T[], selection: BulkSelection) => unknown) => {
    if (!server || selection.kind !== "all" || !allSnapshot.current) {
      return fn(selectedRows, { allMatching: false });
    }
    const current = selection;
    const snapshot = { ...allSnapshot.current, excluded: [...current.excluded] };
    let fresh: T[];
    try {
      fresh = server.selectAll ? await server.selectAll() : current.rows;
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't check the selection", "error");
      return;
    }
    const stale = staleSelectionMessage(current.keys, fresh.map(keyOfMatching));
    if (stale) {
      toast(stale, "error");
      clearSelection();
      return;
    }
    return fn(
      fresh.filter((r) => !current.excluded.has(keyOfMatching(r))),
      snapshot,
    );
  };

  /** Run a (possibly async) handler and surface failures instead of leaving an unhandled rejection. */
  const runSafely = (fn: () => unknown) => {
    try {
      const result = fn();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).catch((err: unknown) =>
          toast(err instanceof Error ? err.message : "Something went wrong", "error"),
        );
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Something went wrong", "error");
    }
  };

  const confirmed = (count: number) =>
    !confirmDelete || window.confirm(deleteConfirmMessage(count, showArchivedToggle));

  // A deleted row is restored, not deleted again; an archived or deleted one isn't archived (#342).
  const deletable = (row: T) =>
    Boolean(onDeleteRow || onBulkDelete) &&
    defaultVisibilityExtractor(row) !== 2 &&
    (!canDeleteRow || canDeleteRow(row));
  const isActiveRow = (row: T) => defaultVisibilityExtractor(row) === 0;

  const deleteOne = (row: T) => {
    if (!onDeleteRow || !confirmed(1)) return;
    runSafely(() => onDeleteRow(row));
  };

  const canArchive = Boolean(onBulkArchive || onArchiveRow);
  const canRestore = Boolean(onBulkRestore || onRestoreRow);

  /** The bulk bar's actions for this selection, in order: the page's own or the default set. */
  const bulkBarActions = (): BulkBarAction[] => {
    if (bulkActions) {
      return pinRestore(
        bulkActions.filter((ba) => !ba.isVisible || ba.isVisible(selectedRows)),
      ).map((ba) => ({
        key: `page:${ba.label}`,
        label: ba.label,
        icon: ba.icon,
        danger: ba.danger,
      }));
    }
    const items: BulkBarAction[] = [];
    if (onEditRow && selectedRows.length === 1)
      items.push({ key: "edit", label: "Edit", icon: <Edit2 size={13} /> });
    if (onBulkMarkPaid)
      items.push({ key: "mark-paid", label: "Mark as Paid", icon: <CheckCircle2 size={13} /> });
    if (onBulkMarkSent)
      items.push({ key: "mark-sent", label: "Mark as Sent", icon: <Send size={13} /> });
    // Archive only active rows, Restore archived or deleted ones (#342).
    if (canArchive && selectedRows.some(isActiveRow))
      items.push({ key: "archive", label: "Archive", icon: <Archive size={13} /> });
    if (canRestore && selectedRows.some((r) => !isActiveRow(r)))
      items.push({ key: "restore", label: "Restore", icon: <RotateCcw size={13} /> });
    if ((onBulkDelete || onDeleteRow) && selectedRows.every(deletable))
      items.push({ key: "delete", label: "Delete", icon: <Trash2 size={13} />, danger: true });
    return items;
  };

  /** Run a bulk bar action picked from the bar or its "More" menu. */
  const runBulkBarAction = (key: string) => {
    if (key.startsWith("page:")) {
      const ba = bulkActions?.find((a) => `page:${a.label}` === key);
      if (ba) runSafely(() => runBulk((rows, sel) => ba.onClick(rows, clearSelection, sel)));
      return;
    }
    if (key === "edit" && onEditRow) {
      onEditRow(selectedRows[0]);
      clearSelection();
    } else if (key === "mark-paid" && onBulkMarkPaid) {
      runSafely(() =>
        runBulk((rows) => {
          onBulkMarkPaid(rows);
          clearSelection();
        }),
      );
    } else if (key === "mark-sent" && onBulkMarkSent) {
      runSafely(() =>
        runBulk((rows) => {
          onBulkMarkSent(rows);
          clearSelection();
        }),
      );
    } else if (key === "archive") {
      runSafely(() =>
        runBulk((selected) => {
          const rowsToArchive = selected.filter(isActiveRow);
          if (onBulkArchive) runSafely(() => onBulkArchive(rowsToArchive));
          else if (onArchiveRow) rowsToArchive.forEach((r) => runSafely(() => onArchiveRow(r)));
          clearSelection();
        }),
      );
    } else if (key === "restore") {
      runSafely(() =>
        runBulk((selected) => {
          const rowsToRestore = selected.filter((r) => !isActiveRow(r));
          if (onBulkRestore) runSafely(() => onBulkRestore(rowsToRestore));
          else if (onRestoreRow) rowsToRestore.forEach((r) => runSafely(() => onRestoreRow(r)));
          clearSelection();
        }),
      );
    } else if (key === "delete") {
      if (!confirmed(selectedTotal)) return;
      runSafely(() =>
        runBulk((rowsToDelete) => {
          if (onBulkDelete) runSafely(() => onBulkDelete(rowsToDelete));
          else if (onDeleteRow) rowsToDelete.forEach((r) => runSafely(() => onDeleteRow(r)));
          clearSelection();
        }),
      );
    }
  };

  // Currency filter options come from the records themselves (plus the business currency), never a fixed list.
  const rowCurrencies = useMemo(() => {
    const set = new Set<string>();
    const base = defaultCurrency();
    if (base) set.add(base);
    for (const r of rows as Array<Record<string, unknown>>) {
      const code = r?.currencyCode ?? r?.currency_code ?? r?.currency;
      if (typeof code === "string" && code) set.add(code.toUpperCase());
    }
    return Array.from(set).sort();
  }, [rows]);

  const activeFilterEntries = Object.entries(appliedFilters).filter(([, v]) => Boolean(v));

  const hasRowHoverActions = Boolean(
    onEditRow ||
    onDuplicateRow ||
    onAddPaymentRow ||
    onArchiveRow ||
    onRestoreRow ||
    onDeleteRow ||
    onSendEmailRow ||
    (moreRowActions && moreRowActions.length > 0),
  );

  const effectiveResourceLabel = resourceLabel || title.replace(/^All\s+/i, "").trim() || "Items";

  return (
    <section className="ui-table-section">
      {/* Archived/Deleted Mode Banner */}
      {viewMode !== "active" && (
        <div
          className="notice mb"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span>
            Viewing <strong>{viewMode}</strong> {effectiveResourceLabel.toLowerCase()}.
          </span>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setViewMode("active");
              setPage(1);
            }}
          >
            Back to Active {effectiveResourceLabel}
          </button>
        </div>
      )}

      {/* Title Bar + Combined Search / Advanced Search Pill */}
      <div className="ui-table-titlebar">
        <div className="ui-table-title-left">
          <h2>{title}</h2>
          {onQuickAdd && (
            <button
              type="button"
              className="ui-quick-add-btn"
              title={quickAddTitle}
              aria-label={quickAddTitle}
              onClick={onQuickAdd}
            >
              <Plus />
            </button>
          )}
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            minWidth: 0,
            maxWidth: "100%",
          }}
        >
          {headerRightExtra}
          {showSearch && (
            <search className="ui-search-pill">
              <div className="ui-search-pill-input">
                <Search />
                <input
                  type="search"
                  placeholder={searchPlaceholder}
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                />
                {search && (
                  <button
                    type="button"
                    style={{
                      border: 0,
                      background: "transparent",
                      padding: 0,
                      cursor: "pointer",
                      color: "var(--text-faint)",
                      display: "grid",
                    }}
                    onClick={() => {
                      setSearch("");
                      setPage(1);
                    }}
                    aria-label="Clear search"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`ui-search-pill-btn ${advOpen || activeFilterEntries.length > 0 ? "active" : ""}`}
                onClick={() => setAdvOpen((v) => !v)}
                title="Advanced Search"
              >
                <SlidersHorizontal size={14} />
                {advancedLabel && <span>{advancedLabel}</span>}
                <ChevronDown size={13} />
              </button>
            </search>
          )}
        </div>
      </div>

      {/* Active Filter Chips */}
      {activeFilterEntries.length > 0 && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
          <span style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 600 }}>
            Filters:
          </span>
          {activeFilterEntries.map(([k, v]) => {
            const fDef = filterFields?.find((f) => f.key === k);
            return (
              <span
                key={k}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  background: "var(--accent-soft)",
                  color: "var(--accent)",
                  border: "1px solid var(--accent-border)",
                  borderRadius: 999,
                  padding: "3px 10px",
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                {fDef?.label ?? k}: {v}
                <button
                  type="button"
                  style={{
                    border: 0,
                    background: "transparent",
                    cursor: "pointer",
                    padding: 0,
                    color: "inherit",
                    display: "grid",
                  }}
                  onClick={() => {
                    const next = { ...appliedFilters };
                    delete next[k];
                    setAppliedFilters(next);
                    setDraftFilters(next);
                    setPage(1);
                  }}
                >
                  <X size={13} />
                </button>
              </span>
            );
          })}
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setAppliedFilters({});
              setDraftFilters({});
              setPage(1);
            }}
          >
            Clear All
          </button>
        </div>
      )}

      {/* Collapsible Advanced Search Multi-Field Panel */}
      {advOpen && (
        <div className="adv-panel">
          {advancedSearchContent ? (
            advancedSearchContent
          ) : (
            <>
              <div className="adv-grid">
                {(
                  filterFields ?? [
                    {
                      key: "status",
                      label: "Status",
                      type: "select",
                      options: [
                        "Draft",
                        "Sent",
                        "Viewed",
                        "Paid",
                        "Overdue",
                        "Accepted",
                        "Invoiced",
                      ],
                    },
                    {
                      key: "currency",
                      label: "Currency",
                      type: "select",
                      options: rowCurrencies,
                    },
                    {
                      key: "date",
                      label: "Date / Year",
                      type: "text",
                      placeholder: `e.g. ${new Date().getFullYear()}`,
                    },
                  ]
                ).map((field) => (
                  <div className="field" key={field.key}>
                    <label htmlFor={`${rowIdBase}-adv-${field.key}`}>{field.label}</label>
                    {field.type === "select" || field.options ? (
                      <select
                        id={`${rowIdBase}-adv-${field.key}`}
                        className="select"
                        value={draftFilters[field.key] ?? ""}
                        onChange={(e) =>
                          setDraftFilters((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      >
                        <option value="">All {pluralLabel(field.label)}</option>
                        {(field.options ?? []).map((opt) => {
                          const o = typeof opt === "string" ? { value: opt, label: opt } : opt;
                          return (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          );
                        })}
                      </select>
                    ) : field.type === "date" ? (
                      <DatePicker
                        aria-label={field.label}
                        value={draftFilters[field.key] ?? ""}
                        onChange={(v) => setDraftFilters((prev) => ({ ...prev, [field.key]: v }))}
                      />
                    ) : (
                      <input
                        id={`${rowIdBase}-adv-${field.key}`}
                        className="input"
                        aria-label={field.label}
                        placeholder={field.placeholder ?? `Filter by ${field.label.toLowerCase()}…`}
                        value={draftFilters[field.key] ?? ""}
                        onChange={(e) =>
                          setDraftFilters((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setDraftFilters({});
                    setAppliedFilters({});
                    setAdvOpen(false);
                    setPage(1);
                  }}
                >
                  Reset
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => {
                    setAppliedFilters({ ...draftFilters });
                    setAdvOpen(false);
                    setPage(1);
                  }}
                >
                  Apply
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Contextual Bulk Action Bar when rows are selected */}
      {selectable && selectedTotal > 0 && (
        <div className="ui-bulk-bar">
          <span className="ui-bulk-count" role="status">
            Selected: {selectedTotal.toLocaleString()}
            {allMatching && selection.kind === "all" && selection.excluded.size > 0 && (
              <span className="muted" style={{ fontWeight: 400 }}>
                {" "}
                (all {selection.keys.size.toLocaleString()} matching except{" "}
                {selection.excluded.size.toLocaleString()})
              </span>
            )}
          </span>
          {server?.selectAll && !allMatching && allPageSelected && total > selectedTotal && (
            <button
              type="button"
              className="btn sm ghost"
              disabled={selectingAll}
              onClick={() => void selectAllMatching()}
            >
              {selectingAll ? "Selecting…" : `Select all ${total.toLocaleString()} matching`}
            </button>
          )}
          {(() => {
            const { inline, overflow } = splitBulkActions(bulkBarActions());
            const renderInline = (item: BulkBarAction) => (
              <button
                key={item.key}
                type="button"
                className={`btn sm ${item.danger ? "danger" : ""}`}
                onClick={() => runBulkBarAction(item.key)}
              >
                {item.icon}
                {item.label}
              </button>
            );
            return (
              <>
                {inline.map(renderInline)}
                {overflow.length > 0 && (
                  <MoreMenu
                    open={bulkMoreOpen}
                    onToggle={() => setBulkMoreOpen((o) => !o)}
                    onClose={() => setBulkMoreOpen(false)}
                    label="More Bulk Actions"
                    triggerClassName="btn sm"
                    triggerContent={
                      <>
                        <MoreHorizontal size={13} aria-hidden="true" /> More
                      </>
                    }
                    menuStyle={{ left: 0, right: "auto" }}
                  >
                    {overflow.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        role="menuitem"
                        style={item.danger ? { color: "var(--red)" } : undefined}
                        onClick={() => runBulkBarAction(item.key)}
                      >
                        {item.icon}
                        {item.label}
                      </button>
                    ))}
                  </MoreMenu>
                )}
              </>
            );
          })()}
          <button
            type="button"
            className="btn ghost sm"
            style={{ marginLeft: "auto" }}
            onClick={clearSelection}
          >
            Clear
          </button>
        </div>
      )}

      {/* Table */}
      <div className="table-wrap">
        <table className="tbl ui-table">
          <thead>
            <tr>
              {selectable && (
                <th style={{ width: 36, paddingRight: 4 }}>
                  <input
                    type="checkbox"
                    className="ui-checkbox"
                    checked={allPageSelected}
                    onChange={toggleSelectAllPage}
                    aria-label="Select all rows on page"
                  />
                </th>
              )}
              {columns.map((c) => {
                const isSorted = sortKey === c.key;
                const rawSub = c.subHeader ?? c.secondaryHeader;
                const cleanHeader =
                  typeof c.header === "string" && rawSub
                    ? c.header.replace(/\s*\/\s*$/, "")
                    : c.header;
                const cleanSub =
                  typeof rawSub === "string" ? rawSub.replace(/^\s*\/\s*/, "") : rawSub;
                return (
                  <th
                    key={c.key}
                    style={c.width ? { width: c.width } : undefined}
                    className={`${c.num ? "num" : ""} ${c.sortable ? "sortable" : ""}`}
                    aria-sort={
                      c.sortable
                        ? isSorted
                          ? sortDir === 1
                            ? "ascending"
                            : "descending"
                          : "none"
                        : undefined
                    }
                  >
                    {c.sortable ? (
                      // A real button, so the sort can be changed from the keyboard (#523).
                      <button
                        type="button"
                        className={`th-sort${isSorted ? " th-active" : ""}`}
                        onClick={() => {
                          if (sortKey === c.key) setSortDir((d) => (d === 1 ? -1 : 1));
                          else {
                            setSortKey(c.key);
                            setSortDir(-1);
                          }
                        }}
                      >
                        {cleanHeader}
                        {isSorted && (
                          <span className="arrow" aria-hidden="true">
                            {sortDir === 1 ? "▲" : "▼"}
                          </span>
                        )}
                      </button>
                    ) : (
                      <span>{cleanHeader}</span>
                    )}
                    {cleanSub && (
                      <>
                        {" / "}
                        <div style={{ fontWeight: 400, color: "var(--text-muted)", marginTop: 1 }}>
                          {cleanSub}
                        </div>
                      </>
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>

          {(noticeBanner || dashedAddRow) && (
            <tbody>
              <tr style={{ cursor: "default", background: "transparent" }}>
                <td
                  colSpan={columns.length + (selectable ? 1 : 0)}
                  style={{ padding: "6px 0 4px", borderBottom: 0 }}
                >
                  {noticeBanner && <div style={{ margin: "2px 0 6px" }}>{noticeBanner}</div>}
                  {dashedAddRow && (
                    <button
                      type="button"
                      className="ui-dashed-add-row"
                      onClick={dashedAddRow.onClick}
                    >
                      <Plus size={16} />
                      <span>{dashedAddRow.label}</span>
                    </button>
                  )}
                </td>
              </tr>
            </tbody>
          )}

          {!loading && pageRows.length > 0 && (
            <tbody>
              {pageRows.map((row, idx) => {
                const rk = rowKey(row, startIdx + idx);
                const isSel = isRowSelected(rk);
                // The row's action pill: over the last cell (on hover on wide screens), or under the
                // first cell on narrow touch screens. Only ever one, so Tab, screen readers and
                // tests meet one set of buttons.
                const rowPill = (placement: "first" | "last") => (
                  <div
                    className={`ui-row-hover-pill ui-row-hover-pill-${placement}`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {onEditRow && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Edit"
                        onClick={() => onEditRow(row)}
                      >
                        <Edit2 />
                      </button>
                    )}
                    {onDuplicateRow && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Duplicate"
                        onClick={() => onDuplicateRow(row)}
                      >
                        <Copy />
                      </button>
                    )}
                    {onAddPaymentRow && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Add Payment"
                        onClick={() => onAddPaymentRow(row)}
                      >
                        <DollarSign />
                      </button>
                    )}
                    {onArchiveRow && isActiveRow(row) && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Archive"
                        onClick={() => onArchiveRow(row)}
                      >
                        <Archive />
                      </button>
                    )}
                    {onRestoreRow && !isActiveRow(row) && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Restore"
                        onClick={() => onRestoreRow(row)}
                      >
                        <RotateCcw />
                      </button>
                    )}
                    {onDeleteRow && deletable(row) && !moreRowActions && !onSendEmailRow && (
                      <button
                        type="button"
                        className="ui-row-hover-btn"
                        title="Delete"
                        onClick={() => deleteOne(row)}
                      >
                        <Trash2 />
                      </button>
                    )}
                    {(moreRowActions ||
                      onSendEmailRow ||
                      (onDeleteRow && (moreRowActions || onSendEmailRow))) && (
                      <MoreMenu
                        open={openMoreRowKey === rk}
                        onToggle={() => setOpenMoreRowKey((k) => (k === rk ? null : rk))}
                        onClose={() => setOpenMoreRowKey((k) => (k === rk ? null : k))}
                      >
                        {onSendEmailRow && (
                          <button type="button" role="menuitem" onClick={() => onSendEmailRow(row)}>
                            <Send size={14} /> Send by Email
                          </button>
                        )}
                        {(moreRowActions ?? [])
                          .filter((act) => !act.isVisible || act.isVisible(row))
                          .map((act) => (
                            <button
                              key={act.label}
                              type="button"
                              role="menuitem"
                              style={act.danger ? { color: "var(--red)" } : undefined}
                              onClick={() => act.onClick(row)}
                            >
                              {act.icon}
                              {act.label}
                            </button>
                          ))}
                        {onDeleteRow && deletable(row) && (
                          <button
                            type="button"
                            role="menuitem"
                            style={{ color: "var(--red)" }}
                            onClick={() => deleteOne(row)}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        )}
                      </MoreMenu>
                    )}
                  </div>
                );
                return (
                  <tr
                    key={rk}
                    className={isSel ? "selected" : ""}
                    onClick={() => onRowClick?.(row)}
                  >
                    {selectable && (
                      <td
                        style={{ width: 36, paddingRight: 4, verticalAlign: "middle" }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          className="ui-checkbox"
                          checked={isSel}
                          onChange={() => toggleSelectRow(rk)}
                          aria-label={`Select row ${idx + 1}`}
                        />
                      </td>
                    )}
                    {columns.map((c, colIdx) => {
                      const isLastCol = colIdx === columns.length - 1;
                      // Keyboard users open the row with a real button in its first cell: hidden
                      // until focused, named "Open" plus that cell's text.
                      const openControl = colIdx === 0 && onRowClick;
                      const openId = `${rowIdBase}-open-${idx}`;
                      return (
                        <td
                          key={c.key}
                          style={c.width ? { width: c.width } : undefined}
                          className={`${c.num ? "num" : ""} ${isLastCol && hasRowHoverActions ? "ui-row-hover-cell" : ""} ${openControl ? "ui-row-open-cell" : ""}`}
                        >
                          {openControl ? (
                            <>
                              <button
                                type="button"
                                className="ui-row-open"
                                id={openId}
                                aria-labelledby={`${openId} ${openId}-label`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onRowClick(row);
                                }}
                              >
                                Open
                              </button>
                              <span id={`${openId}-label`} style={{ display: "contents" }}>
                                {c.render(row)}
                              </span>
                            </>
                          ) : (
                            c.render(row)
                          )}
                          {hasRowHoverActions &&
                            (pillInFirstCell ? colIdx === 0 : isLastCol) &&
                            rowPill(pillInFirstCell ? "first" : "last")}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          )}
        </table>

        {loading && <Loading />}
        {!loading && pageRows.length === 0 && loadError ? (
          <LoadError what={effectiveResourceLabel.toLowerCase()} onRetry={onRetry} />
        ) : null}
        {!loading && pageRows.length === 0 && !loadError && <EmptyState message={emptyMessage} />}
      </div>

      {/* Pagination Footer (1-30 of 610 with page-range select dropdown) */}
      {total > 0 && (
        <div className="pagination">
          {pageCount > 1 ? (
            <>
              <select
                className="select"
                style={{ height: 30, padding: "0 8px", fontWeight: 700 }}
                value={safePage}
                onChange={(e) => setPage(Number(e.target.value))}
                aria-label="Page range"
              >
                {Array.from({ length: pageCount }, (_, i) => {
                  const s = i * pageSize + 1;
                  const e = Math.min(total, (i + 1) * pageSize);
                  return (
                    <option key={i + 1} value={i + 1}>
                      {s}–{e}
                    </option>
                  );
                })}
              </select>
              <span>
                of <strong>{total}</strong>
              </span>
            </>
          ) : (
            <span>
              <strong>1–{total}</strong> of <strong>{total}</strong>
            </span>
          )}
          <div className="spacer" />
          {total > 15 && (
            <>
              <span className="muted" style={{ fontSize: 12.5 }}>
                Per page:
              </span>
              <select
                className="select"
                aria-label="Items per page"
                style={{ height: 30, padding: "0 8px" }}
                value={pageSize}
                onChange={(e) => {
                  setPageSize(Number(e.target.value));
                  setPage(1);
                }}
              >
                {[15, 30, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </>
          )}
          {pageCount > 1 && (
            <>
              <button
                type="button"
                className="page-btn"
                disabled={safePage <= 1}
                onClick={() => setPage(safePage - 1)}
                aria-label="Previous page"
              >
                <ChevronLeft size={15} />
              </button>
              <button
                type="button"
                className="page-btn"
                disabled={safePage >= pageCount}
                onClick={() => setPage(safePage + 1)}
                aria-label="Next page"
              >
                <ChevronRight size={15} />
              </button>
            </>
          )}
        </div>
      )}

      {/* Centered "View Archived <Resource>" button + "or deleted" below */}
      {showArchivedToggle && (
        <div className="ui-archived-footer">
          <button
            type="button"
            className="ui-view-archived-btn"
            onClick={() => {
              setViewMode((m) => (m === "archived" ? "active" : "archived"));
              setPage(1);
            }}
          >
            {viewMode === "archived" ? (
              <>
                <RotateCcw size={13} style={{ marginRight: 6, verticalAlign: "-2px" }} />
                View Active {effectiveResourceLabel}
              </>
            ) : (
              `View Archived ${effectiveResourceLabel}`
            )}
          </button>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            or{" "}
            <button
              type="button"
              style={{
                border: 0,
                background: "transparent",
                padding: 0,
                color: "var(--text-muted)",
                textDecoration: "underline",
                cursor: "pointer",
                font: "inherit",
              }}
              onClick={() => {
                setViewMode((m) => (m === "deleted" ? "active" : "deleted"));
                setPage(1);
              }}
            >
              {viewMode === "deleted" ? "active" : "deleted"}
            </button>
          </div>
        </div>
      )}

      {/* Feedback footer: opens the project's issue tracker */}
      {showShareFeedback && (
        <div className="ui-share-feedback">
          We’d like to hear your thoughts on how we can make {effectiveResourceLabel} better.{" "}
          <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer">
            Share Feedback
          </a>
        </div>
      )}
    </section>
  );
}

/** One action in the bulk bar: a button, or an item in its "More" menu. */
export type BulkBarAction = {
  key: string;
  label: string;
  icon?: ReactNode;
  danger?: boolean;
};

/** How many bulk actions stay in view before the rest go into the "More" menu. */
export const BULK_BAR_INLINE = 4;

/**
 * Keep the bulk bar to a few buttons, as FreshBooks does, so nothing runs off the edge (#346):
 * with more than `max + 1` actions, the first `max` stay in view and the rest go into "More". The
 * danger action (Delete) is always last, in the menu when there is one.
 */
export function splitBulkActions<A>(
  items: A[],
  max: number = BULK_BAR_INLINE,
): { inline: A[]; overflow: A[] } {
  if (items.length <= max + 1) return { inline: items, overflow: [] };
  return { inline: items.slice(0, max), overflow: items.slice(max) };
}

/**
 * Restore comes first: in an archived or deleted view it's the action you came for, so it never
 * hides in the "More" menu.
 */
export function pinRestore<A extends { label: string }>(items: A[]): A[] {
  return [
    ...items.filter((a) => a.label === "Restore"),
    ...items.filter((a) => a.label !== "Restore"),
  ];
}

/**
 * A "More Actions" menu (WAI-ARIA menu button), on a row's hover pill or the bulk bar: the trigger
 * says whether it's open (aria-expanded), focus goes to the first item, arrow keys and Home / End
 * move between the items, Escape or picking an item closes it and puts focus back on the trigger,
 * and a click outside or Tab out of it closes it (useMenuDismiss).
 */
function MoreMenu({
  open,
  onToggle,
  onClose,
  children,
  label = "More Actions",
  triggerClassName = "ui-row-hover-btn",
  triggerContent = <MoreHorizontal aria-hidden="true" />,
  menuStyle,
}: {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  children: ReactNode;
  label?: string;
  triggerClassName?: string;
  triggerContent?: ReactNode;
  menuStyle?: CSSProperties;
}) {
  const ref = useMenuDismiss(open, onClose);
  return (
    <div style={{ position: "relative" }} ref={ref}>
      <button
        type="button"
        className={triggerClassName}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={onToggle}
      >
        {triggerContent}
      </button>
      {open && (
        <div
          className="menu"
          role="menu"
          aria-label={label}
          style={{ right: 0, top: "calc(100% + 4px)", minWidth: 180, ...menuStyle }}
          onClick={onClose}
        >
          {children}
        </div>
      )}
    </div>
  );
}
