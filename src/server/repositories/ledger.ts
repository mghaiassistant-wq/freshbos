/**
 * Double-entry posting layer used by the ledger reports (General Ledger, Trial
 * Balance, Balance Sheet, Journal Entry).
 *
 * Ledger lines come from two places:
 *  1. `journal_entry_details`: manual journal entries and anything an importer wrote.
 *  2. A deterministic derivation of the app's own transactions (invoices, payments,
 *     expenses, bills, bill payments, other income, credit notes and sales tax
 *     payments). Each
 *     transaction is turned into balanced debit/credit lines, including sales tax.
 *
 * A transaction that already has lines in `journal_entry_details` (for example
 * because an importer posted it) is not derived a second time.
 *
 * Accounts are looked up by *role* (cash, accounts receivable, revenue, ...) in
 * the business's own chart of accounts, or by an expense category's or a tax's own
 * mapping (src/server/repositories/account-mapping.ts). Sales tax comes from the
 * shared tax calculation in src/server/repositories/tax-lines.ts, the same one the
 * Sales Tax Summary uses.
 */
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { inJsonArray } from "../../db/sql-lists";
import type { DatabaseClient } from "../../db/client";
import { isUncategorizedName, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import {
  bankConnections,
  bankTransactionMatches,
  bankTransactionMatchRecords,
  bankTransactions,
  billLines,
  billPayments,
  bills,
  creditNotes,
  expenses,
  journalEntryDetails,
  manualJournalEntries,
  otherIncomes,
  payments,
  taxPayments,
} from "../../db/schema";
import { currencyDecimals, formatMinor, moneyScale } from "../../shared/money";
import { fromMinor, toMinor } from "../../shared/business";
import {
  creditRefunds,
  isOverpaymentCreditType,
  isPrepaymentCreditType,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import {
  createAccountMapper,
  isCashAccountName,
  prepaymentsAsCashAt,
  loadCategoriesAt,
  loadTaxRules,
  normalizeAccountType,
  ROLE_MATCHERS,
} from "./account-mapping";
import type { AccountType, CategorySetting, Role, RoleAccount } from "./account-mapping";
import { MULTIPLE_MATCH } from "./bank-match-records";
import { billCostLines, billPaymentSettlement } from "./bill-tax";
import { billPaymentLabels } from "./record-labels";
import type { BillLineCategory } from "./bill-tax";
import { loadBusinessTaxRecoverable } from "./business-info";
import { groupTaxLines, loadExpenseTaxSplit, loadTaxLines } from "./tax-lines";
import { loadReportRefunds } from "./report-refunds";
import { isCreditAccount, openingBalanceMinor, openingBalanceOf } from "./opening-balance";
import type { ReportRefundLine } from "./report-refunds";
import type { TaxLine } from "./tax-lines";

/** Every Uncategorized category, and none, is one "Uncategorized Expenses" line (#315, #430). */
function categoryLabel(name: string | null | undefined): string {
  return !name || isUncategorizedName(name) ? UNCATEGORIZED_LABEL : name;
}

export { normalizeAccountType };
export type { AccountType };

export type LedgerLine = {
  sourceId: string;
  entryId: string;
  accountSourceId: string | null;
  accountName: string;
  accountNumber: string;
  accountType: string; // asset | liability | equity | income | expense
  subAccountSourceId: string | null;
  subAccountName: string;
  subAccountNumber: string;
  userEnteredDate: string;
  description: string;
  detailType: string;
  debitAmount: number;
  creditAmount: number;
  currencyCode: string;
  clientSourceId: string | null;
  invoiceSourceId: string | null;
  paymentSourceId: string | null;
  expenseSourceId: string | null;
  /** The expense category of a bill line (bills post per category line, #204). */
  categorySourceId?: string | null;
  /** How many lines a summed line stands for (a report's scoped ledger, see LedgerScope). */
  foldedCount?: number;
};

export type LedgerInvoice = {
  sourceId: string;
  clientSourceId: string | null;
  invoiceNumber: string | null;
  status: string | null;
  currencyCode: string;
  amount: number;
  createDate: string | null;
  description: string | null;
  visibilityState: number;
};

export type LedgerInvoiceLine = {
  invoiceSourceId: string;
  currencyCode: string;
  taxName1: string | null;
  taxRate1?: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2?: string | null;
  taxAmount2: number;
  /** Line amount after its share of the invoice discount. */
  discountedAmount?: number;
  amount?: number;
};

export type LedgerPayment = {
  sourceId: string;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  clientSourceId: string | null;
  currencyCode: string;
  amount: number;
  date: string;
  fromCredit?: boolean;
  visibilityState: number;
};

const num = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const x = Number(v.replaceAll(",", "").trim());
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>)) {
    return num((v as Record<string, unknown>).amount);
  }
  return 0;
};

/**
 * Amounts as integer thousandths: exact for every stored amount, 2 or 3 decimals (#481), so adding,
 * subtracting and comparing never drops a fils. Tax and cost splits come in the currency's own
 * minor units (moneyScale) and are read with `major`.
 */
const mills = (v: number): number => toMinor(v, 3);
const fromMills = (m: number): number => fromMinor(m, 3);
const sub = (a: number, b: number): number => fromMills(mills(a) - mills(b));

/**
 * A ledger line's debit and credit as a report shows them: a negative amount goes on the other side
 * (a credit of -3.09 is a debit of 3.09), so no line looks empty and the columns add up to the
 * totals. The line's effect on the balance is the same.
 */
export function shownSides(debit: number, credit: number): { debit: number; credit: number } {
  const d = mills(debit);
  const c = mills(credit);
  return {
    debit: fromMills(Math.max(d, 0) + Math.max(-c, 0)),
    credit: fromMills(Math.max(c, 0) + Math.max(-d, 0)),
  };
}
/** Minor units of a currency (cents, or fils for KWD) as an amount, and back. */
const major = (minor: number, currency: string): number => fromMinor(minor, moneyScale(currency));
const minorIn = (v: number, currency: string): number => toMinor(v, moneyScale(currency));

