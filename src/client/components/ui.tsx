import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { ChevronDown, Inbox, Search } from "lucide-react";

// ---------- Page header ----------
export function PageHeader({
  title,
  description,
  actions,
  back,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  back?: ReactNode;
}) {
  return (
    <div>
      {back}
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="actions">{actions}</div>}
      </div>
    </div>
  );
}

// ---------- Status badge ----------
const STATUS_COLORS: Record<string, string> = {
  paid: "green",
  reconciled: "green",
  "in progress": "amber",
  unmatched: "amber",
  "auto-paid": "green",
  accepted: "green",
  completed: "green",
  signed: "green",
  "awaiting countersignature": "amber",
  active: "green",
  connected: "green",
  "reconnect needed": "red",
  "removed at the bank login": "amber",
  overdue: "red",
  declined: "red",
  disputed: "red",
  sent: "amber",
  viewed: "amber",
  partial: "amber",
  "partially paid": "amber",
  "deposit paid": "amber",
  "partially refunded": "amber",
  unpaid: "amber",
  pending: "amber",
  draft: "gray",
  inactive: "gray",
  "non-billable": "gray",
  outstanding: "blue",
  invoiced: "blue",
  billable: "blue",
};

export function StatusBadge({ status }: { status: string | null | undefined }) {
  if (!status) return <span className="faint">—</span>;
  const key = status.toLowerCase();
  const color = STATUS_COLORS[key] ?? "gray";
  return <span className={`badge ${color}`}>{status}</span>;
}

// ---------- Empty state ----------
export function EmptyState({ message = "No records to show." }: { message?: string }) {
  return (
    <div className="empty">
      <Inbox />
      <p>{message}</p>
    </div>
  );
}

/**
 * A list or panel whose data failed to load. Shown in place of the empty state and zero totals,
 * so a failed request never looks like empty books (#523).
 */
