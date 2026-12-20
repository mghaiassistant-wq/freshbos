/**
 * The Invoices list's rules, shared by the page and the server that filters, sorts and pages it
 * (src/server/ops/domain-list-pages.ts): each invoice's status as the list shows it, the filters
 * (status, client, template, currency, dates, the Outstanding / Overdue / Draft cards and the aging
 * buckets), the search, the sort, and the cards' totals.
 */
import { depositProgress } from "./deposit";
import { agingRangeFor, daysOverdue, receivableBalance, summarizeReceivables } from "./receivables";
import type { AgingKey } from "./receivables";

/** What the list needs of an invoice (a full invoice row has all of it). */
export type InvoiceListFields = {
  sourceId: string;
  clientSourceId?: string | null;
  invoiceNumber?: string | null;
  status?: string | null;
  v3Status?: string | null;
  displayStatus?: string | null;
  paymentStatus?: string | null;
  amount?: string | number | null;
  outstanding?: string | number | null;
  currencyCode?: string | null;
  createDate?: string | null;
  dueDate?: string | null;
  visibilityState?: number | null;
  recurringProfileSourceId?: string | null;
};

/** A deposit's settings, as stored in an invoice's raw JSON. */
export type DepositSettings = { percent?: unknown; amount?: unknown };

function rate(v: unknown): number {
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>))
    return rate((v as Record<string, unknown>).amount);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** The deposit asked for (a flat amount, else a percent of the total), never more than the total. */
export function depositAmountOf(settings: DepositSettings, total: number): number {
  const percent = rate(settings.percent);
  let amount = rate(settings.amount);
  if (amount <= 0 && percent > 0) amount = Math.round(total * percent) / 100;
  return Math.min(amount, Math.max(0, total));
}

/** A deposit's settings from an invoice's raw JSON (any of the names it has been stored under). */
export function depositSettingsOf(
  raw: Record<string, unknown> | null | undefined,
): DepositSettings {
  const r = raw ?? {};
  return {
    percent: r.depositPercent ?? r.deposit_percentage ?? r.deposit_percent,
    amount: r.depositAmount ?? r.deposit_amount,
  };
}

function statusBeforeDeletion(inv: InvoiceListFields): string {
  const s = (inv.status ?? "").toLowerCase();
  if (s !== "deleted") return s;
  return String(inv.v3Status || inv.displayStatus || "sent").toLowerCase();
}

/** Paid, Partially Paid, Deposit Paid, Draft, Overdue, Viewed, Sent or Outstanding. */
export function invoiceListStatus(
  inv: InvoiceListFields,
  today: string,
  deposit: DepositSettings = {},
): string {
  const ps = (inv.paymentStatus ?? "").toLowerCase();
  if (ps === "paid" || ps === "auto-paid") return "Paid";
  // A partly paid invoice past its due date is overdue (as on the Clients page and the dashboard).
  if (ps === "partial" || ps === "partially paid") {
    const due = Number(inv.outstanding ?? 0);
    if (due > 0 && daysOverdue(inv, today) > 0) return "Overdue";
    // FreshBooks moves an invoice from Sent to Deposit Paid once its deposit is paid in full.
    const total = Number(inv.amount ?? 0);
    const paid = Math.max(0, total - Number(inv.outstanding ?? total));
    const depositMinor = Math.round(depositAmountOf(deposit, total) * 100);
    return depositProgress(depositMinor, Math.round(paid * 100)).status === "paid"
      ? "Deposit Paid"
      : "Partially Paid";
  }
  const s = statusBeforeDeletion(inv);
  if (s === "paid") return "Paid";
  if (s === "draft") return "Draft";
  const out = Number(inv.outstanding ?? inv.amount ?? 0);
  if (out <= 0 && Number(inv.amount ?? 0) > 0) return "Paid";
  // The receivables rule (src/shared/receivables.ts daysOverdue), shared with the Overdue filter,
  // the dashboard and Accounts Aging: no due date means due on the issue date (due on receipt).
  if (out > 0 && daysOverdue(inv, today) > 0) return "Overdue";
  if (s === "viewed") return "Viewed";
  if (s === "sent") return "Sent";
  return out > 0 ? "Outstanding" : "Paid";
}

/** A row the server filters: the fields, plus what the list shows and searches. */
export type InvoiceListRow = InvoiceListFields & {
  clientName: string;
  description: string;
  deposit: DepositSettings;
};

export type InvoiceBucket = "overdue" | "outstanding" | "draft";
export type InvoiceListView = "active" | "archived" | "deleted";

