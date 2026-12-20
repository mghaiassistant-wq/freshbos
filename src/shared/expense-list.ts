/**
 * The Expenses list's filters, search and sort, shared by the page and the server that filters,
 * sorts and pages it (src/server/ops/domain-list-pages.ts).
 */

/** An expense as the server lists and filters it. */
export type ExpenseListRow = {
  sourceId: string;
  vendor: string;
  notes: string;
  amount: string | null;
  currencyCode: string;
  date: string | null;
  clientSourceId: string | null;
  clientName: string;
  /** The category as the list shows it (every kind of uncategorized one is one name, #430). */
  categoryName: string;
  /** The parent category's name when the category is a sub-category ("" otherwise). */
  categoryParent?: string;
  billable: boolean;
  hasReceipt: boolean;
  /** Stored visibility: 0 active, 1 deleted, 2 archived. */
  visibilityState: number;
};

export type ExpenseListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  /** A category name: a parent category also matches its sub-categories (#566). */
  category?: string;
  /** "include": the active view lists archived expenses too (the dashboard's Spending counts them). */
  archived?: "include" | "";
  client?: string;
  billable?: "billable" | "non-billable" | "";
  receipt?: "with-receipt" | "no-receipt" | "";
  dateFrom?: string;
  dateTo?: string;
  merchant?: string;
  /** A currency code: only expenses in that currency (the dashboard's Spending is per currency, #636). */
  currency?: string;
};

const viewOf = (vis: number) => (vis === 1 ? "deleted" : vis === 2 ? "archived" : "active");

export function filterExpenseList(rows: ExpenseListRow[], f: ExpenseListFilters): ExpenseListRow[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  const merchant = f.merchant?.trim().toLowerCase() ?? "";
  const currency = f.currency?.trim().toUpperCase() ?? "";
  return rows.filter((e) => {
    const view = viewOf(e.visibilityState);
    const wanted = f.view ?? "active";
    if (
      view !== wanted &&
      !(wanted === "active" && f.archived === "include" && view === "archived")
    )
      return false;
    if (f.category && e.categoryName !== f.category && e.categoryParent !== f.category)
      return false;
    if (f.client && (e.clientSourceId ?? "") !== f.client) return false;
    if (f.billable === "billable" && !e.billable) return false;
    if (f.billable === "non-billable" && e.billable) return false;
    if (f.receipt === "with-receipt" && !e.hasReceipt) return false;
    if (f.receipt === "no-receipt" && e.hasReceipt) return false;
    if (f.dateFrom && (e.date ?? "") < f.dateFrom) return false;
    if (f.dateTo && (e.date ?? "") > f.dateTo) return false;
    if (currency && e.currencyCode.toUpperCase() !== currency) return false;
    if (merchant && !e.vendor.toLowerCase().includes(merchant)) return false;
    if (q) {
      const hay =
        `${e.vendor} ${e.categoryName} ${e.notes} ${e.clientName} ${e.date ?? ""} ${e.amount ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export type ExpenseListSort = "merchant" | "date" | "amount";

export function sortExpenseList(
  rows: ExpenseListRow[],
  key: ExpenseListSort | null | undefined,
  dir: 1 | -1 = -1,
): ExpenseListRow[] {
  const value = (e: ExpenseListRow): string | number =>
    key === "merchant"
      ? e.vendor.toLowerCase()
      : key === "amount"
        ? Number(e.amount ?? 0)
        : (e.date ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