export type DerivedLedgerOptions = {
  baseCurrency: string;
  invoices: LedgerInvoice[];
  invoiceLines: LedgerInvoiceLine[];
  payments: LedgerPayment[];
  /**
   * The business-wide default for whether tax paid on expenses is recoverable (a tax's own
   * Recoverable setting wins). Defaults to the business setting.
   */
  expenseTaxRecoverable?: boolean;
  /**
   * A report's view of the books, so years of lines aren't all held in memory (a Durable Object has
   * 128 MB): only lines in `currency` dated on or before `end`, and lines before `foldBefore` summed
   * into one opening line per account, sub-account, line kind, client and side (debit or credit),
   * dated the day before (a bill's lines are kept). Balances, starting balances, retained earnings
   * and openings come out the same; lines before `foldBefore` lose their own date, description and
   * documents.
   */
  scope?: LedgerScope;
  /** Each line as it is posted, none kept (for a pass over the whole ledger in bounded memory). */
  onLine?: (line: LedgerLine) => void;
};

export type LedgerScope = {
  currency: string;
  end: string;
  /** Lines dated before this are summed into opening lines (the day before it). */
  foldBefore: string;
  /**
   * More dates a report compares lines against (its start, a fiscal year start). When lines from
   * `foldBefore` on are summed too (`fold`, or past `maxLines`), they are summed per stretch
   * between these dates, so every such comparison comes out the same.
   */
  breaks?: string[];
  /** Only lines the report reads (a filter on account type, kind, account...). */
  keep?: (line: LedgerLine) => boolean;
  /** A name for `keep` (results are reused by name within a request). */
  keepKey?: string;
  /**
   * Sum the lines from `foldBefore` on too: "period" per stretch between `breaks`, "month" per
   * month as well. For reports that only total by account (and month).
   */
  fold?: "period" | "month";
  /** Summed lines only by account and side (not by kind, client or category). */
  byAccountOnly?: boolean;
  /** Past this many lines from `foldBefore` on, sum them by "period" (the report says so). */
  maxLines?: number;
  /** Keep only about this many of the newest lines (whole days); older ones only count in `stats`. */
  newest?: number;
  /** `stats` counts and totals the kept lines dated on or after this. */
  statsFrom?: string;
};

/** What a scoped ledger summed or left out, for the report to say so (count and totals). */
export type LedgerStats = {
  count: number;
  /** Totals in thousandths (exact for 2- and 3-decimal currencies, #481). */
  debitMinor: number;
  creditMinor: number;
  /** Lines were summed by period because there were more than `maxLines`. */
  overflowed: boolean;
  /** Lines were left out because there were more than `newest`. */
  trimmed: boolean;
};

export type ScopedLedgerLines = LedgerLine[] & { stats?: LedgerStats };

type FoldedLine = LedgerLine & { debitMinor: number; creditMinor: number; foldedCount: number };

const dayBefore = (iso: string): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/**
 * A report's view of the ledger, built as lines are posted so years of lines are never all held:
 * only its currency up to its end date, only the lines it reads, and lines it only totals summed
 * into one line per account, sub-account, kind, client, category and side (debit or credit) and
 * stretch of dates. A summed line carries the date of the first line in it (inside its stretch), so
 * every comparison a report makes against its dates comes out the same. Unless the view only
 * totals, a bill's lines aren't summed: a cash-basis Profit and Loss shares a payment over the
 * lines of an older bill.
 */
function scopedLedger(scope: LedgerScope | undefined) {
  let lines: LedgerLine[] = [];
  const folded = new Map<string, FoldedLine>();
  const breaks = scope
    ? Array.from(new Set([scope.foldBefore, ...(scope.breaks ?? [])]))
        .filter((d) => d && d >= scope.foldBefore)
        .sort()
    : [];
  const openingDate = scope ? dayBefore(scope.foldBefore) : "";
  const stats: LedgerStats = {
    count: 0,
    debitMinor: 0,
    creditMinor: 0,
    overflowed: false,
    trimmed: false,
  };
  let foldAll = Boolean(scope?.fold);
  /** Kept lines' dates, oldest first, for `newest`. */
  let cutoff = "";

  const stretchOf = (date: string): number => {
    let i = 0;
    while (i < breaks.length && date >= breaks[i]) i += 1;
    return i;
  };

  const fold = (posted: LedgerLine) => {
    let line = posted;
    const date = line.userEnteredDate;
    const stretch = date < (scope?.foldBefore ?? "") ? 0 : stretchOf(date);
    const debitMinor = mills(line.debitAmount);
    const creditMinor = mills(line.creditAmount);
    const side = debitMinor && creditMinor ? "b" : debitMinor ? "d" : "c";
    const key = [
      line.accountSourceId,
      line.accountName,
      line.accountNumber,
      line.accountType,
      line.subAccountSourceId,
      line.subAccountName,
      line.subAccountNumber,
      ...(scope?.byAccountOnly
        ? []
        : [line.detailType, line.clientSourceId, line.categorySourceId]),
      side,
      stretch,
      stretch > 0 && scope?.fold === "month" ? date.slice(0, 7) : "",
    ].join("\u0000");
    const prior = folded.get(key);
    if (!prior && scope?.byAccountOnly)
      line = { ...line, detailType: "summed", clientSourceId: null, categorySourceId: null };
    const count = (line as Partial<FoldedLine>).foldedCount ?? 1;
    if (prior) {
      prior.debitMinor += debitMinor;
      prior.creditMinor += creditMinor;
      prior.foldedCount += count;
      return;
    }
    const id = `${stretch === 0 ? "opening" : "summed"}-${folded.size + 1}`;
    folded.set(key, {
      ...line,
      sourceId: id,
      entryId: id,
      userEnteredDate: stretch === 0 ? openingDate : date,
      description: stretch === 0 ? "Opening balance" : "Summed lines",
      invoiceSourceId: null,
      paymentSourceId: null,
      expenseSourceId: null,
      debitMinor,
      creditMinor,
      foldedCount: count,
    });
  };

  return {
    add(line: LedgerLine) {
      if (!scope) {
        lines.push(line);
        return;
      }
      const date = line.userEnteredDate;
      if (line.currencyCode !== scope.currency || !date || date > scope.end) return;
      if (scope.keep && !scope.keep(line)) return;
      if (scope.statsFrom !== undefined && date >= scope.statsFrom) {
        stats.count += 1;
        // As the report shows them (shownSides), so the shown lines add up to these totals.
        const shown = shownSides(line.debitAmount, line.creditAmount);
        stats.debitMinor += mills(shown.debit);
        stats.creditMinor += mills(shown.credit);
      }
      // Views that only total (fold) don't need a bill's lines whole.
      if (line.detailType === "bill" && !foldAll) {
        lines.push(line);
        return;
      }
      if (date < scope.foldBefore || foldAll) {
        fold(line);
        return;
      }
      if (scope.newest !== undefined) {
        if (date < cutoff) {
          stats.trimmed = true;
          return;
        }
        lines.push(line);
        if (lines.length > scope.newest * 2) {
          // Keep the newest `newest` lines, whole days.
          const dates = lines.map((l) => l.userEnteredDate).sort();
          cutoff = dates[dates.length - scope.newest];
          lines = lines.filter((l) => l.userEnteredDate >= cutoff);
          stats.trimmed = true;
        }
        return;
      }
      lines.push(line);
      if (scope.maxLines !== undefined && lines.length > scope.maxLines) {
        // Too many to list: from here on every line is summed (bills stay whole).
        stats.overflowed = true;
        foldAll = true;
        const kept = lines;
        lines = [];
        for (const l of kept) fold(l);
      }
    },
    result(): ScopedLedgerLines {
      const out: ScopedLedgerLines = [];
      for (const { debitMinor, creditMinor, foldedCount, ...line } of folded.values())
        out.push({
          ...line,
          debitAmount: fromMills(debitMinor),
          creditAmount: fromMills(creditMinor),
          ...(foldedCount > 1 ? { foldedCount } : {}),
        });
      for (const l of lines) out.push(l);
      if (scope) out.stats = stats;
      return out;
    },
  };
}

