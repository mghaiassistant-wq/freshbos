/**
 * One place for how income and expenses are measured, so the Profit and Loss
 * report, the dashboard, revenue reports and the ledger all agree.
 *
 * - Income is always net of sales tax (tax collected is a liability, not income).
 * - Accrual basis: an invoice's income is its pre-tax amount.
 * - Cash basis: a payment's income is its share of the invoice's pre-tax amount,
 *   allocated in whole cents over the invoice's payments in date order
 *   (src/server/repositories/cash-allocation.ts), so a partial payment carries a
 *   proportional share of tax and a fully paid invoice carries exactly its net and tax.
 * - Expenses: recoverable tax recorded on an expense is excluded from its cost; tax
 *   that isn't recoverable is part of the cost. Each tax can be set either way; a
 *   tax that isn't follows the business setting (recoverable by default).
 *
 * All arithmetic is done in integer minor units.
 */
import type { DatabaseClient } from "../../db/client";
import { fromMinor, toMinor } from "../../shared/business";
import { moneyScale } from "../../shared/money";

/** Minor units of a currency (cents, or fils for KWD and the other three-decimal currencies, #481). */
const minorIn = (v: number, currency?: string | null): number => toMinor(v, moneyScale(currency));
const amountOfMinor = (minor: number, currency?: string | null): number =>
  fromMinor(minor, moneyScale(currency));
import { loadPrepaymentRule, loadTaxRules } from "./account-mapping";
import { allocateCash } from "./cash-allocation";
import type { CashDocument, CashStep } from "./cash-allocation";
import { creditNoteTaxLines, loadExpenseTaxSplit } from "./tax-lines";
import { creditNotes } from "../../db/schema";
import {
  creditRefunds,
  isOverpaymentCreditType,
  isPrepaymentCreditType,
} from "../../shared/credits";

export type IncomeInvoice = {
  amount: number;
  netAmount: number;
  /** Its currency: amounts are allocated in its minor units (cents when not given). */
  currencyCode?: string | null;
};

/** Accrual-basis income for an invoice: its amount excluding sales tax. */
export function invoiceIncome(inv: IncomeInvoice): number {
  return inv.netAmount;
}

/** Money received against an invoice (a payment), or paid back on a credit note (a refund, negative). */
export type CashReceipt = {
  /** Unique across receipts (a payment's source id, or a refund key). */
  id: string;
  invoiceSourceId: string | null;
  /** A refund of a sales credit note: the credit note it pays back (#213). */
  creditNoteSourceId?: string | null;
  date: string;
  amount: number;
  /** Its currency, for a receipt of no known invoice (else the invoice's or credit's). */
  currencyCode?: string | null;
};

/**
 * Cash-basis income and tax for every receipt (#172): each invoice's receipts, in date order,
 * share out its pre-tax amount and tax in whole minor units of its currency (cents; fils for KWD,
 * #481), up to the invoice's total: what is paid
 * beyond it (`excessMinor`) is an overpayment, client credit rather than income or tax (#68). A
 * receipt with no known invoice is all income.
 *
 * A refund of a sales credit note (`creditNoteSourceId`, in `creditById`) gives back the credit's
 * own net and tax (#213, reported by ApicVir): the credit note already reversed its sales tax on
 * its date, so only its pre-tax share is income given back. Its refunds, in date order, share
 * out the credit's net in whole cents the same way, so a full refund (in one or several parts)
 * gives back exactly the credit's net, and a tax-free credit is all net.
 *
 * `byEntry` has each receipt's step (netMinor = income, taxMinor = sales tax); `byInvoice` has
 * each invoice's allocation, for splitting tax over its tax lines.
 */
export function allocateInvoiceCash(
  invoiceById: Map<string, IncomeInvoice>,
  receipts: CashReceipt[],
  creditById: Map<string, IncomeInvoice> = new Map(),
): {
  byInvoice: Map<string, CashDocument>;
  byEntry: Map<string, CashStep>;
  /** Each sales credit note's refunds, allocated over its total and pre-tax amount. */
  byCredit: Map<string, CashDocument>;
} {
  const grouped = new Map<string, CashReceipt[]>();
  const refundsByCredit = new Map<string, CashReceipt[]>();
  const byEntry = new Map<string, CashStep>();
  for (const r of receipts) {
    if (!r.invoiceSourceId && r.creditNoteSourceId && creditById.has(r.creditNoteSourceId)) {
      const list = refundsByCredit.get(r.creditNoteSourceId) ?? [];
      list.push(r);
      refundsByCredit.set(r.creditNoteSourceId, list);
      continue;
    }
    const inv = r.invoiceSourceId ? invoiceById.get(r.invoiceSourceId) : undefined;
    if (!inv || !r.invoiceSourceId) {
      const [step] = allocateCash(0, 0, [
        { id: r.id, date: r.date, amountMinor: minorIn(r.amount, r.currencyCode) },
      ]).steps;
      byEntry.set(r.id, step);
      continue;
    }
    const list = grouped.get(r.invoiceSourceId) ?? [];
    list.push(r);
    grouped.set(r.invoiceSourceId, list);
  }
  const byInvoice = new Map<string, CashDocument>();
  for (const [invoiceId, list] of grouped) {
    const inv = invoiceById.get(invoiceId)!;
    const doc = allocateCash(
      minorIn(inv.amount, inv.currencyCode),
      minorIn(inv.netAmount, inv.currencyCode),
      list.map((r) => ({
        id: r.id,
        date: (r.date ?? "").slice(0, 10),
        amountMinor: minorIn(r.amount, inv.currencyCode),
      })),
      { capAtTotal: true },
    );
    byInvoice.set(invoiceId, doc);
    for (const step of doc.steps) byEntry.set(step.id, step);
  }
  // Refunds are negative: each takes the change in the credit's cumulative net, uncapped.
  const byCredit = new Map<string, CashDocument>();
  for (const [creditId, list] of refundsByCredit) {
    const cn = creditById.get(creditId)!;
    const doc = allocateCash(
      minorIn(cn.amount, cn.currencyCode),
      minorIn(cn.netAmount, cn.currencyCode),
      list.map((r) => ({
        id: r.id,
        date: (r.date ?? "").slice(0, 10),
        amountMinor: minorIn(r.amount, cn.currencyCode),
      })),
    );
    byCredit.set(creditId, doc);
    for (const step of doc.steps) byEntry.set(step.id, step);
  }
  return { byInvoice, byEntry, byCredit };
}

