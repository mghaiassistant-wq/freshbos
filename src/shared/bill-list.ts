/**
 * The Bills list's money rules, filters, search and sort, shared by the page and the server that
 * filters, sorts, pages and totals it (src/server/ops/domain-list-pages-documents.ts).
 */
import { toMinor } from "./business";

/** The bill fields these rules read: the stored columns, and the raw record for imports. */
export type BillLike = {
  status?: string | null;
  amount?: unknown;
  paidAmount?: unknown;
  outstandingAmount?: unknown;
  balance?: unknown;
  currencyCode?: string | null;
  dueDate?: string | null;
  rawJson?: unknown;
};

function rawOf(b: BillLike): Record<string, unknown> {
  let raw = b.rawJson;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** The bill's currency (column, else the imported record's, else the business currency). */
export function billListCurrency(b: BillLike, defaultCurrency: string): string {
  const raw = rawOf(b);
  return String(b.currencyCode || raw.currency || raw.currency_code || defaultCurrency);
}

/** Amount still owed on a bill, in thousandths (exact for cents and KWD's fils, #460). */
export function billListOutstandingMills(b: BillLike): number {
  const raw = rawOf(b);
  const st = String(b.status ?? "").toLowerCase();
  if (st === "paid" || st === "archived" || st === "deleted") return 0;
  const stored = b.outstandingAmount ?? b.balance;
  if (stored !== null && stored !== undefined && stored !== "")
    return Math.max(0, toMinor(stored as string, 3));
  const total = toMinor((b.amount ?? raw.amount ?? 0) as string | number, 3);
  const paid = toMinor((b.paidAmount ?? raw.amount_paid ?? 0) as string | number, 3);
  return Math.max(0, total - paid);
}

/** Open bills summed per currency, in thousandths: what is outstanding, and what of it is overdue. */
export function billListTotals(
  bills: BillLike[],
  today: string,
  defaultCurrency: string,
): { outstanding: Record<string, number>; overdue: Record<string, number> } {
  const outstanding: Record<string, number> = {};
  const overdue: Record<string, number> = {};
  for (const b of bills) {
    const due = billListOutstandingMills(b);
    if (due <= 0) continue;
    const cur = billListCurrency(b, defaultCurrency);
    outstanding[cur] = (outstanding[cur] ?? 0) + due;
    const dueDt = String(b.dueDate ?? rawOf(b).due_date ?? "");
    if (dueDt && dueDt < today) overdue[cur] = (overdue[cur] ?? 0) + due;
  }
  return { outstanding, overdue };
}

/** A bill as the server lists and filters it. */
export type BillListRow = {
  sourceId: string;
  vendorName: string;
  billNumber: string;
  notes: string;
  status: string;
  amount: string | null;
  issueDate: string | null;
  /** Stored visibility: 0 active, 1 deleted, 2 archived. */
  visibilityState: number;
};

export type BillListFilters = {
  view?: "active" | "archived" | "deleted";
  q?: string;
  status?: string;
};

const viewOf = (vis: number) => (vis === 1 ? "deleted" : vis === 2 ? "archived" : "active");

export function filterBillList(rows: BillListRow[], f: BillListFilters): BillListRow[] {
  const q = f.q?.trim().toLowerCase() ?? "";
  return rows.filter((b) => {
    if (viewOf(b.visibilityState) !== (f.view ?? "active")) return false;
    if (f.status && b.status.toLowerCase() !== f.status.toLowerCase()) return false;
    if (q && !`${b.vendorName} ${b.billNumber} ${b.notes}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export type BillListSort = "vendor" | "date" | "amount";

export function sortBillList(
  rows: BillListRow[],
  key: BillListSort | null | undefined,
  dir: 1 | -1 = -1,
): BillListRow[] {
  const value = (b: BillListRow): string | number =>
    key === "vendor"
      ? b.vendorName.toLowerCase()
      : key === "amount"
        ? Number(b.amount ?? 0)
        : (b.issueDate ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}
