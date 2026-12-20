/**
 * The one sales tax calculation behind both the ledger (Sales Taxes Payable) and the Sales Tax
 * Summary, so the two always agree.
 *
 * Every taxed document becomes tax lines, one per tax on the document, in integer minor units of
 * the document's currency (moneyScale: cents, or fils for KWD and the other three-decimal
 * currencies, #481; `minorIn`):
 *  - an invoice charges the tax on its lines (worked out on the discounted line amounts);
 *  - a credit note reduces it (negative lines), like FreshBooks, on the credit note's date;
 *  - other income charges the tax recorded on it;
 *  - an expense pays tax: only *recoverable* tax is a tax line (a credit against what is owed);
 *    tax that isn't recoverable is part of the expense's cost (see `loadExpenseTaxSplit`);
 *  - a vendor bill pays tax the same way, on its issue date (taxes read by `billTaxes` in
 *    src/server/repositories/bill-tax.ts); its non-recoverable tax stays in the bill's cost.
 *
 * `owedMinor` is the line's effect on the tax owed: positive for tax charged, negative for a
 * credit note or recoverable tax paid. The ledger posts it to the tax's account (credit when
 * positive, debit when negative); the summary adds it up per tax for the period.
 */
import { requestCached } from "./request-cache";
import type { DatabaseClient } from "../../db/client";
import {
  bills,
  creditNoteLines,
  creditNotes,
  expenses,
  expenseTaxes,
  otherIncomes,
  taxes,
} from "../../db/schema";
import { toMinor } from "../../shared/business";
import { isOverpaymentCreditType, isPrepaymentCreditType } from "../../shared/credits";
import {
  compoundTaxLookup,
  documentLineBasesMinor,
  lineCompounding,
} from "../../shared/document-math";
import { isDiscountableLine } from "../../shared/late-payments";
import { lineAmountIn, moneyScale, percentOfMinor } from "../../shared/money";
import { loadPrepaymentRule } from "./account-mapping";
import type { TaxRules } from "./account-mapping";
import { billTaxBases, billTaxes } from "./bill-tax";
import { loadReportBusinessInfo } from "./business-info";

export type TaxLineSource = "invoice" | "credit-note" | "other-income" | "expense" | "bill";

export type TaxLine = {
  /** The document's source id (invoice, credit note, other income, expense or bill). */
  sourceId: string;
  /** Document date (YYYY-MM-DD). */
  date: string;
  currencyCode: string;
  taxName: string;
  rate: string | null;
  /** Effect on the tax owed: + tax charged on a sale, − a sales credit or recoverable tax paid. */
  owedMinor: number;
  /**
   * The taxed line this tax is on. Two taxes on one line (GST and PST) share it, and the same
   * taxable amount: a total of taxable sales counts each line once.
   */
  lineKey: string;
} &
  /** Amount the tax was worked out on (negative for credits). Purchases may lack a split. */
  (
    | { source: "expense"; taxableMinor: number | null }
    | { source: "bill"; taxableMinor: number | null }
    | { source: Exclude<TaxLineSource, "expense" | "bill">; taxableMinor: number }
  );

export type TaxLineInvoice = {
  sourceId: string;
  status: string | null;
  currencyCode: string;
  createDate: string | null;
  visibilityState: number;
};

export type TaxLineInvoiceLine = {
  invoiceSourceId: string;
  taxName1: string | null;
  taxRate1?: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2?: string | null;
  taxAmount2: number;
  /** Line amount after its share of the invoice discount, the base the tax was charged on. */
  discountedAmount?: number;
  amount?: number;
};

const num = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const x = Number(v.replaceAll(",", "").trim());
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>))
    return num((v as Record<string, unknown>).amount);
  return 0;
};

const rateOf = (v: unknown): number => num(v);

/** An amount in minor units of its currency (moneyScale): cents, or fils for KWD (#481). */
export const minorIn = (v: unknown, currency?: string | null): number =>
  toMinor(num(v), moneyScale(currency));