/** A cash refund of a sales credit note: a negative receipt, in the credit note's currency. */
export type SalesCreditRefund = CashReceipt & {
  currencyCode: string;
  clientSourceId: string | null;
};

/**
 * Sales credit notes' cash refunds and each credit's total and pre-tax amount (its total less the
 * tax it reverses), for `allocateInvoiceCash` (#213). Shared by the cash Profit and Loss and the
 * dashboard, so both give back only a refunded credit's net. Refunds of overpayment credits only
 * settle the Client Credits liability, so they aren't here.
 */
export function loadSalesCreditCash(
  db: DatabaseClient,
  baseCurrency: string,
): { refunds: SalesCreditRefund[]; totals: Map<string, IncomeInvoice> } {
  const rows = db
    .select()
    .from(creditNotes)
    .all()
    .filter((cn) => cn.visibilityState !== 1 && !isOverpaymentCreditType(cn.creditType));
  // A prepayment's refund only settles Client Credits too (#390), except in a period closed
  // before that change, where it was income given back.
  const prepaymentAsCash = loadPrepaymentRule(db);
  const taxMinor = new Map<string, number>();
  for (const tl of creditNoteTaxLines(db, baseCurrency))
    taxMinor.set(tl.sourceId, (taxMinor.get(tl.sourceId) ?? 0) - tl.owedMinor);
  const amountOf = (v: unknown) => {
    const x = Number(String(v ?? "").replaceAll(",", ""));
    return Number.isFinite(x) ? x : 0;
  };
  const totals = new Map<string, IncomeInvoice>();
  const refunds: SalesCreditRefund[] = [];
  for (const cn of rows) {
    const amount = amountOf(cn.amount);
    const currencyCode = (cn.currencyCode || baseCurrency).toUpperCase();
    totals.set(cn.sourceId, {
      amount,
      netAmount: amountOfMinor(
        minorIn(amount, currencyCode) - (taxMinor.get(cn.sourceId) ?? 0),
        currencyCode,
      ),
      currencyCode,
    });
    const prepayment = isPrepaymentCreditType(cn.creditType);
    for (const r of creditRefunds(cn.rawJson)) {
      if (prepayment && prepaymentAsCash(r.date)) continue;
      refunds.push({
        id: `refund:${cn.sourceId}:${r.id}`,
        invoiceSourceId: null,
        creditNoteSourceId: cn.sourceId,
        currencyCode: (cn.currencyCode || baseCurrency).toUpperCase(),
        clientSourceId: cn.clientSourceId,
        date: r.date.slice(0, 10),
        amount: -amountOf(r.amount),
      });
    }
  }
  return { refunds, totals };
}

/** Cash-basis income of one receipt from `allocateInvoiceCash` (the whole amount when not allocated). */
export function receiptIncome(
  byEntry: Map<string, CashStep>,
  id: string,
  amount: number,
  currency?: string | null,
): number {
  const step = byEntry.get(id);
  return step ? amountOfMinor(step.netMinor, currency) : amount;
}

/**
 * Recoverable tax per expense, in minor units: the tax on it that is claimed back. Each tax's own
 * Recoverable setting decides; a tax without one follows the business setting (`recoverableByDefault`).
 */
export function loadRecoverableExpenseTaxMinor(
  db: DatabaseClient,
  recoverableByDefault: boolean,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, split] of loadExpenseTaxSplit(db, loadTaxRules(db, recoverableByDefault)))
    out.set(id, split.recoverableMinor);
  return out;
}

/** The cost of an expense for profit and loss purposes: its amount less its recoverable tax. */
export function expenseCost(
  amount: number,
  recoverableTaxMinor: number,
  currency?: string | null,
): number {
  return amountOfMinor(minorIn(amount, currency) - recoverableTaxMinor, currency);
}
