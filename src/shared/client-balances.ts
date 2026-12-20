// Client balance helpers computed from the app's own invoices and credit notes
// (never from imported FreshBooks rawJson balances). All sums are in integer thousandths, exact for
// every currency Freshbos keeps (KWD's fils as well as cents, #460). Shared by the
// Clients list on the server (src/server/ops/domain-list-pages-clients.ts) and the client pages.
import { toThousandths } from "./money";
import { isReceivableInvoice } from "./receivables";
import type { ReceivableInvoiceFields } from "./receivables";

/** The invoice fields the balances read. */
export type BalanceInvoice = ReceivableInvoiceFields & { clientSourceId?: string | null };
/** The credit note fields the balances read. */
export type BalanceCredit = {
  visibilityState?: number | null;
  remainingAmount?: string | number | null;
  clientSourceId?: string | null;
  status?: string | null;
  currencyCode?: string | null;
  amount?: string | number | null;
  balance?: string | number | null;
};

export type CurrencyThousandths = Map<string, number>;

export type ClientBalances = {
  outstanding: CurrencyThousandths;
  overdue: CurrencyThousandths;
  draft: CurrencyThousandths;
  credit: CurrencyThousandths;
  /** Total billed on non-draft invoices. */
  billed: CurrencyThousandths;
};

function emptyBalances(): ClientBalances {
  return {
    outstanding: new Map(),
    overdue: new Map(),
    draft: new Map(),
    credit: new Map(),
    billed: new Map(),
  };
}

function add(m: CurrencyThousandths, cur: string, amount: number) {
  if (!amount) return;
  m.set(cur, (m.get(cur) ?? 0) + amount);
}

export function invoiceIsActive(inv: BalanceInvoice): boolean {
  const st = (inv.status ?? "").toLowerCase();
  return (inv.visibilityState ?? 0) === 0 && st !== "deleted";
}

/**
 * Issued (not a draft) and not deleted, archived included: an invoice that counts in what the
 * client was billed and owes. The same rule as the dashboard (src/shared/receivables.ts).
 */
export function invoiceCountsAsReceivable(inv: BalanceInvoice): boolean {
  return (inv.status ?? "").toLowerCase() !== "deleted" && isReceivableInvoice(inv);
}

export function invoiceIsDraft(inv: BalanceInvoice): boolean {
  return (inv.status ?? "").toLowerCase() === "draft";
}

export function invoiceIsPaid(inv: BalanceInvoice): boolean {
  const st = (inv.status ?? "").toLowerCase();
  const ps = (inv.paymentStatus ?? "").toLowerCase();
  return st === "paid" || ps === "paid" || ps === "auto-paid";
}

/** Amount still owed on an invoice, in thousandths. */
export function invoiceOutstandingThousandths(inv: BalanceInvoice): number {
  if (invoiceIsDraft(inv) || invoiceIsPaid(inv)) return 0;
  const out = inv.outstanding;
  if (out !== null && out !== undefined && out !== "") return Math.max(0, toThousandths(out));
  return Math.max(0, toThousandths(inv.amount));
}

export function invoiceIsOverdue(inv: BalanceInvoice, today: string): boolean {
  if (invoiceOutstandingThousandths(inv) <= 0) return false;
  if ((inv.status ?? "").toLowerCase() === "overdue") return true;
  return Boolean(inv.dueDate && inv.dueDate < today);
}

/** Remaining (unapplied) credit on a credit note, in thousandths. */
export function creditRemainingThousandths(cn: BalanceCredit): number {
  const st = (cn.status ?? "").toLowerCase();
  if (st === "applied" || st === "deleted" || st === "void") return 0;
  const remaining = cn.remainingAmount;
  const v =
    remaining !== null && remaining !== undefined && remaining !== ""
      ? remaining
      : (cn.balance ?? cn.amount);
  return Math.max(0, toThousandths(v));
}

/** Per-client balances, grouped by currency. */
export function computeClientBalances(
  invoices: BalanceInvoice[],
  creditNotes: BalanceCredit[],
  today: string,
  fallbackCurrency: (clientId: string) => string,
): Map<string, ClientBalances> {
  const byClient = new Map<string, ClientBalances>();
  const get = (cid: string) => {
    let b = byClient.get(cid);
    if (!b) {
      b = emptyBalances();
      byClient.set(cid, b);
    }
    return b;
  };
  for (const inv of invoices) {
    if (!inv.clientSourceId) continue;
    const cur = (inv.currencyCode || fallbackCurrency(inv.clientSourceId)).toUpperCase();
    if (invoiceIsDraft(inv)) {
      if (invoiceIsActive(inv)) add(get(inv.clientSourceId).draft, cur, toThousandths(inv.amount));
      continue;
    }
    // Archived invoices still count: archiving only tidies the list.
    if (!invoiceCountsAsReceivable(inv)) continue;
    const b = get(inv.clientSourceId);
    add(b.billed, cur, toThousandths(inv.amount));
    const out = invoiceOutstandingThousandths(inv);
    add(b.outstanding, cur, out);
    if (invoiceIsOverdue(inv, today)) add(b.overdue, cur, out);
  }
  for (const cn of creditNotes) {
    if (!cn.clientSourceId) continue;
    const vis = cn.visibilityState ?? 0;
    if (vis !== 0) continue;
    const cur = (cn.currencyCode || fallbackCurrency(cn.clientSourceId)).toUpperCase();
    add(get(cn.clientSourceId).credit, cur, creditRemainingThousandths(cn));
  }
  return byClient;
}

export function sumThousandths(m: CurrencyThousandths | undefined, currency?: string): number {
  if (!m) return 0;
  if (currency) return m.get(currency.toUpperCase()) ?? 0;
  let total = 0;
  for (const v of m.values()) total += v;
  return total;
}

export function thousandthsToAmount(thousandths: number): number {
  return thousandths / 1000;
}