/**
 * Each invoice line's discounted base in minor units: the line amount less its share of the invoice
 * discount, allocated exactly as the invoice allocated it (src/shared/document-math.ts), so the bases
 * add up to the invoice's pre-tax amount (total − tax). The tax lines (taxable sales), Item Sales
 * and income by line all use these bases. `lines` are the invoice's own lines, in order; a late fee
 * or import adjustment line (by its name or raw JSON) gets no share of the discount.
 */
export function invoiceLineBasesMinor(
  invoiceAmount: unknown,
  lines: ReadonlyArray<{
    amount: unknown;
    taxAmount1: unknown;
    taxAmount2: unknown;
    name?: unknown;
    rawJson?: unknown;
  }>,
  currency?: string | null,
): number[] {
  const taxMinor = lines.reduce(
    (s, l) => s + minorIn(l.taxAmount1, currency) + minorIn(l.taxAmount2, currency),
    0,
  );
  return documentLineBasesMinor(
    lines.map((l) => ({
      amountMinor: minorIn(l.amount, currency),
      discountable: isDiscountableLine(l),
    })),
    minorIn(invoiceAmount, currency) - taxMinor,
  );
}

/** True for an invoice that is in the books (issued, not a draft or deleted). */
export function isPostedInvoice(inv: TaxLineInvoice): boolean {
  if (inv.visibilityState === 1 || !inv.createDate) return false;
  const status = (inv.status ?? "").toLowerCase();
  return status !== "1" && status !== "draft";
}

/** Tax lines charged by invoices, one per tax slot on each line that carries a tax. */
export function invoiceTaxLines(
  invoices: TaxLineInvoice[],
  lines: TaxLineInvoiceLine[],
  baseCurrency: string,
): TaxLine[] {
  const byId = new Map(invoices.filter(isPostedInvoice).map((i) => [i.sourceId, i]));
  const out: TaxLine[] = [];
  lines.forEach((l, lineIndex) => {
    const inv = byId.get(l.invoiceSourceId);
    if (!inv) return;
    const currency = (inv.currencyCode || baseCurrency).toUpperCase();
    const taxableMinor = minorIn(l.discountedAmount ?? l.amount ?? 0, currency);
    const slots: Array<[string | null, string | null | undefined, number]> = [
      [l.taxName1, l.taxRate1, l.taxAmount1],
      [l.taxName2, l.taxRate2, l.taxAmount2],
    ];
    for (const [name, rate, amount] of slots) {
      // A named tax with a rate counts toward the taxable base even when it rounds to nothing.
      if (minorIn(amount, currency) === 0 && !(name?.trim() && rateOf(rate) > 0)) continue;
      out.push({
        source: "invoice",
        sourceId: inv.sourceId,
        date: (inv.createDate ?? "").slice(0, 10),
        currencyCode: currency,
        taxName: name?.trim() || "Tax",
        rate: rate ?? null,
        owedMinor: minorIn(amount, currency),
        taxableMinor,
        lineKey: `invoice:${inv.sourceId}:${lineIndex}`,
      });
    }
  });
  return out;
}

/**
 * True for a credit note that reduces sales (not a draft, deleted, an overpayment credit or a
 * prepayment). A prepayment is money on account (#390); with `prepaymentAsCash`, one dated in a
 * period closed before that change is still a sales credit, as it was when the period closed.
 */
export function isSalesCreditNote(
  cn: typeof creditNotes.$inferSelect,
  prepaymentAsCash: (date: string | null | undefined) => boolean = () => true,
): boolean {
  if (cn.visibilityState === 1 || !cn.date) return false;
  if ((cn.v3Status ?? cn.status ?? "").toLowerCase() === "draft") return false;
  if (isPrepaymentCreditType(cn.creditType)) return !prepaymentAsCash(cn.date);
  return !isOverpaymentCreditType(cn.creditType);
}