/** Returns every ledger line: stored journal lines plus lines derived from the app's transactions. */
export function loadLedgerLines(db: DatabaseClient, opts: DerivedLedgerOptions): ScopedLedgerLines {
  const base = opts.baseCurrency.toUpperCase();
  const cur = (c: string | null | undefined) => (c || base).toUpperCase();
  const rules = loadTaxRules(db, opts.expenseTaxRecoverable ?? loadBusinessTaxRecoverable(db));
  const accounts = createAccountMapper(db, rules);
  const taxLines = groupTaxLines(
    loadTaxLines(db, {
      baseCurrency: base,
      invoices: opts.invoices,
      invoiceLines: opts.invoiceLines,
      rules,
    }),
  );
  /** A document's taxes, summed per tax name, in minor units (+ owed, − credit or recoverable). */
  const taxesOf = (source: TaxLine["source"], sourceId: string): Map<string, number> => {
    const m = new Map<string, number>();
    for (const l of taxLines.get(`${source}:${sourceId}`) ?? [])
      m.set(l.taxName, (m.get(l.taxName) ?? 0) + l.owedMinor);
    return m;
  };
  const sumMinor = (m: Map<string, number>) => Array.from(m.values()).reduce((a, b) => a + b, 0);
  const result = opts.onLine
    ? {
        add: opts.onLine,
        result: (): ScopedLedgerLines => [],
      }
    : scopedLedger(opts.scope);

  const postedInvoices = new Set<string>();
  const postedPayments = new Set<string>();
  const postedExpenses = new Set<string>();
  const postedCreditNotes = new Set<string>();

  // Lines of a deleted manual journal entry stay out of the books (older installs only
  // soft-deleted the header and left its lines behind).
  const deletedManualEntries = new Set(
    db
      .select({
        sourceId: manualJournalEntries.sourceId,
        vis: manualJournalEntries.visibilityState,
      })
      .from(manualJournalEntries)
      .all()
      .filter((m) => m.vis === 1)
      .map((m) => m.sourceId),
  );

  for (const d of db.select().from(journalEntryDetails).all()) {
    if (d.detailType === "manual" && d.entryId && deletedManualEntries.has(d.entryId)) continue;
    const dt = (d.userEnteredDate ?? "").slice(0, 10);
    if (d.paymentSourceId) postedPayments.add(d.paymentSourceId);
    else if (d.invoiceSourceId) postedInvoices.add(d.invoiceSourceId);
    if (d.expenseSourceId) postedExpenses.add(d.expenseSourceId);
    if (d.creditNoteSourceId) postedCreditNotes.add(d.creditNoteSourceId);
    result.add({
      sourceId: d.sourceId,
      entryId: d.entryId ?? d.sourceId,
      accountSourceId: d.accountSourceId,
      accountName: d.accountName || "Account",
      accountNumber: d.accountNumber || "",
      accountType: normalizeAccountType(d.accountType) ?? "asset",
      subAccountSourceId: d.subAccountSourceId,
      subAccountName: d.subAccountName || d.accountName || "General",
      subAccountNumber: d.subAccountNumber || "",
      userEnteredDate: dt,
      description: d.description || d.name || "",
      detailType: d.detailType || "entry",
      debitAmount: num(d.debitAmount),
      creditAmount: num(d.creditAmount),
      currencyCode: cur(d.currencyCode),
      clientSourceId: d.clientSourceId,
      invoiceSourceId: d.invoiceSourceId,
      paymentSourceId: d.paymentSourceId,
      expenseSourceId: d.expenseSourceId,
    });
  }

  type PostArgs = {
    entryId: string;
    role: Role;
    /** The account to post to, when it isn't the role's default (a category's or a tax's mapping). */
    account?: RoleAccount;
    subAccountName?: string;
    date: string;
    description: string;
    detailType: string;
    debit?: number;
    credit?: number;
    currencyCode: string;
    clientSourceId?: string | null;
    invoiceSourceId?: string | null;
    paymentSourceId?: string | null;
    expenseSourceId?: string | null;
    categorySourceId?: string | null;
  };
  let seq = 0;
  const post = (a: PostArgs) => {
    const debit = a.debit ?? 0;
    const credit = a.credit ?? 0;
    if (mills(debit) === 0 && mills(credit) === 0) return;
    const acct = a.account ?? accounts.role(a.role, a.date);
    seq += 1;
    result.add({
      sourceId: `${a.entryId}-${seq}`,
      entryId: a.entryId,
      accountSourceId: acct.accountSourceId,
      accountName: acct.accountName,
      accountNumber: acct.accountNumber,
      accountType: acct.accountType,
      // A mapping to a sub-account posts to it; otherwise the category or tax names the line.
      subAccountSourceId: acct.subAccountSourceId ?? null,
      subAccountName: acct.subAccountName || a.subAccountName || acct.accountName,
      subAccountNumber: acct.subAccountNumber ?? "",
      userEnteredDate: a.date,
      description: a.description,
      detailType: a.detailType,
      debitAmount: debit,
      creditAmount: credit,
      currencyCode: a.currencyCode,
      clientSourceId: a.clientSourceId ?? null,
      invoiceSourceId: a.invoiceSourceId ?? null,
      paymentSourceId: a.paymentSourceId ?? null,
      expenseSourceId: a.expenseSourceId ?? null,
      ...(a.categorySourceId ? { categorySourceId: a.categorySourceId } : {}),
    });
  };

  /** Posts a document's taxes to each tax's account: credit what is owed, debit a credit. */
  const postTaxes = (
    taxes: Map<string, number>,
    label: string,
    common: Omit<PostArgs, "role" | "description" | "detailType">,
  ) => {
    for (const [name, minor] of taxes) {
      const amount = major(Math.abs(minor), common.currencyCode);
      post({
        ...common,
        role: "salesTax",
        account: accounts.tax(name, common.date),
        subAccountName: name,
        description: `${label} — ${name}`,
        detailType: "tax",
        ...(minor >= 0 ? { credit: amount } : { debit: amount }),
      });
    }
  };

  // ---- Invoices: Dr AR (gross) / Cr Sales (net) / Cr Sales Tax Payable (per tax) ----
  // An invoice's description is its first line's name: only name it on a one-line invoice (#704).
  const invoiceLineCount = new Map<string, number>();
  for (const l of opts.invoiceLines)
    invoiceLineCount.set(l.invoiceSourceId, (invoiceLineCount.get(l.invoiceSourceId) ?? 0) + 1);
  for (const inv of opts.invoices) {
    if (inv.visibilityState === 1) continue;
    const status = (inv.status ?? "").toLowerCase();
    if (status === "1" || status === "draft") continue;
    if (!inv.createDate || postedInvoices.has(inv.sourceId)) continue;
    const date = inv.createDate.slice(0, 10);
    const entryId = `inv-${inv.sourceId}`;
    const label = `Invoice #${inv.invoiceNumber ?? inv.sourceId}`;
    const taxes = taxesOf("invoice", inv.sourceId);
    const taxTotal = major(sumMinor(taxes), cur(inv.currencyCode));
    const common = {
      entryId,
      date,
      currencyCode: cur(inv.currencyCode),
      clientSourceId: inv.clientSourceId,
      invoiceSourceId: inv.sourceId,
    };
    post({ ...common, role: "ar", description: label, detailType: "invoice", debit: inv.amount });
    post({
      ...common,
      role: "revenue",
      description:
        inv.description && (invoiceLineCount.get(inv.sourceId) ?? 0) <= 1
          ? `${label} — ${inv.description}`
          : label,
      detailType: "sales",
      credit: sub(inv.amount, taxTotal),
    });
    postTaxes(taxes, label, common);
  }

  // Refunds of online payments (#712): the payment (and the rounding or tip booked with its charge)
  // stays at what was received on its own date, and each refund is its own entry on the refund's
  // date, so a refund never changes a past (or locked) period. See ./report-refunds.ts.
  const refunds = loadReportRefunds(db);
  const refundLinesOf = new Map<string, ReportRefundLine[]>();
  for (const l of refunds.lines) {
    const key = `${l.table}:${l.sourceId}`;
    refundLinesOf.set(key, [...(refundLinesOf.get(key) ?? []), l]);
  }
  const receivedOf = (table: ReportRefundLine["table"], sourceId: string, now: unknown): number =>
    refunds.received.get(`${table}:${sourceId}`) ?? num(now);

  // ---- Payments: Dr Cash (or Client Credits when paid from a credit) / Cr AR;
  // a refund of an online payment: Dr AR / Cr Cash on the refund's date ----
  for (const pay of opts.payments) {
    if (pay.visibilityState === 1 || !pay.date || postedPayments.has(pay.sourceId)) continue;
    const entryId = `pay-${pay.sourceId}`;
    const ref = pay.invoiceNumber ? ` for Invoice #${pay.invoiceNumber}` : "";
    const common = {
      entryId,
      date: pay.date,
      currencyCode: cur(pay.currencyCode),
      clientSourceId: pay.clientSourceId,
      invoiceSourceId: pay.invoiceSourceId,
      paymentSourceId: pay.sourceId,
    };
    const received = receivedOf("payments", pay.sourceId, pay.amount);
    post({
      ...common,
      role: pay.fromCredit ? "clientCredit" : "cash",
      description: `Payment${ref}`,
      detailType: "payment",
      debit: received,
    });
    post({
      ...common,
      role: "ar",
      description: `Payment applied${ref}`,
      detailType: "payment",
      credit: received,
    });
    for (const r of refundLinesOf.get(`payments:${pay.sourceId}`) ?? []) {
      const rc = { ...common, entryId: `pay-refund-${pay.sourceId}-${r.refundId}`, date: r.date };
      post({
        ...rc,
        role: "ar",
        description: `Refund of payment${ref}`,
        detailType: "payment-refund",
        debit: r.amount,
      });
      post({
        ...rc,
        role: "cash",
        description: `Refund of payment${ref}`,
        detailType: "payment-refund",
        credit: r.amount,
      });
    }
  }

  // ---- Expenses: Dr Expense/COGS (net of recoverable tax) / Dr Sales Tax (recoverable tax) /
  // Cr Cash (gross). Tax that isn't recoverable stays in the expense's cost. ----
  const expenseTaxSplit = loadExpenseTaxSplit(db, rules);
  for (const e of db
    .select({
      sourceId: expenses.sourceId,
      visibilityState: expenses.visibilityState,
      date: expenses.date,
      amount: expenses.amount,
      categorySourceId: expenses.categorySourceId,
      isCogs: expenses.isCogs,
      vendor: expenses.vendor,
      notes: expenses.notes,
      currencyCode: expenses.currencyCode,
      clientSourceId: expenses.clientSourceId,
    })
    .from(expenses)
    .all()) {
    if (e.visibilityState === 1 || !e.date || postedExpenses.has(e.sourceId)) continue;
    const date = e.date.slice(0, 10);
    const amount = num(e.amount);
    const recoverableMinor = expenseTaxSplit.get(e.sourceId)?.recoverableMinor ?? 0;
    // The category as it was on the expense's date (a locked period keeps its settings, #170).
    const cat = accounts.category(e.categorySourceId, date);
    const isCogs = Boolean(e.isCogs || cat?.isCogs);
    const entryId = `exp-${e.sourceId}`;
    const label = `Expense${e.vendor ? ` — ${e.vendor}` : ""}`;
    const common = {
      entryId,
      date,
      currencyCode: cur(e.currencyCode),
      clientSourceId: e.clientSourceId,
      expenseSourceId: e.sourceId,
    };
    post({
      ...common,
      role: isCogs ? "cogs" : "expense",
      account: accounts.expense(cat, isCogs, date),
      subAccountName: categoryLabel(cat?.category),
      description: e.notes ? `${label}: ${e.notes}` : label,
      detailType: "expense",
      debit: major(minorIn(amount, common.currencyCode) - recoverableMinor, common.currencyCode),
    });
    postTaxes(taxesOf("expense", e.sourceId), label, common);
    post({ ...common, role: "cash", description: label, detailType: "expense", credit: amount });
  }

  // ---- Bills: Dr Expense (per line, to its category's account) / Cr AP;
  // bill payments: Dr AP / Cr Cash ----
  const categoriesAt = loadCategoriesAt(db, rules);
  const categoryByName = new WeakMap<Map<string, CategorySetting>, Map<string, CategorySetting>>();
  /** A bill line's expense category on `date`: by id, else by name (bills store the name). */
  const billCategory = (c: BillLineCategory, date: string): CategorySetting | undefined => {
    const cats = categoriesAt(date);
    if (c.sourceId && cats.has(c.sourceId)) return cats.get(c.sourceId);
    if (!c.name) return undefined;
    let byName = categoryByName.get(cats);
    if (!byName) {
      byName = new Map();
      for (const cat of cats.values()) {
        const key = (cat.category ?? "").trim().toLowerCase();
        if (key && !byName.has(key)) byName.set(key, cat);
      }
      categoryByName.set(cats, byName);
    }
    return byName.get(c.name.trim().toLowerCase());
  };
  const firstLineByBill = new Map<string, string>();
  for (const l of db.select().from(billLines).all())
    if (l.description && !firstLineByBill.has(l.billSourceId))
      firstLineByBill.set(l.billSourceId, l.description);
  for (const b of db.select().from(bills).all()) {
    if (b.visibilityState === 1 || !b.issueDate) continue;
    const status = (b.status ?? "").toLowerCase();
    if (status === "draft") continue;
    const entryId = `bill-${b.sourceId}`;
    const label = `Bill #${b.billNumber ?? b.sourceId}`;
    const date = b.issueDate.slice(0, 10);
    const common = { entryId, date, currencyCode: cur(b.currencyCode) };
    // Like a paid expense (#160): each line's cost to its category's expense account (#204, as
    // FreshBooks posts a bill), the recoverable tax to each tax's account (the shared tax lines),
    // the total to Accounts Payable. Tax that isn't recoverable stays in the cost.
    const amount = num(b.amount);
    const taxes = taxesOf("bill", b.sourceId);
    const costMinor = minorIn(amount, common.currencyCode) + sumMinor(taxes);
    for (const line of billCostLines(
      b.rawJson,
      costMinor,
      (name) => rules.recoverable(name, date),
      common.currencyCode,
    )) {
      const cat = billCategory(line.category, date);
      const isCogs = Boolean(cat?.isCogs);
      const desc =
        line.description ?? firstLineByBill.get(b.sourceId) ?? line.category.name ?? null;
      post({
        ...common,
        role: isCogs ? "cogs" : "expense",
        account: accounts.expense(cat, isCogs, date),
        subAccountName:
          cat?.category || line.category.name
            ? categoryLabel(cat?.category || line.category.name)
            : "Bills",
        categorySourceId: cat?.sourceId ?? null,
        description: desc ? `${label} — ${desc}` : label,
        detailType: "bill",
        ...(line.costMinor >= 0
          ? { debit: major(line.costMinor, common.currencyCode) }
          : { credit: major(-line.costMinor, common.currencyCode) }),
      });
    }
    postTaxes(taxes, label, common);
    post({ ...common, role: "ap", description: label, detailType: "bill", credit: amount });
  }
  // What a payment pays beyond its bill (#233) is money the supplier owes back: Supplier Credits,
  // an asset, not a smaller Accounts Payable for the suppliers still owed. New payments can't pay
  // more than is owed; this keeps payments stored before that from misstating Accounts Payable.
  // A stored payment that pays no bill (no bill, an unknown one, or another vendor's, #257) is all
  // Supplier Credits: the cash left once, and no supplier's debt is lower until it is linked.
  const settlement = billPaymentSettlement(db, base);
  const billPaymentLabel = billPaymentLabels(db);
  for (const bp of db.select().from(billPayments).all()) {
    if (bp.visibilityState === 1 || !bp.date) continue;
    const entryId = `billpay-${bp.sourceId}`;
    const common = { entryId, date: bp.date.slice(0, 10), currencyCode: cur(bp.currencyCode) };
    const amount = num(bp.amount);
    const s = settlement.get(bp.sourceId);
    const label = billPaymentLabel(bp.sourceId);
    const excess = major(s?.excessMinor ?? 0, common.currencyCode);
    const settled = sub(amount, excess);
    if (settled !== 0 || !s?.problem)
      post({
        ...common,
        role: "ap",
        description: label,
        detailType: "bill-payment",
        debit: settled,
      });
    if (excess !== 0)
      post({
        ...common,
        role: "supplierCredit",
        description: s?.problem
          ? `${label} (pays no bill, needs review)`
          : `${label} (beyond the bill)`,
        detailType: "bill-payment",
        ...(excess > 0 ? { debit: excess } : { credit: -excess }),
      });
    post({
      ...common,
      role: "cash",
      description: label,
      detailType: "bill-payment",
      credit: amount,
    });
  }

  // ---- Other income: Dr Cash / Cr Other Income (net) / Cr Sales Tax ----
  for (const oi of db.select().from(otherIncomes).all()) {
    if (oi.visibilityState === 1 || !oi.date) continue;
    const amount = receivedOf("otherIncomes", oi.sourceId, oi.amount);
    const taxes = taxesOf("other-income", oi.sourceId);
    const taxTotal = major(sumMinor(taxes), cur(oi.currencyCode));
    const entryId = `oinc-${oi.sourceId}`;
    const label = `Other income${oi.sourceName ? ` — ${oi.sourceName}` : ""}`;
    const common = {
      entryId,
      date: oi.date.slice(0, 10),
      currencyCode: cur(oi.currencyCode),
      clientSourceId: oi.clientSourceId ?? null,
    };
    post({
      ...common,
      role: "cash",
      description: label,
      detailType: "other-income",
      debit: amount,
    });
    post({
      ...common,
      role: "otherIncome",
      subAccountName: oi.categoryName || undefined,
      description: label,
      detailType: "other-income",
      credit: sub(amount, taxTotal),
    });
    postTaxes(taxes, label, common);
    // A refund that gave back the tip or Card Rounding booked with a charge (#712).
    for (const r of refundLinesOf.get(`otherIncomes:${oi.sourceId}`) ?? []) {
      const rc = { ...common, entryId: `oinc-refund-${oi.sourceId}-${r.refundId}`, date: r.date };
      post({
        ...rc,
        role: "otherIncome",
        subAccountName: oi.categoryName || undefined,
        description: `Refund of ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
        detailType: "other-income",
        debit: r.amount,
      });
      post({
        ...rc,
        role: "cash",
        description: `Refund of ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
        detailType: "other-income",
        credit: r.amount,
      });
    }
  }

  // ---- Credit notes: Dr Sales (net) / Dr Sales Tax / Cr Client Credits (gross) ----
  // (Overpayment credits and refunds are handled in the same loop, below.)
  // Each invoice's payments, in date order: what they pay beyond its total is the receivable an
  // overpayment credit moves to Client Credits, on the date each payment created it (#212).
  const invoiceById = new Map(opts.invoices.map((i) => [i.sourceId, i]));
  const paymentsByInvoice = new Map<string, LedgerPayment[]>();
  for (const pay of opts.payments) {
    if (pay.visibilityState === 1 || !pay.invoiceSourceId) continue;
    const list = paymentsByInvoice.get(pay.invoiceSourceId) ?? [];
    list.push(pay);
    paymentsByInvoice.set(pay.invoiceSourceId, list);
  }
  /**
   * The excess each payment adds to an invoice's overpayment (minor units, by date): the change
   * in max(0, paid so far − total). A later payment adds only its own excess, so a report as of an
   * earlier date keeps the receivable and credit it had then (#212, reported by ApicVir).
   */
  const overpaymentIncrements = (
    inv: LedgerInvoice,
    fallbackDate: string,
  ): Array<{ date: string; minor: number }> => {
    // Minor units of the invoice's currency; its payments are in the same currency.
    const currency = cur(inv.currencyCode);
    const totalMinor = minorIn(inv.amount, currency);
    const out: Array<{ date: string; minor: number }> = [];
    let paid = 0;
    const sorted = [...(paymentsByInvoice.get(inv.sourceId) ?? [])].sort(
      (a, b) =>
        (a.date ?? "").localeCompare(b.date ?? "") ||
        a.sourceId.localeCompare(b.sourceId, undefined, { numeric: true }),
    );
    for (const pay of sorted) {
      const before = Math.max(0, paid - totalMinor);
      paid += minorIn(pay.amount, currency);
      const minor = Math.max(0, paid - totalMinor) - before;
      if (minor === 0) continue;
      const date = (pay.date ?? "").slice(0, 10) || fallbackDate;
      const last = out[out.length - 1];
      if (last && last.date === date) last.minor += minor;
      else out.push({ date, minor });
    }
    return out;
  };

  for (const cn of db.select().from(creditNotes).all()) {
    if (cn.visibilityState === 1 || !cn.date) continue;
    const status = (cn.v3Status ?? cn.status ?? "").toLowerCase();
    if (status === "draft") continue;
    const amount = num(cn.amount);
    const overpayment = isOverpaymentCreditType(cn.creditType);
    const prepayment = isPrepaymentCreditType(cn.creditType);
    // A prepayment is money on account (#390), except in a period closed before that change,
    // which keeps the sales reduction it was closed with.
    const prepaymentCash = prepayment && prepaymentsAsCashAt(rules.closeFor(cn.date));
    const label = overpayment
      ? `Overpayment credit #${cn.creditNumber ?? cn.sourceId}`
      : prepayment
        ? `Prepayment #${cn.creditNumber ?? cn.sourceId}`
        : `Credit note #${cn.creditNumber ?? cn.sourceId}`;
    const common = {
      date: cn.date.slice(0, 10),
      currencyCode: cur(cn.currencyCode),
      clientSourceId: cn.clientSourceId,
    };

    // ---- Credit refunds (any credit type): Dr Client Credits / Cr Cash ----
    for (const r of creditRefunds(cn.rawJson)) {
      if (!r.date) continue;
      const entryId = `credit-refund-${cn.sourceId}-${r.id}`;
      const rc = { ...common, entryId, date: r.date.slice(0, 10) };
      post({
        ...rc,
        role: "clientCredit",
        description: `Refund of ${label}`,
        detailType: "credit-refund",
        debit: num(r.amount),
      });
      post({
        ...rc,
        role: "cash",
        description: `Refund of ${label}`,
        detailType: "credit-refund",
        credit: num(r.amount),
      });
    }

    if (postedCreditNotes.has(cn.sourceId)) continue;

    // ---- Overpayment credits: not a sales reduction. The extra cash was received against the
    // invoice (Dr Cash / Cr AR on the payment), which leaves a credit balance in Accounts
    // Receivable; this entry moves it to the Client Credits liability: Dr AR / Cr Client Credits.
    // An overpayment credit with no overpaid invoice behind it (imported, or entered by hand) is
    // money received on account: Dr Cash / Cr Client Credits. So is a prepayment credit (#390):
    // the client paid before there was an invoice, so it is cash in and a liability, and becomes
    // income only when it pays an invoice (Dr Client Credits / Cr AR on that payment). ----
    if (overpayment || prepaymentCash) {
      const entryId = `${prepayment ? "prepay" : "overpay"}-${cn.sourceId}`;
      const detailType = prepayment ? "prepayment" : "overpayment";
      const invId = overpaymentInvoiceSourceId(cn);
      const inv = invId ? invoiceById.get(invId) : undefined;
      // Each payment's excess moves on that payment's date, up to the credit's amount; any part of
      // the credit no overpayment explains is money received on account, on the credit's date.
      const increments =
        inv && inv.visibilityState !== 1 ? overpaymentIncrements(inv, common.date) : [];
      let arMinor = 0;
      increments.forEach((step, i) => {
        const minor = Math.min(step.minor, minorIn(amount, common.currencyCode) - arMinor);
        if (minor <= 0) return;
        arMinor += minor;
        const oc = { ...common, entryId: i === 0 ? entryId : `${entryId}-${i}`, date: step.date };
        post({
          ...oc,
          role: "ar",
          description: label,
          detailType,
          debit: major(minor, common.currencyCode),
          invoiceSourceId: inv?.sourceId ?? null,
        });
        post({
          ...oc,
          role: "clientCredit",
          description: label,
          detailType,
          credit: major(minor, common.currencyCode),
        });
      });
      const cashPart = sub(amount, major(arMinor, common.currencyCode));
      const oc = { ...common, entryId: arMinor > 0 ? `${entryId}-cash` : entryId };
      post({ ...oc, role: "cash", description: label, detailType, debit: cashPart });
      post({
        ...oc,
        role: "clientCredit",
        description: label,
        detailType,
        credit: cashPart,
      });
      continue;
    }

    // Tax lines of a credit note are negative (they reduce the tax owed).
    const taxes = taxesOf("credit-note", cn.sourceId);
    const taxTotal = -major(sumMinor(taxes), common.currencyCode);
    const entryId = `credit-${cn.sourceId}`;
    post({
      ...common,
      entryId,
      role: "revenue",
      description: label,
      detailType: "credit-note",
      debit: sub(amount, taxTotal),
    });
    postTaxes(taxes, label, { ...common, entryId });
    post({
      ...common,
      entryId,
      role: "clientCredit",
      description: label,
      detailType: "credit-note",
      credit: amount,
    });
  }

  // ---- Sales tax payments: Dr Sales Taxes Payable (the tax) / Cr Cash. A refund from the tax
  // agency (negative amount) is the reverse: Dr Cash / Cr Sales Taxes Payable. ----
  for (const tp of db.select().from(taxPayments).all()) {
    if (!tp.date || tp.amountMinor === 0) continue;
    const amount = Number(formatMinor(Math.abs(tp.amountMinor), currencyDecimals(tp.currencyCode)));
    const refund = tp.amountMinor < 0;
    const label = `${refund ? "Sales tax refund" : "Sales tax payment"} — ${tp.taxName}${
      tp.reference ? ` (${tp.reference})` : ""
    }`;
    const common = {
      entryId: tp.sourceId,
      date: tp.date.slice(0, 10),
      currencyCode: cur(tp.currencyCode),
      description: label,
      detailType: "tax-payment",
    };
    post({
      ...common,
      role: "salesTax",
      account: accounts.tax(tp.taxName, common.date),
      subAccountName: tp.taxName,
      ...(refund ? { credit: amount } : { debit: amount }),
    });
    post({ ...common, role: "cash", ...(refund ? { debit: amount } : { credit: amount }) });
  }

  // ---- Bank transactions marked as owner's equity or a loan (bank reconciliation) ----
  // Money in: Dr Cash / Cr Owner's Equity (or Loans Payable). Money out: the reverse. Transfers
  // between the business's own accounts move cash to cash and post nothing here (below, they move
  // between the accounts that have a ledger account of their own).
  // One join, not a lookup per match (a ledger over thousands of matches).
  for (const { m, tx } of db
    .select({ m: bankTransactionMatches, tx: bankTransactions })
    .from(bankTransactionMatches)
    .innerJoin(
      bankTransactions,
      eq(bankTransactions.sourceId, bankTransactionMatches.bankTransactionSourceId),
    )
    .where(
      or(
        eq(bankTransactionMatches.matchType, "owner_equity"),
        eq(bankTransactionMatches.matchType, "loan"),
        eq(bankTransactionMatches.matchType, "expense_refund"),
      ),
    )
    .orderBy(sql`${bankTransactionMatches}.rowid`)
    .all()) {
    if (!tx.date) continue;
    const amountMinor = mills(num(tx.amount));
    if (amountMinor === 0) continue;
    const amount = fromMills(Math.abs(amountMinor));
    const moneyIn = amountMinor < 0;
    if (m.matchType === "expense_refund") {
      // Money back from a vendor: Dr Cash / Cr the expense category picked in Reconcile (stored
      // as the match's record id), or the uncategorized expense account when none was picked.
      const date = tx.date.slice(0, 10);
      const cat = accounts.category(m.matchSourceId, date);
      const isCogs = Boolean(cat?.isCogs);
      const common = {
        entryId: `bank-${tx.sourceId}`,
        date,
        currencyCode: cur(tx.currencyCode),
        description: `Expense refund${tx.merchant ? ` — ${tx.merchant}` : ""}`,
        detailType: "bank-transaction",
      };
      post({ ...common, role: "cash", ...(moneyIn ? { debit: amount } : { credit: amount }) });
      post({
        ...common,
        role: isCogs ? "cogs" : "expense",
        account: accounts.expense(cat, isCogs, date),
        subAccountName: categoryLabel(cat?.category),
        categorySourceId: cat?.sourceId ?? null,
        ...(moneyIn ? { credit: amount } : { debit: amount }),
      });
      continue;
    }
    const role = m.matchType === "loan" ? "loan" : "equity";
    const label = `${role === "loan" ? "Loan" : "Owner's equity"}${tx.merchant ? ` — ${tx.merchant}` : ""}`;
    const common = {
      entryId: `bank-${tx.sourceId}`,
      date: tx.date.slice(0, 10),
      currencyCode: cur(tx.currencyCode),
      description: label,
      detailType: "bank-transaction",
    };
    post({ ...common, role: "cash", ...(moneyIn ? { debit: amount } : { credit: amount }) });
    post({ ...common, role, ...(moneyIn ? { credit: amount } : { debit: amount }) });
  }

  // ---- Bank accounts and credit cards with a ledger account of their own ----
  // Every record above posts to Cash, on its own date. Once the bank line is matched, the money moves
  // from Cash to the bank account's (or card's) account, on the bank line's date, as FreshBooks moves
  // a matched entry out of Petty Cash:
  //   money out of the account, or a card charge: Dr Cash / Cr the account
  //   money into the account, or a card payment:  Dr the account / Cr Cash
  // So the account follows the bank, whatever date the record has, and Cash is left with what hasn't
  // reached a bank account (a cheque not deposited yet). Both sides of a transfer post this way, so
  // it nets to zero in Cash and lands in the two accounts, even when they are days apart. A record
  // dated before its bank line (a card receipt of February 27 the card has on March 2) is in Cash
  // until then, like any record not matched yet.
  if (accounts.bankConnections.size > 0) {
    const bankLines = db
      .select({
        sourceId: bankTransactions.sourceId,
        connectionSourceId: bankTransactions.bankConnectionSourceId,
        date: bankTransactions.date,
        amount: bankTransactions.amount,
        currencyCode: bankTransactions.currencyCode,
        merchant: bankTransactions.merchant,
        expenseSourceId: bankTransactions.matchedExpenseSourceId,
        matchType: bankTransactionMatches.matchType,
        matchSourceId: bankTransactionMatches.matchSourceId,
      })
      .from(bankTransactions)
      .leftJoin(
        bankTransactionMatches,
        eq(bankTransactions.sourceId, bankTransactionMatches.bankTransactionSourceId),
      )
      .where(
        and(
          inJsonArray(bankTransactions.bankConnectionSourceId, [...accounts.bankConnections]),
          or(
            isNotNull(bankTransactions.matchedExpenseSourceId),
            isNotNull(bankTransactionMatches.matchType),
          ),
        ),
      )
      .orderBy(bankTransactions.id)
      .all();
    // The other side of a transfer is in the list too when its account has one of its own.
    const transfers = new Map(
      bankLines.filter((tx) => tx.matchType === "transfer").map((tx) => [tx.sourceId, tx]),
    );
    // The part of a match to several records that is imported ones (positive = money out).
    const importedMinor = new Map<string, number>();
    const severalIds =
      postedPayments.size > 0 || postedExpenses.size > 0
        ? bankLines.filter((tx) => tx.matchType === MULTIPLE_MATCH).map((tx) => tx.sourceId)
        : [];
    if (severalIds.length > 0)
      for (const r of db
        .select({
          tx: bankTransactionMatchRecords.bankTransactionSourceId,
          type: bankTransactionMatchRecords.matchType,
          sourceId: bankTransactionMatchRecords.matchSourceId,
          paid: payments.amount,
          spent: expenses.amount,
        })
        .from(bankTransactionMatchRecords)
        .leftJoin(payments, eq(payments.sourceId, bankTransactionMatchRecords.matchSourceId))
        .leftJoin(expenses, eq(expenses.sourceId, bankTransactionMatchRecords.matchSourceId))
        .where(
          and(
            inJsonArray(bankTransactionMatchRecords.bankTransactionSourceId, severalIds),
            inArray(bankTransactionMatchRecords.matchType, ["payment", "expense"]),
          ),
        )
        .all()) {
        const minor =
          r.type === "payment"
            ? postedPayments.has(r.sourceId) && -mills(num(r.paid))
            : postedExpenses.has(r.sourceId) && mills(num(r.spent));
        if (minor) importedMinor.set(r.tx, (importedMinor.get(r.tx) ?? 0) + minor);
      }
    for (const tx of bankLines) {
      if (!tx.date) continue;
      // An imported record keeps the bank account its own journal lines name.
      if (tx.expenseSourceId && postedExpenses.has(tx.expenseSourceId)) continue;
      if (tx.matchType === "payment" && postedPayments.has(tx.matchSourceId ?? "")) continue;
      const date = tx.date.slice(0, 10);
      const account = accounts.bank(tx.connectionSourceId, date);
      const amountMinor = mills(num(tx.amount)) - (importedMinor.get(tx.sourceId) ?? 0);
      if (!account || amountMinor === 0) continue;
      const amount = fromMills(Math.abs(amountMinor));
      const moneyOut = amountMinor > 0;
      const card = account.accountType === "liability";
      // A balance moved from one card to another on the same day: no cash is paid. On different days
      // the money is in Cash in between, and the Cash Flow report shows it there too.
      const other = card && transfers.get(tx.matchSourceId ?? "");
      const cardToCard =
        other &&
        other.matchSourceId === tx.sourceId &&
        other.date?.slice(0, 10) === date &&
        accounts.bank(other.connectionSourceId, other.date?.slice(0, 10))?.accountType ===
          "liability";
      const common = {
        entryId: `bankacct-${tx.sourceId}`,
        date,
        currencyCode: cur(tx.currencyCode),
        description: `${account.subAccountName || account.accountName}${tx.merchant ? ` — ${tx.merchant}` : ""}`,
        detailType: card && !cardToCard ? "card-transaction" : CASH_MOVE,
      };
      // A card purchase spends no cash until the card is paid, so it takes back the cash its record
      // spent (a negative credit, shown as a debit: shownSides) instead of counting as money in. Only
      // a transfer is cash paid to the card, or drawn from it.
      const undoesRecord = card && tx.matchType !== "transfer";
      post({
        ...common,
        role: "cash",
        ...(undoesRecord
          ? moneyOut
            ? { credit: -amount }
            : { debit: -amount }
          : moneyOut
            ? { debit: amount }
            : { credit: amount }),
      });
      post({
        ...common,
        role: card ? "ap" : "cash",
        account,
        ...(moneyOut ? { credit: amount } : { debit: amount }),
      });
    }
  }

  // ---- Bank account opening balances (Accounting → Your Bank Accounts, #757) ----
  // Money in the account: Dr Cash / Cr Opening Balance Equity on the opening date. A card or
  // loan's balance owed is the reverse (its transactions post through Cash too).
  for (const conn of db.select().from(bankConnections).all()) {
    const opening = openingBalanceOf(conn.rawJson);
    if (!opening) continue;
    const currencyCode = cur(conn.currencyCode);
    const minor = openingBalanceMinor(opening, currencyCode);
    if (minor === 0) continue;
    const owed = isCreditAccount(conn.accountType, conn.rawJson);
    const amount = major(Math.abs(minor), currencyCode);
    const moneyIn = owed ? minor < 0 : minor > 0;
    const name = [conn.institutionName, conn.accountName].filter(Boolean).join(" — ");
    const common = {
      entryId: `opening-${conn.sourceId}`,
      date: opening.date,
      currencyCode,
      description: `Opening balance${name ? ` — ${name}` : ""}`,
      detailType: "opening-balance",
    };
    // In a bank account or card with a ledger account of its own, the balance opens there.
    const account = accounts.bank(conn.sourceId, opening.date);
    const where = account
      ? { role: account.accountType === "liability" ? ("ap" as const) : ("cash" as const), account }
      : { role: "cash" as const };
    post({ ...common, ...where, ...(moneyIn ? { debit: amount } : { credit: amount }) });
    post({
      ...common,
      role: "openingBalance",
      ...(moneyIn ? { credit: amount } : { debit: amount }),
    });
  }

  return result.result();
}

/**
 * Money moved between the business's cash accounts (a matched bank line, Cash to Checking). It is
 * in the books of both, and left out of the Cash Flow report, because no cash came in or went out.
 */
export const CASH_MOVE = "cash-move";

/** True when a ledger line is on a cash or bank account (an asset named like one). */
export function isCashLine(line: Pick<LedgerLine, "accountType" | "accountName">): boolean {
  return line.accountType === "asset" && isCashAccountName(line.accountName);
}

/** True when an expense ledger line is on a cost-of-goods-sold account. */
export function isCogsLine(line: Pick<LedgerLine, "accountType" | "accountName">): boolean {
  return line.accountType === "expense" && ROLE_MATCHERS.cogs.name.test(line.accountName);
}

/** True when the account type is a balance-sheet (permanent) account. */
export function isBalanceSheetType(type: string): boolean {
  return type === "asset" || type === "liability" || type === "equity";
}
