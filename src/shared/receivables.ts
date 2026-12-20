/**
 * What clients still owe: one rule for every receivables total (the dashboard's Outstanding
 * Invoices and aging widgets, the /invoices KPIs, the dashboard API and the Accounts Aging report),
 * so following a total to the next screen never shows a different number.
 *
 * An invoice is owed when it has been issued (not a draft), isn't deleted, and has a balance.
 * Archiving only tidies the invoice list: an archived unpaid invoice is still owed, as in
 * FreshBooks, where archived items leave the lists but still count in reports.
 */
import { toThousandths } from "./money";

/** Days-overdue ranges shared by the dashboard's aging widget, the invoices filter and reports. */
export const AGING_RANGES = [
  { key: "1-30", label: "1-30 Days", min: 1, max: 30 },
  { key: "31-60", label: "31-60 Days", min: 31, max: 60 },
  { key: "61-90", label: "61-90 Days", min: 61, max: 90 },
  { key: "91+", label: "91+ Days", min: 91, max: Number.POSITIVE_INFINITY },
] as const;
export type AgingKey = (typeof AGING_RANGES)[number]["key"];

/** The aging range a number of days overdue falls in, or null when it is not overdue. */
export function agingRangeFor(daysOverdue: number): AgingKey | null {
  if (!(daysOverdue > 0)) return null;
  return AGING_RANGES.find((r) => daysOverdue >= r.min && daysOverdue <= r.max)?.key ?? null;
}

export type ReceivableInvoiceFields = {
  visibilityState?: number | null;
  status?: string | null;
  v3Status?: string | null;
  displayStatus?: string | null;
  paymentStatus?: string | null;
  outstanding?: string | number | null;
  amount?: string | number | null;
  currencyCode?: string | null;
  dueDate?: string | null;
  createDate?: string | null;
};

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

/**
 * Issued (not a draft) and not deleted: an invoice that counts toward receivables, whatever its
 * balance. Archived (visibility 2) invoices count. "1" is FreshBooks' draft status.
 */
export function isReceivableInvoice(inv: ReceivableInvoiceFields): boolean {
  if (inv.visibilityState === 1) return false;
  const statuses = [inv.status, inv.v3Status, inv.displayStatus].map(lc);
  return !statuses.includes("draft") && lc(inv.status) !== "1";
}

/** The balance still owed today (0 when nothing is): the stored outstanding amount, else the total. */
export function receivableBalance(inv: ReceivableInvoiceFields): number {
  if (!isReceivableInvoice(inv)) return 0;
  const paid = lc(inv.paymentStatus);
  if (paid === "paid" || paid === "auto-paid" || lc(inv.status) === "paid") return 0;
  const out = Number(inv.outstanding ?? inv.amount ?? 0);
  return Number.isFinite(out) && out > 0 ? out : 0;
}

/** Whole calendar days past the due date (the issue date when there is none) on `asOf`. */
export function daysOverdue(inv: ReceivableInvoiceFields, asOf: string): number {
  const due = (inv.dueDate || inv.createDate || asOf).slice(0, 10);
  const utc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  const days = Math.round((utc(asOf.slice(0, 10)) - utc(due)) / 86_400_000);
  return Number.isFinite(days) ? days : 0;
}

export type ReceivablesSummary = {
  /** Everything owed. */
  total: number;
  /** Owed and not yet past due. */
  notYetOverdue: number;
  /** Owed and past due; the sum of `aging`. */
  overdue: number;
  aging: Record<AgingKey, number>;
};

const fromMills = (minor: number): number => minor / 1000;

/**
 * Receivables in one currency on `asOf` (YYYY-MM-DD). Currencies are never mixed: invoices in
 * other currencies are left out (`defaultCurrency` stands in for an invoice without one).
 */
export function summarizeReceivables(
  invoices: Iterable<ReceivableInvoiceFields>,
  opts: { currency: string; asOf: string; defaultCurrency: string },
): ReceivablesSummary {
  const currency = opts.currency.toUpperCase();
  let total = 0;
  let notYetOverdue = 0;
  const aging = new Map<AgingKey, number>(AGING_RANGES.map((r) => [r.key, 0]));
  for (const inv of invoices) {
    if ((inv.currencyCode || opts.defaultCurrency).toUpperCase() !== currency) continue;
    // Thousandths: exact for 2- and 3-decimal currencies alike (#481).
    const balance = toThousandths(receivableBalance(inv));
    if (balance <= 0) continue;
    total += balance;
    const range = agingRangeFor(daysOverdue(inv, opts.asOf));
    if (range) aging.set(range, (aging.get(range) ?? 0) + balance);
    else notYetOverdue += balance;
  }
  const agingOut = Object.fromEntries(
    AGING_RANGES.map((r) => [r.key, fromMills(aging.get(r.key) ?? 0)]),
  ) as Record<AgingKey, number>;
  return {
    total: fromMills(total),
    notYetOverdue: fromMills(notYetOverdue),
    overdue: fromMills(total - notYetOverdue),
    aging: agingOut,
  };
}