/** Tax lines reversed by credit notes (negative), on the credit note's date. */
export function creditNoteTaxLines(db: DatabaseClient, baseCurrency: string): TaxLine[] {
  const prepaymentAsCash = loadPrepaymentRule(db);
  const notes = new Map(
    db
      .select()
      .from(creditNotes)
      .all()
      .filter((cn) => isSalesCreditNote(cn, prepaymentAsCash))
      .map((cn) => [cn.sourceId, cn]),
  );
  const out: TaxLine[] = [];
  for (const l of db.select().from(creditNoteLines).all()) {
    const cn = notes.get(l.creditNoteSourceId);
    if (!cn) continue;
    const currency = (cn.currencyCode || baseCurrency).toUpperCase();
    const slots: Array<[string | null, string | null]> = [
      [l.taxName1, l.taxAmount1],
      [l.taxName2, l.taxAmount2],
    ];
    for (const [name, amount] of slots) {
      const minor = minorIn(amount, currency);
      if (minor === 0) continue;
      out.push({
        source: "credit-note",
        sourceId: cn.sourceId,
        date: (cn.date ?? "").slice(0, 10),
        currencyCode: currency,
        taxName: name?.trim() || "Tax",
        rate: null,
        owedMinor: -minor,
        taxableMinor: -minorIn(l.amount, currency),
        lineKey: `credit-note:${cn.sourceId}:${l.id}`,
      });
    }
  }
  return out;
}

/** The taxes recorded on an other-income entry. */
export function otherIncomeTaxes(
  taxesJson: unknown,
  currency?: string | null,
): Array<{ name: string; rate: string | null; amountMinor: number }> {
  return (Array.isArray(taxesJson) ? (taxesJson as Array<Record<string, unknown>>) : [])
    .map((t) => ({
      name: String(t.name ?? t.taxName ?? "Tax").trim() || "Tax",
      rate: t.percent ?? t.rate ?? t.taxPercent ?? null,
      amountMinor: minorIn(t.amount ?? t.taxAmount, currency),
    }))
    .map((t) => ({ ...t, rate: t.rate === null ? null : String(t.rate) }))
    .filter((t) => t.amountMinor !== 0);
}

/**
 * Tax lines charged on other income. Each tax is charged on the amount less its taxes, except that a
 * compound second tax beside a primary one (lineCompounding) is charged on that plus the primary tax.
 */
export function otherIncomeTaxLines(db: DatabaseClient, baseCurrency: string): TaxLine[] {
  const out: TaxLine[] = [];
  const isCompound = compoundTaxLookup(
    db.select({ name: taxes.name, compound: taxes.compound }).from(taxes).all(),
  );
  for (const oi of db.select().from(otherIncomes).all()) {
    if (oi.visibilityState === 1 || !oi.date) continue;
    const currency = (oi.currencyCode || baseCurrency).toUpperCase();
    const list = otherIncomeTaxes(oi.taxesJson, currency);
    const taxMinor = list.reduce((s, t) => s + t.amountMinor, 0);
    const net = minorIn(oi.amount, currency) - taxMinor;
    const { swap, compounded } =
      list.length === 2
        ? lineCompounding({ taxName1: list[0].name, taxName2: list[1].name }, isCompound)
        : { swap: false, compounded: false };
    const compoundAt = compounded ? (swap ? 0 : 1) : -1;
    // The primary tax first: the Tax Summary counts an entry's taxable amount from its first line.
    const order = compoundAt === 0 ? [1, 0] : list.map((_, i) => i);
    for (const i of order) {
      const t = list[i];
      out.push({
        source: "other-income",
        sourceId: oi.sourceId,
        date: oi.date.slice(0, 10),
        currencyCode: currency,
        taxName: t.name,
        rate: t.rate,
        owedMinor: t.amountMinor,
        taxableMinor: i === compoundAt ? net + list[1 - i].amountMinor : net,
        lineKey: `other-income:${oi.sourceId}`,
      });
    }
  }
  return out;
}