export type InvoiceListFilters = {
  view?: InvoiceListView;
  /** Search: client, number, description, status, currency, amount. */
  q?: string;
  /** A status as the list shows it (any case), or a stored one. */
  status?: string;
  client?: string;
  template?: string;
  currency?: string;
  from?: string;
  to?: string;
  /** The Outstanding / Overdue / Draft cards, in `kpiCurrency`. */
  bucket?: InvoiceBucket | "";
  /** An aging range (dashboard widget), in `kpiCurrency`. */
  aging?: AgingKey | "";
  kpiCurrency: string;
  today: string;
  defaultCurrency: string;
};

const cur = (inv: InvoiceListFields, base: string) =>
  (inv.currencyCode || base || "").toUpperCase();

/**
 * The rows the list shows. `rows` are the active ones (or the archived or deleted ones for that
 * view); `archivedOwed`, archived invoices still owed, join the Outstanding, Overdue and aging
 * filters (archiving only tidies the list, src/shared/receivables.ts).
 */
export function filterInvoiceList(
  rows: InvoiceListRow[],
  archivedOwed: InvoiceListRow[],
  f: InvoiceListFilters,
): InvoiceListRow[] {
  const kpi = f.kpiCurrency.toUpperCase();
  const owedFilter = f.bucket === "overdue" || f.bucket === "outstanding";
  const pool =
    (f.view ?? "active") === "active" && (owedFilter || f.aging)
      ? [...rows, ...archivedOwed]
      : rows;
  const q = f.q?.trim().toLowerCase() ?? "";
  const status = f.status?.toLowerCase() ?? "";
  return pool.filter((inv) => {
    const c = cur(inv, f.defaultCurrency);
    const st = invoiceListStatus(inv, f.today, inv.deposit);
    const owed = receivableBalance(inv) > 0;
    const late = daysOverdue(inv, f.today);
    if ((f.view ?? "active") === "active") {
      if (f.bucket) {
        if (c !== kpi) return false;
        if (f.bucket === "overdue" && !(owed && late > 0)) return false;
        if (f.bucket === "outstanding" && !owed) return false;
        if (f.bucket === "draft" && st !== "Draft") return false;
      }
      if (f.aging) {
        if (c !== kpi) return false;
        if (!owed || agingRangeFor(late) !== f.aging) return false;
      }
      if (status) {
        const rawSt = (inv.status ?? "").toLowerCase();
        if (st.toLowerCase() !== status && rawSt !== status) return false;
      }
      if (f.client && inv.clientSourceId !== f.client) return false;
      if (f.currency && c !== f.currency.toUpperCase()) return false;
      if (f.from && (inv.createDate ?? "") < f.from) return false;
      if (f.to && (inv.createDate ?? "") > f.to) return false;
    }
    // The template filter applies to the archived and deleted lists too.
    if (f.template && inv.recurringProfileSourceId !== f.template) return false;
    if (q) {
      const fields = [
        inv.clientName,
        inv.invoiceNumber ?? inv.sourceId ?? "",
        inv.description,
        st,
        inv.currencyCode ?? f.defaultCurrency,
        String(inv.amount ?? ""),
      ];
      if (!fields.some((v) => v.toLowerCase().includes(q))) return false;
    }
    return true;
  });
}

export type InvoiceListSort = "client" | "dates" | "amount";

/** Sorted as the list's columns sort: client name, issue date or amount; newest/largest first by default. */
export function sortInvoiceList(
  rows: InvoiceListRow[],
  key: InvoiceListSort | null | undefined,
  dir: 1 | -1 = -1,
): InvoiceListRow[] {
  const value = (r: InvoiceListRow): string | number =>
    key === "client"
      ? r.clientName.toLowerCase()
      : key === "amount"
        ? Number(r.amount ?? 0)
        : (r.createDate ?? "");
  return [...rows].sort((a, b) => {
    const av = value(a);
    const bv = value(b);
    if (av < bv) return -1 * dir;
    if (av > bv) return 1 * dir;
    return 0;
  });
}

/** The cards over the list, in one currency: what clients owe and what is overdue, and drafts. */
export function invoiceListTotals(
  active: InvoiceListRow[],
  archivedOwed: InvoiceListRow[],
  currency: string,
  today: string,
  defaultCurrency: string,
): { overdue: number; outstanding: number; draft: number } {
  const owed = summarizeReceivables([...active, ...archivedOwed], {
    currency,
    asOf: today,
    defaultCurrency,
  });
  let draftCents = 0;
  for (const inv of active) {
    if (cur(inv, defaultCurrency) !== currency.toUpperCase()) continue;
    if (invoiceListStatus(inv, today, inv.deposit) === "Draft")
      draftCents += Math.round(Number(inv.amount ?? 0) * 100);
  }
  return { overdue: owed.overdue, outstanding: owed.total, draft: draftCents / 100 };
}
