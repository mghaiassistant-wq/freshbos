/**
 * Client statement of account (FreshBooks: Clients → Generate Statement, and the Account Statement
 * report): one ledger of a client's invoices, payments and credits for a period, with the balance
 * brought forward from before it. The printable page, the PDF, the emailed PDF, the in-app modal and
 * its CSV export all use this one computation, so they always agree.
 *
 * How each record moves the balance the client owes:
 *  - an invoice (not a draft) adds its total;
 *  - a payment received subtracts its amount, all of it: an overpayment is money received too;
 *  - a credit note subtracts its amount when it is issued;
 *  - an Overpayment credit is listed for information only: its money is already in the payment
 *    that overpaid, so subtracting it again would count it twice;
 *  - except an online payment that arrived for an invoice deleted meanwhile, kept as the client's
 *    credit with no payment record (src/server/payments/unapplied-payment.ts): that credit is the
 *    money received, so it is listed as a payment;
 *  - applying a credit to an invoice (a payment made from credit) moves credit the statement
 *    already counted, so it isn't listed;
 *  - a refund of a credit (money paid back to the client) adds its amount.
 *
 * A statement is in one currency. The client's own currency comes first; records in other
 * currencies get a statement (a section) of their own: computeClientStatements.
 */
import { creditRefunds, isOverpaymentCreditType, overpaymentInvoiceSourceId } from "./credits";
import type { Translate } from "./document-i18n";
import { isRealIsoDate } from "./iso-date";
import { currencyMinor } from "./money";

export type StatementInvoiceInput = {
  sourceId: string;
  invoiceNumber?: string | null;
  createDate?: string | null;
  amount?: string | number | null;
  description?: string | null;
  currencyCode?: string | null;
  status?: string | null;
  v3Status?: string | null;
  visibilityState?: number | null;
};

export type StatementPaymentInput = {
  sourceId: string;
  invoiceSourceId?: string | null;
  date?: string | null;
  amount?: string | number | null;
  type?: string | null;
  note?: string | null;
  currencyCode?: string | null;
  fromCredit?: boolean | null;
  creditNoteSourceId?: string | null;
  visibilityState?: number | null;
};

export type StatementCreditInput = {
  sourceId: string;
  creditNumber?: string | null;
  creditType?: string | null;
  date?: string | null;
  amount?: string | number | null;
  description?: string | null;
  notes?: string | null;
  currencyCode?: string | null;
  status?: string | null;
  v3Status?: string | null;
  visibilityState?: number | null;
  rawJson?: unknown;
};

export type StatementRowKind =
  | "invoice"
  | "payment"
  | "credit_note"
  | "overpayment_credit"
  | "credit_refund";

export type StatementRow = {
  date: string;
  kind: StatementRowKind;
  /** The invoice or credit number (a payment: its invoice's number, when it has one). */
  number: string | null;
  /** Payment method (payments only). */
  method: string | null;
  /** Text the business typed (invoice description, payment note, credit description). */
  description: string;
  /**
   * What the row adds to the balance, in minor units of the statement's currency (every `*Minor`
   * here): cents, or fils for KWD and the other three-decimal currencies (#481). Format them with
   * formatCurrencyMinor(minor, statement.currency).
   */
  chargeMinor: number;
  /** What the row takes off the balance, in minor units. */
  creditMinor: number;
  /** An Overpayment credit's amount, shown for information (it doesn't move the balance). */
  infoMinor: number;
  /** The balance after this row, in minor units. */
  balanceMinor: number;
};

export type ClientStatement = {
  currency: string;
  /** The period (YYYY-MM-DD); null when open-ended. */
  start: string | null;
  end: string | null;
  /** Balance brought forward from before `start`. */
  openingMinor: number;
  rows: StatementRow[];
  /** Invoiced in the period. */
  invoicedMinor: number;
  /** Payments received in the period. */
  paidMinor: number;
  /** Credit notes issued in the period, less credit refunded. */
  creditedMinor: number;
  /** Balance at the end of the period: what the client owes (negative: credit in their favour). */
  closingMinor: number;
};

const ORDER: Record<StatementRowKind, number> = {
  invoice: 0,
  payment: 1,
  credit_note: 2,
  overpayment_credit: 3,
  credit_refund: 4,
};

const isDraft = (r: { status?: string | null; v3Status?: string | null }) =>
  (r.status ?? "").toLowerCase() === "draft" || (r.v3Status ?? "").toLowerCase() === "draft";
const isDeleted = (r: { visibilityState?: number | null }) => (r.visibilityState ?? 0) === 1;
const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** A YYYY-MM-DD date, or null for anything else. */
export function statementDate(value: unknown): string | null {
  const s = typeof value === "string" ? value.trim() : "";
  return isRealIsoDate(s) ? s : null;
}