export type ExpenseTaxSplit = {
  /** Recoverable taxes: claimed back, posted to each tax's account. */
  recoverable: Array<{ name: string; rate: string | null; amountMinor: number; slot: number }>;
  recoverableMinor: number;
  /** Tax that is part of the expense's cost. */
  nonRecoverableMinor: number;
  /** Every recorded tax, recoverable or not, in slot order (the order they are charged). */
  taxes: Array<{ name: string; amountMinor: number; slot: number }>;
};

/**
 * Each expense's recorded taxes, split into recoverable tax and tax that is part of the cost. An
 * expense in a locked period is split with the settings recorded when it was locked (#170).
 */
export function loadExpenseTaxSplit(
  db: DatabaseClient,
  rules: TaxRules,
): Map<string, ExpenseTaxSplit> {
  // In the expense's currency (minorIn): its tax rows carry it, else the expense's own, else (an
  // old import with neither) the business's base currency, so a KWD business keeps its fils (#491).
  const out = new Map<string, ExpenseTaxSplit>();
  // Once per request: the ledger and the reports each split every expense's tax.
  const dates = requestCached(
    db,
    "expense-dates-currencies",
    () =>
      new Map(
        db
          .select({
            sourceId: expenses.sourceId,
            date: expenses.date,
            currencyCode: expenses.currencyCode,
          })
          .from(expenses)
          .all()
          .map((e) => [e.sourceId, e]),
      ),
  );
  const rows = db
    .select({
      expenseSourceId: expenseTaxes.expenseSourceId,
      slot: expenseTaxes.slot,
      taxName: expenseTaxes.taxName,
      taxPercent: expenseTaxes.taxPercent,
      taxAmount: expenseTaxes.taxAmount,
      currencyCode: expenseTaxes.currencyCode,
    })
    .from(expenseTaxes)
    .all()
    .sort((a, b) => a.slot - b.slot);
  let baseCurrency: string | undefined;
  for (const t of rows) {
    const expense = dates.get(t.expenseSourceId);
    const code =
      expense?.currencyCode ||
      t.currencyCode ||
      (baseCurrency ??= loadReportBusinessInfo(db).baseCurrency);
    // In the currency's own decimals: a JPY tax row stored as 90.91 (before #660) is ¥91.
    const minor = minorIn(lineAmountIn(1, num(t.taxAmount), code), code);
    if (minor === 0) continue;
    const split = out.get(t.expenseSourceId) ?? {
      recoverable: [],
      recoverableMinor: 0,
      nonRecoverableMinor: 0,
      taxes: [],
    };
    const name = t.taxName?.trim() || "Tax";
    split.taxes.push({ name, amountMinor: minor, slot: t.slot });
    if (rules.recoverable(name, expense?.date)) {
      split.recoverable.push({
        name,
        rate: t.taxPercent ?? null,
        amountMinor: minor,
        slot: t.slot,
      });
      split.recoverableMinor += minor;
    } else {
      split.nonRecoverableMinor += minor;
    }
    out.set(t.expenseSourceId, split);
  }
  return out;
}

/**
 * The base each of an expense's two taxes was charged on, by slot: the net, except that a compound
 * tax beside a primary tax (lineCompounding) is charged on the net plus the primary tax, as the
 * expense form works it out (taxesOnAmountMinor).
 */
function expenseTaxBase(
  net: number,
  recorded: ExpenseTaxSplit["taxes"],
  slot: number,
  isCompound: (taxName: string) => boolean,
): number {
  if (recorded.length !== 2) return net;
  const [first, second] = recorded;
  const { swap, compounded } = lineCompounding(
    { taxName1: first.name, taxName2: second.name },
    isCompound,
  );
  if (!compounded) return net;
  const [primary, compound] = swap ? [second, first] : [first, second];
  return slot === compound.slot ? net + primary.amountMinor : net;
}