export function LoadError({ what, onRetry }: { what?: string; onRetry?: () => void }) {
  return (
    <div className="empty load-error" role="alert">
      <p>Couldn't load {what || "this"}.</p>
      {onRetry && (
        <button type="button" className="btn sm" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Loading() {
  return <div className="spinner">Loading…</div>;
}

// ---------- Quick search ----------
export function QuickSearch({
  value,
  onChange,
  placeholder = "Search",
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <div className="search-wrap">
      <Search />
      <input
        className="input"
        placeholder={placeholder}
        aria-label={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

// ---------- Dropdown menu ----------
// useLayoutEffect warns during SSR; menus only open in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const MENU_ITEMS = ".menu a[href], .menu button:not([disabled]), .menu [role=menuitem]";

/** The button that opens the menu inside `root`. */
function menuTrigger(root: HTMLElement) {
  return (
    root.querySelector<HTMLElement>("[aria-expanded]") ??
    root.querySelector<HTMLElement>("button:not(.menu button)")
  );
}

/**
 * Gives a `role="menu"` popup's items their roles (WAI-ARIA menu pattern): every link and button
 * is a `menuitem`, out of the Tab order (the arrow keys move between them), and a `.sep` is a
 * separator. Menus rendered from arbitrary children (Dropdown) get their roles this way.
 */
export function markMenuItems(menu: HTMLElement) {
  for (const el of menu.querySelectorAll<HTMLElement>("a[href], button")) {
    if (!el.hasAttribute("role")) el.setAttribute("role", "menuitem");
    el.tabIndex = -1;
  }
  for (const el of menu.querySelectorAll<HTMLElement>(".sep")) {
    if (!el.hasAttribute("role")) el.setAttribute("role", "separator");
  }
}

/** The item to move to for a menu key (arrows wrap; Home / End), or null for any other key. */
export function nextMenuIndex(key: string, at: number, count: number): number | null {
  if (count === 0) return null;
  if (key === "ArrowDown") return (at + 1) % count;
  if (key === "ArrowUp") return (at <= 0 ? count : at) - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * Keyboard and pointer dismissal for a dropdown menu (the `.menu` inside the returned ref's
 * element), following the WAI-ARIA menu button pattern: a click outside, Escape, or focus moving
 * out of it (Tab) closes it; Escape, or picking an item, puts focus back on the button that opened
 * it; the up / down arrows move between the items and Home / End go to the first / last. A
 * `role="menu"` popup gets `menuitem` roles on its items and focus on its first item when it opens.
 */
export function useMenuDismiss<T extends HTMLElement = HTMLDivElement>(
  open: boolean,
  close: () => void,
) {
  const ref = useRef<T>(null);
  const closeRef = useRef(close);
  // Why the menu closed: a click elsewhere or Tab moves focus on its own; anything else (Escape,
  // an item picked) returns it to the trigger.
  const closedBy = useRef<"outside" | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);
  // A layout effect, so focus is back on the trigger before a dialog the item opened records
  // where to return focus to when it closes.
  useIsoLayoutEffect(() => {
    const root = ref.current;
    if (open) {
      wasOpen.current = true;
      closedBy.current = null;
      const menu = root?.querySelector<HTMLElement>('.menu[role="menu"]');
      if (!menu) return;
      markMenuItems(menu);
      if (!menu.contains(document.activeElement)) {
        menu.querySelector<HTMLElement>(MENU_ITEMS.replaceAll(".menu ", ""))?.focus();
      }
      // Items that render later (loaded on open) get their roles too.
      const observer = new MutationObserver(() => markMenuItems(menu));
      observer.observe(menu, { childList: true, subtree: true });
      return () => observer.disconnect();
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    if (closedBy.current === "outside" || !root) return;
    const active = document.activeElement;
    if (!active || active === document.body || root.contains(active)) menuTrigger(root)?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const root = ref.current;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        closedBy.current = "outside";
        closeRef.current();
      }
    };
    // Tab (or anything else) moved focus out of the menu: close it, so it isn't left open and
    // deaf to Escape. A focus change to nowhere (relatedTarget null, e.g. Safari clicking a
    // button) is ignored, so an item's click still lands.
    const onFocusOut = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to && ref.current && !ref.current.contains(to)) {
        closedBy.current = "outside";
        closeRef.current();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      const root = ref.current;
      if (!root || !root.contains(document.activeElement)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
        menuTrigger(root)?.focus();
        return;
      }
      const items = Array.from(root.querySelectorAll<HTMLElement>(MENU_ITEMS)).filter(
        (el) => !el.matches(":disabled, [aria-disabled=true]"),
      );
      // Only from the trigger or an item: a field inside a filter panel keeps its own keys.
      const active = document.activeElement as HTMLElement;
      if (active !== menuTrigger(root) && !items.includes(active)) return;
      const next = nextMenuIndex(
        e.key,
        items.indexOf(document.activeElement as HTMLElement),
        items.length,
      );
      if (next === null) return;
      e.preventDefault();
      items[next].focus();
    };
    root?.addEventListener("focusout", onFocusOut);
    document.addEventListener("mousedown", onDown);
    // Capture, so Escape closes the menu before a surrounding dialog sees it.
    document.addEventListener("keydown", onKey, true);
    return () => {
      root?.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return ref;
}

/**
 * Keyboard support for a `role="tablist"` (ARIA tabs pattern): Left/Right (and Up/Down) move to
 * the previous/next tab, Home/End to the first/last, wrapping around; the tab moved to is focused
 * and selected (clicked). Pair it with a roving tabIndex: 0 on the selected tab, -1 on the rest.
 */
export function onTabListKeyDown(e: ReactKeyboardEvent<HTMLElement>) {
  const tabs = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])'),
  );
  const at = tabs.indexOf(e.target as HTMLElement);
  if (at === -1 || tabs.length === 0) return;
  const n = tabs.length;
  const next =
    e.key === "ArrowRight" || e.key === "ArrowDown"
      ? (at + 1) % n
      : e.key === "ArrowLeft" || e.key === "ArrowUp"
        ? (at - 1 + n) % n
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? n - 1
            : -1;
  if (next === -1) return;
  e.preventDefault();
  tabs[next].focus();
  tabs[next].scrollIntoView?.({ block: "nearest", inline: "nearest" });
  tabs[next].click();
}

export function Dropdown({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useMenuDismiss(open, () => setOpen(false));
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open && menuRef.current) keepMenuOnScreen(menuRef.current);
  }, [open]);
  const cleanLabel = typeof label === "string" ? label.replace(/\s*[▾▼⌄]+$/, "") : label;
  return (
    <div className="dropdown" ref={ref}>
      <button
        type="button"
        className="btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {cleanLabel}
        <ChevronDown size={15} />
      </button>
      {open && (
        <div className="menu" role="menu" ref={menuRef} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * A menu opened under a button near the screen's left edge would start off-screen (it's aligned to
 * the button's right edge), and a long one would end below the fold on a phone (#686): align it to
 * the button's left edge instead, and let it scroll inside the screen's height.
 */
export function keepMenuOnScreen(menu: HTMLElement, margin = 8) {
  menu.style.left = "";
  menu.style.right = "";
  menu.style.maxHeight = "";
  menu.style.overflowY = "";
  const r = menu.getBoundingClientRect();
  if (r.left < margin) {
    menu.style.left = "0";
    menu.style.right = "auto";
    const after = menu.getBoundingClientRect();
    if (after.right > window.innerWidth - margin)
      menu.style.left = `${margin - after.left + menu.offsetLeft}px`;
  }
  const top = menu.getBoundingClientRect().top;
  const room = window.innerHeight - top - margin;
  if (r.height > room && room >= 160) {
    menu.style.maxHeight = `${room}px`;
    menu.style.overflowY = "auto";
  }
}

// ---------- Sortable table ----------
export type Column<T> = {
  key: string;
  header: string;
  num?: boolean;
  sortable?: boolean;
  render: (row: T) => ReactNode;
  sortValue?: (row: T) => string | number;
};

export function DataTable<T>({
  columns,
  rows,
  onRowClick,
  rowKey,
  emptyMessage,
}: {
  columns: Column<T>[];
  rows: T[];
  onRowClick?: (row: T) => void;
  rowKey: (row: T, i: number) => string;
  emptyMessage?: string;
}) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [dir, setDir] = useState<1 | -1>(1);

  if (rows.length === 0) return <EmptyState message={emptyMessage} />;

  let sorted = rows;
  const col = columns.find((c) => c.key === sortKey);
  if (col?.sortValue) {
    sorted = [...rows].sort((a, b) => {
      const av = col.sortValue!(a);
      const bv = col.sortValue!(b);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
      return 0;
    });
  }

  const toggleSort = (c: Column<T>) => {
    if (!c.sortable) return;
    if (sortKey === c.key) setDir((d) => (d === 1 ? -1 : 1));
    else {
      setSortKey(c.key);
      setDir(1);
    }
  };

  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={`${c.num ? "num" : ""} ${c.sortable ? "sortable" : ""}`}
                aria-sort={
                  c.sortable
                    ? sortKey === c.key
                      ? dir === 1
                        ? "ascending"
                        : "descending"
                      : "none"
                    : undefined
                }
              >
                {c.sortable ? (
                  <button
                    type="button"
                    className={`th-sort${sortKey === c.key ? " th-active" : ""}`}
                    onClick={() => toggleSort(c)}
                  >
                    {c.header}
                    {sortKey === c.key && (
                      <span className="arrow" aria-hidden="true">
                        {" "}
                        {dir === 1 ? "▲" : "▼"}
                      </span>
                    )}
                  </button>
                ) : (
                  c.header
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row, i) => (
            <tr key={rowKey(row, i)} onClick={() => onRowClick?.(row)}>
              {columns.map((c) => (
                <td key={c.key} className={c.num ? "num" : ""}>
                  {c.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------- Simple pagination footer (client-side) ----------
export function PaginationFooter({
  page,
  pageCount,
  pageSize,
  total,
  onPage,
  onPageSize,
}: {
  page: number;
  pageCount: number;
  pageSize: number;
  total: number;
  onPage: (p: number) => void;
  onPageSize: (n: number) => void;
}) {
  return (
    <div className="pagination">
      <span>{total} records</span>
      <div className="spacer" />
      <span style={{ marginRight: 8 }}>Items per page:</span>
      <select
        className="select"
        aria-label="Items per page"
        style={{ height: 32 }}
        value={pageSize}
        onChange={(e) => onPageSize(Number(e.target.value))}
      >
        {[15, 30, 50, 100].map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
      <button className="page-btn" disabled={page <= 1} onClick={() => onPage(1)}>
        «
      </button>
      <button className="page-btn" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        ‹
      </button>
      <span style={{ margin: "0 4px" }}>
        Page {page} of {pageCount || 1}
      </span>
      <button className="page-btn" disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
        ›
      </button>
      <button className="page-btn" disabled={page >= pageCount} onClick={() => onPage(pageCount)}>
        »
      </button>
    </div>
  );
}