/** The online payment a credit holds because its invoice couldn't take it, or null. */
function unappliedPaymentOf(
  cn: StatementCreditInput,
): { gateway: string | null; invoiceNumber: string | null } | null {
  const raw =
    cn.rawJson && typeof cn.rawJson === "object" ? (cn.rawJson as Record<string, any>) : {};
  const u = raw.unapplied_payment;
  if (!u || typeof u !== "object") return null;
  return {
    gateway: typeof u.gateway === "string" ? u.gateway : null,
    invoiceNumber: u.invoice_number != null ? String(u.invoice_number) : null,
  };
}

const isRealDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

/**
 * Why a statement period can't be used, or null when it can: each date given must be a real
 * YYYY-MM-DD date, and the start can't be after the end. Empty dates mean "no limit".
 */
export function statementPeriodProblem(
  start: string | null | undefined,
  end: string | null | undefined,
): string | null {
  const given = (v: string | null | undefined) => (v ?? "").trim();
  for (const [label, value] of [
    ["start", given(start)],
    ["end", given(end)],
  ] as const) {
    if (!value) continue;
    if (!statementDate(value) || !isRealDate(value))
      return `The ${label} date "${value.slice(0, 40)}" isn't a real date. Use YYYY-MM-DD.`;
  }
  if (given(start) && given(end) && given(start) > given(end))
    return "The start date is after the end date.";
  return null;
}

/** A payment made by applying a credit (it moves credit the statement already counted). */
export function isCreditApplication(p: StatementPaymentInput): boolean {
  return (
    Boolean(p.fromCredit) || Boolean(p.creditNoteSourceId) || (p.type ?? "").trim() === "Credit"
  );
}

export function computeClientStatement(input: {
  currency: string;
  /** The currency of records stored without one (the client's own); default `currency`. */
  defaultCurrency?: string | null;
  start?: string | null;
  end?: string | null;
  invoices: StatementInvoiceInput[];
  payments: StatementPaymentInput[];
  credits: StatementCreditInput[];
}): ClientStatement {
  const currency = input.currency.toUpperCase();
  const start = statementDate(input.start);
  const end = statementDate(input.end);
  const fallback = (input.defaultCurrency || currency).toUpperCase();
  const inCurrency = (c: string | null | undefined) => (c || fallback).toUpperCase() === currency;

  const invoiceNumbers = new Map<string, string>();
  const all: Array<Omit<StatementRow, "balanceMinor">> = [];
  for (const inv of input.invoices) {
    invoiceNumbers.set(inv.sourceId, inv.invoiceNumber || inv.sourceId);
    if (isDeleted(inv) || isDraft(inv) || !inCurrency(inv.currencyCode)) continue;
    all.push({
      date: day(inv.createDate),
      kind: "invoice",
      number: inv.invoiceNumber || inv.sourceId,
      method: null,
      description: inv.description ?? "",
      chargeMinor: currencyMinor(inv.amount, currency),
      creditMinor: 0,
      infoMinor: 0,
    });
  }
  for (const p of input.payments) {
    if (isDeleted(p) || !inCurrency(p.currencyCode) || isCreditApplication(p)) continue;
    const amount = currencyMinor(p.amount, currency);
    if (amount === 0) continue;
    all.push({
      date: day(p.date),
      kind: "payment",
      number: p.invoiceSourceId
        ? (invoiceNumbers.get(p.invoiceSourceId) ?? p.invoiceSourceId)
        : null,
      method: p.type || null,
      description: p.note ?? "",
      chargeMinor: 0,
      creditMinor: amount,
      infoMinor: 0,
    });
  }
  for (const cn of input.credits) {
    if (isDeleted(cn) || isDraft(cn) || !inCurrency(cn.currencyCode)) continue;
    const overpayment = isOverpaymentCreditType(cn.creditType);
    const amount = currencyMinor(cn.amount, currency);
    const number = cn.creditNumber || cn.sourceId;
    const fromInvoice = overpayment ? overpaymentInvoiceSourceId(cn) : null;
    const unapplied = unappliedPaymentOf(cn);
    if (unapplied) {
      // Money that arrived for a deleted invoice: received, like any payment.
      all.push({
        date: day(cn.date),
        kind: "payment",
        number: unapplied.invoiceNumber,
        method: unapplied.gateway,
        description: cn.description || cn.notes || "",
        chargeMinor: 0,
        creditMinor: amount,
        infoMinor: 0,
      });
    } else
      all.push({
        date: day(cn.date),
        kind: overpayment ? "overpayment_credit" : "credit_note",
        number,
        method: null,
        description:
          cn.description ||
          cn.notes ||
          (fromInvoice ? `#${invoiceNumbers.get(fromInvoice) ?? fromInvoice}` : ""),
        chargeMinor: 0,
        creditMinor: overpayment ? 0 : amount,
        infoMinor: overpayment ? amount : 0,
      });
    for (const refund of creditRefunds(cn.rawJson)) {
      const refunded = currencyMinor(refund.amount, currency);
      if (refunded <= 0) continue;
      all.push({
        date: day(refund.date),
        kind: "credit_refund",
        number,
        method: refund.method ?? null,
        description: refund.note ?? "",
        chargeMinor: refunded,
        creditMinor: 0,
        infoMinor: 0,
      });
    }
  }
  all.sort((a, b) => a.date.localeCompare(b.date) || ORDER[a.kind] - ORDER[b.kind]);

  let openingMinor = 0;
  let balance = 0;
  let invoicedMinor = 0;
  let paidMinor = 0;
  let creditedMinor = 0;
  const rows: StatementRow[] = [];
  for (const e of all) {
    if (start && e.date < start) {
      openingMinor += e.chargeMinor - e.creditMinor;
      continue;
    }
    if (end && e.date > end) continue;
    if (rows.length === 0) balance = openingMinor;
    balance += e.chargeMinor - e.creditMinor;
    if (e.kind === "invoice") invoicedMinor += e.chargeMinor;
    else if (e.kind === "payment") paidMinor += e.creditMinor;
    else if (e.kind === "credit_note") creditedMinor += e.creditMinor;
    else if (e.kind === "credit_refund") creditedMinor -= e.chargeMinor;
    rows.push({ ...e, balanceMinor: balance });
  }
  return {
    currency,
    start,
    end,
    openingMinor,
    rows,
    invoicedMinor,
    paidMinor,
    creditedMinor,
    closingMinor: openingMinor + invoicedMinor - paidMinor - creditedMinor,
  };
}