/** Recoverable tax paid on expenses (negative lines). */
export function expenseTaxLines(
  db: DatabaseClient,
  rules: TaxRules,
  baseCurrency: string,
): TaxLine[] {
  const split = loadExpenseTaxSplit(db, rules);
  const isCompound = compoundTaxLookup(
    db.select({ name: taxes.name, compound: taxes.compound }).from(taxes).all(),
  );
  const out: TaxLine[] = [];
  for (const e of db
    .select({
      sourceId: expenses.sourceId,
      visibilityState: expenses.visibilityState,
      date: expenses.date,
      amount: expenses.amount,
      currencyCode: expenses.currencyCode,
    })
    .from(expenses)
    .all()) {
    if (e.visibilityState === 1 || !e.date) continue;
    const s = split.get(e.sourceId);
    if (!s) continue;
    const currency = (e.currencyCode || baseCurrency).toUpperCase();
    const net = minorIn(e.amount, currency) - s.recoverableMinor - s.nonRecoverableMinor;
    for (const t of s.recoverable) {
      const base = expenseTaxBase(net, s.taxes, t.slot, isCompound);
      out.push({
        source: "expense",
        sourceId: e.sourceId,
        date: e.date.slice(0, 10),
        currencyCode: currency,
        taxName: t.name,
        rate: t.rate,
        owedMinor: -t.amountMinor,
        // An explicit amount can cover only part of an aggregate expense.
        taxableMinor: percentOfMinor(base, t.rate) === t.amountMinor ? base : null,
        lineKey: `expense:${e.sourceId}`,
      });
    }
  }
  return out;
}

/** True for a bill that is in the books (issued, not a draft or deleted), as the ledger posts it. */
export function isPostedBill(b: typeof bills.$inferSelect): boolean {
  return (
    b.visibilityState !== 1 && Boolean(b.issueDate) && (b.status ?? "").toLowerCase() !== "draft"
  );
}

/** Recoverable tax paid on vendor bills (negative lines), on the bill's issue date. */
export function billTaxLines(db: DatabaseClient, rules: TaxRules, baseCurrency: string): TaxLine[] {
  const out: TaxLine[] = [];
  for (const b of db.select().from(bills).all()) {
    if (!isPostedBill(b)) continue;
    const currency = (b.currencyCode || baseCurrency).toUpperCase();
    const taxes = billTaxes(b.rawJson, currency);
    const bases = billTaxBases(b.rawJson, currency);
    for (const t of taxes) {
      if (!rules.recoverable(t.name, b.issueDate)) continue;
      out.push({
        source: "bill",
        sourceId: b.sourceId,
        date: (b.issueDate ?? "").slice(0, 10),
        currencyCode: currency,
        taxName: t.name,
        rate: t.percent,
        owedMinor: -t.amountMinor,
        taxableMinor: bases.get(t.name) ?? null,
        lineKey: `bill:${b.sourceId}`,
      });
    }
  }
  return out;
}

/** Every tax line, from every taxed document. */
export function loadTaxLines(
  db: DatabaseClient,
  opts: {
    baseCurrency: string;
    invoices: TaxLineInvoice[];
    invoiceLines: TaxLineInvoiceLine[];
    rules: TaxRules;
  },
): TaxLine[] {
  const base = opts.baseCurrency.toUpperCase();
  return [
    ...invoiceTaxLines(opts.invoices, opts.invoiceLines, base),
    ...creditNoteTaxLines(db, base),
    ...otherIncomeTaxLines(db, base),
    ...expenseTaxLines(db, opts.rules, base),
    ...billTaxLines(db, opts.rules, base),
  ];
}

/** Tax lines grouped by document, keyed `${source}:${sourceId}` (what the ledger posts per entry). */
export function groupTaxLines(lines: TaxLine[]): Map<string, TaxLine[]> {
  const out = new Map<string, TaxLine[]>();
  for (const l of lines) {
    const key = `${l.source}:${l.sourceId}`;
    const list = out.get(key) ?? [];
    list.push(l);
    out.set(key, list);
  }
  return out;
}