type StatementInput = Parameters<typeof computeClientStatement>[0];

/**
 * A statement per currency the client has records in: the client's own currency first (always),
 * then each other currency with activity or a balance in the period, alphabetically. FreshBooks
 * shows a balance per currency for a client billed in several.
 */
export function computeClientStatements(input: StatementInput): ClientStatement[] {
  const main = input.currency.toUpperCase();
  const used = new Set<string>();
  const note = (c: string | null | undefined, r: { visibilityState?: number | null }) => {
    if (!isDeleted(r) && c) used.add(c.toUpperCase());
  };
  for (const inv of input.invoices) if (!isDraft(inv)) note(inv.currencyCode, inv);
  for (const p of input.payments) note(p.currencyCode, p);
  for (const cn of input.credits) if (!isDraft(cn)) note(cn.currencyCode, cn);
  used.delete(main);
  const others = [...used]
    .sort()
    .map((currency) => computeClientStatement({ ...input, currency, defaultCurrency: main }))
    .filter((st) => st.rows.length > 0 || st.openingMinor !== 0);
  return [computeClientStatement(input), ...others];
}

/** Strings a statement row needs, so the server (any client language) and the app share labels. */
export type StatementLabels = {
  invoiceNo: (number: string) => string;
  payment: string;
  creditNoteNo: (number: string) => string;
  overpaymentCreditNo: (number: string) => string;
  creditRefundNo: (number: string) => string;
  appliedToInvoice: (number: string) => string;
  paymentReceived: string;
};

/** Statement labels in a document language. */
export function statementLabelsFor(T: Translate): StatementLabels {
  return {
    invoiceNo: (number) => T("invoiceNo", { number }),
    payment: T("payment"),
    creditNoteNo: (number) => T("creditNoteNo", { number }),
    overpaymentCreditNo: (number) => T("overpaymentCreditNo", { number }),
    creditRefundNo: (number) => T("creditRefundNo", { number }),
    appliedToInvoice: (number) => T("appliedToInvoice", { number }),
    paymentReceived: T("paymentReceived"),
  };
}

/** The row's document label ("Invoice #0001", "Payment (Check)", "Overpayment credit #0003"…). */
export function statementRowLabel(row: StatementRow, L: StatementLabels): string {
  const n = row.number ?? "";
  switch (row.kind) {
    case "invoice":
      return L.invoiceNo(n);
    case "payment":
      return row.method ? `${L.payment} (${row.method})` : L.payment;
    case "credit_note":
      return L.creditNoteNo(n);
    case "overpayment_credit":
      return L.overpaymentCreditNo(n);
    case "credit_refund":
      return L.creditRefundNo(n);
  }
}

/** The row's description, with a fallback when the business didn't type one. */
export function statementRowDescription(row: StatementRow, L: StatementLabels): string {
  if (row.description) return row.description;
  if (row.kind === "payment")
    return row.number ? L.appliedToInvoice(row.number) : L.paymentReceived;
  return "";
}

/** Joins a name and a sentence without doubling a period ("Acme Inc." + "." → "Acme Inc."). */
export function endSentence(text: string): string {
  const t = text.trimEnd();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}
