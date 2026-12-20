/**
 * Tax on vendor bills (#160). A bill keeps its subtotal and tax separately, the way FreshBooks
 * does: each line has up to two taxes (`tax_name1`, `tax_percent1`, `tax_amount1`, ...) and the
 * bill has `tax_amount` and `total_amount`. Bills entered in Freshbos store the same shape in
 * their raw JSON, so bills imported from FreshBooks and bills made here are read the same way.
 *
 * The bill posts like a paid expense: the cost to the expense account, the recoverable tax to
 * Sales Taxes, and the total to Accounts Payable. Which taxes are recoverable, and the tax lines
 * the ledger and the Sales Tax Summary share, come from src/server/repositories/tax-lines.ts.
 */
import { billLineCategory } from "../../shared/bill-category";
import type { BillLineCategory } from "../../shared/bill-category";
import type { DatabaseClient } from "../../db/client";
import { billPayments, bills } from "../../db/schema";
import { moneyScale, parseMinor, percentOfMinor } from "../../shared/money";
import type { TaxRules } from "./account-mapping";
import { allocateCash } from "./cash-allocation";
import type { CashDocument, CashEntry, CashStep } from "./cash-allocation";

export type { BillLineCategory };
export type BillTax = { name: string; percent: string | null; amountMinor: number };

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A FreshBooks money value (`{ amount, code }`), a decimal string or a number, in minor units of
 * its currency (moneyScale: cents, or fils for KWD and the other three-decimal currencies, #481).
 */
function moneyMinor(value: unknown, currency?: string | null): number {
  const v = isRecord(value) ? value.amount : value;
  if (v === undefined || v === null || v === "") return 0;
  const minor = parseMinor(typeof v === "number" ? String(v) : (v as string), moneyScale(currency));
  return Number.isFinite(minor) ? minor : 0;
}

/** A bill's currency from its stored raw JSON (`currency_code`, else its amount's `code`). */
function rawCurrency(raw: JsonRecord): string | null {
  const code =
    raw.currency_code ??
    raw.currencyCode ??
    (isRecord(raw.amount) ? raw.amount.code : null) ??
    (isRecord(raw.total_amount) ? raw.total_amount.code : null);
  return typeof code === "string" && code ? code : null;
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function asRecord(raw: unknown): JsonRecord {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * The taxes on a bill, by tax name, from its lines (FreshBooks' shape). A bill with a tax total
 * but no named line taxes keeps that total as one unnamed "Tax".
 */
export function billTaxes(rawJson: unknown, currency?: string | null): BillTax[] {
  const raw = asRecord(rawJson);
  const cur = currency ?? rawCurrency(raw);
  const byName = new Map<string, BillTax>();
  const add = (name: unknown, percent: unknown, amount: unknown) => {
    const minor = moneyMinor(amount, cur);
    if (minor === 0) return;
    const key = text(name) ?? "Tax";
    const prev = byName.get(key);
    if (prev) prev.amountMinor += minor;
    else byName.set(key, { name: key, percent: text(percent), amountMinor: minor });
  };
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  for (const l of lines) {
    for (const i of [1, 2]) {
      add(
        l[`tax_name${i}`] ?? l[`taxName${i}`],
        l[`tax_percent${i}`] ?? l[`taxPercent${i}`],
        l[`tax_amount${i}`] ?? l[`taxAmount${i}`],
      );
    }
  }
  if (byName.size === 0) add(null, null, raw.tax_amount ?? raw.taxAmount);
  return [...byName.values()];
}

/**
 * Per-tax bases from the same slots as billTaxes. Keep ambiguous or incomplete splits unknown.
 * A compound second tax (`compounded_tax`, lineCompounding in src/shared/document-math.ts) is
 * charged on the line plus the first tax, so that is its base.
 */
export function billTaxBases(
  rawJson: unknown,
  currency?: string | null,
): Map<string, number | null> {
  const bases = new Map<string, number | null>();
  const raw = asRecord(rawJson);
  const { lines } = raw;
  if (!Array.isArray(lines)) return bases;
  const cur = currency ?? rawCurrency(raw);
  const moneyMinorIn = (v: unknown) => moneyMinor(v, cur);
  for (const l of lines.filter(isRecord)) {
    const net = moneyMinorIn(l.amount ?? l.subtotal);
    const seen = new Set<string>();
    const compounded = Boolean(l.compounded_tax ?? l.compoundedTax);
    for (const i of [1, 2]) {
      const name = text(l[`tax_name${i}`] ?? l[`taxName${i}`]);
      if (!name) continue;
      const rate = text(l[`tax_percent${i}`] ?? l[`taxPercent${i}`]);
      const amount = l[`tax_amount${i}`] ?? l[`taxAmount${i}`];
      const base = i === 2 && compounded ? net + moneyMinorIn(l.tax_amount1 ?? l.taxAmount1) : net;
      const prior = bases.get(name);
      if (
        prior === null ||
        seen.has(name) ||
        !net ||
        !rate ||
        !(Number(rate) > 0) ||
        amount == null ||
        percentOfMinor(base, rate) !== moneyMinorIn(amount)
      ) {
        bases.set(name, null);
      } else {
        bases.set(name, (prior ?? 0) + base);
      }
      seen.add(name);
    }
  }
  return bases;
}

export type BillCostLine = {
  category: BillLineCategory;
  description: string | null;
  /** The line's share of the bill's cost (its amount plus the tax that isn't recoverable). */
  costMinor: number;
};

/**
 * A bill's cost split over its lines (#204): each line's amount plus its taxes that aren't
 * recoverable, so each line can post to its own expense category, the way FreshBooks posts a bill.
 * The lines always add up to `costMinor` (the bill's total less its recoverable tax): any cent
 * the lines don't explain (a bill stored without lines, or rounding) goes to the last line.
 */
export function billCostLines(
  rawJson: unknown,
  costMinor: number,
  recoverable: (taxName: string) => boolean,
  currency?: string | null,
): BillCostLine[] {
  const raw = asRecord(rawJson);
  const cur = currency ?? rawCurrency(raw);
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  const out: BillCostLine[] = lines.map((l) => {
    let minor = moneyMinor(l.amount ?? l.subtotal, cur);
    for (const i of [1, 2]) {
      const tax = moneyMinor(l[`tax_amount${i}`] ?? l[`taxAmount${i}`], cur);
      if (tax !== 0 && !recoverable(text(l[`tax_name${i}`] ?? l[`taxName${i}`]) ?? "Tax"))
        minor += tax;
    }
    return { category: billLineCategory(l), description: text(l.description), costMinor: minor };
  });
  if (out.length === 0)
    out.push({
      category: billLineCategory(raw),
      description: text(raw.notes),
      costMinor: 0,
    });
  const explained = out.reduce((s, l) => s + l.costMinor, 0);
  out[out.length - 1].costMinor += costMinor - explained;
  return out;
}

/**
 * A bill's lines as the audit trail keeps them (#278): the same stored lines the ledger posts
 * (`billCostLines`), each with its category (by name, else its ID, for imported category objects),
 * description, quantity, rate, amount and taxes, so a change on any line has a before and after.
 */
export function billAuditLines(rawJson: unknown): JsonRecord[] {
  const raw = asRecord(rawJson);
  const lines = Array.isArray(raw.lines) ? raw.lines.filter(isRecord) : [];
  const money = (v: unknown) => (isRecord(v) ? text(v.amount) : text(v));
  return lines.map((l) => {
    const category = billLineCategory(l);
    return {
      category: category.name ?? category.sourceId,
      // The ledger resolves the ID first. A name can stay the same when the ID changes.
      categorySourceId: category.sourceId,
      description: text(l.description),
      quantity: text(l.quantity ?? l.qty),
      unitCostAmount: money(l.unit_cost ?? l.unitCost),
      amount: money(l.amount ?? l.subtotal),
      taxName1: text(l.tax_name1 ?? l.taxName1),
      taxRate1: text(l.tax_percent1 ?? l.taxPercent1),
      taxAmount1: money(l.tax_amount1 ?? l.taxAmount1),
      taxName2: text(l.tax_name2 ?? l.taxName2),
      taxRate2: text(l.tax_percent2 ?? l.taxPercent2),
      taxAmount2: money(l.tax_amount2 ?? l.taxAmount2),
    };
  });
}

/** The bill's total tax, in minor units of its currency. */
export function billTaxMinor(rawJson: unknown, currency?: string | null): number {
  return billTaxes(rawJson, currency).reduce((s, t) => s + t.amountMinor, 0);
}

export type ConfiguredTax = { name: string | null; amount: string | null };

/**
 * Which tax a new bill's tax amount is (#160). The tax named in the request wins (its rate comes
 * from Settings → Taxes when not sent). Without a name, the configured tax whose rate on the
 * subtotal gives exactly this amount is used, or the only tax there is. With no taxes set up the
 * amount is kept as an unnamed "Tax". Otherwise the request must say which tax: `choices` lists them.
 */
export function pickBillTax(
  configured: ConfiguredTax[],
  subtotalMinor: number,
  taxMinor: number,
  requested: { name: string | null; percent: string | null },
): { name: string; percent: string | null } | { choices: string[] } {
  const named = configured.filter((t): t is { name: string; amount: string | null } =>
    Boolean(t.name?.trim()),
  );
  if (requested.name) {
    const def = named.find((t) => t.name.trim().toLowerCase() === requested.name!.toLowerCase());
    return {
      name: def?.name.trim() ?? requested.name,
      percent: requested.percent ?? def?.amount ?? null,
    };
  }
  if (named.length === 0) return { name: "Tax", percent: requested.percent };
  const matches = named.filter((t) => percentOfMinor(subtotalMinor, t.amount) === taxMinor);
  const pick = matches.length === 1 ? matches[0] : named.length === 1 ? named[0] : undefined;
  if (pick) return { name: pick.name.trim(), percent: requested.percent ?? pick.amount };
  return { choices: (matches.length > 1 ? matches : named).map((t) => t.name.trim()) };
}

type BillRow = typeof bills.$inferSelect;
type BillPaymentRow = typeof billPayments.$inferSelect;

/** A bill that is in the books: not deleted, not a draft, with an issue date (as the ledger posts it). */
export function isPostedBill(
  b: Pick<BillRow, "visibilityState" | "issueDate" | "status">,
): boolean {
  return (
    b.visibilityState !== 1 && Boolean(b.issueDate) && (b.status ?? "").toLowerCase() !== "draft"
  );
}

const sameCurrency = (a: string | null | undefined, b: string | null | undefined, base: string) =>
  (a || base).toUpperCase() === (b || base).toUpperCase();

/**
 * Why a stored bill payment doesn't pay its bill, or null when it does (#233, #257). This is the one
 * settlement decision every report reads: the ledger, Accounts Payable Aging, a bill's paid and
 * outstanding amounts and status, vendor balances and the cash basis.
 *
 * - `no-bill`: the payment names no bill.
 * - `unknown-bill`: the bill it names doesn't exist.
 * - `bill-not-posted`: the bill is deleted or a draft.
 * - `other-currency`: the payment is in another currency than the bill.
 * - `other-vendor`: the payment is to another vendor than the bill's.
 *
 * New payments are checked when they are recorded, so only payments stored by older versions (or
 * imported) can have a problem. Such a payment pays no bill and Freshbos doesn't guess which bill
 * it was for: the cash that left is a Supplier Credit (money the supplier owes back, or an advance)
 * until it is linked to the right bill, and it is listed under Bills → Payments to review.
 */
export type BillPaymentProblem =
  | "no-bill"
  | "unknown-bill"
  | "bill-not-posted"
  | "other-currency"
  | "other-vendor";

export function billPaymentProblem(
  p: Pick<BillPaymentRow, "billSourceId" | "vendorSourceId" | "currencyCode">,
  bill:
    | Pick<BillRow, "visibilityState" | "issueDate" | "status" | "currencyCode" | "vendorSourceId">
    | undefined,
  baseCurrency: string,
): BillPaymentProblem | null {
  if (!p.billSourceId) return "no-bill";
  if (!bill) return "unknown-bill";
  if (!isPostedBill(bill)) return "bill-not-posted";
  return billPaymentMismatch(p, bill, baseCurrency);
}

/**
 * The part of billPaymentProblem that compares a payment with the bill it names: its currency and
 * its vendor. A bill's own paid amount and status use this, whether or not the bill is posted.
 */
export function billPaymentMismatch(
  p: Pick<BillPaymentRow, "vendorSourceId" | "currencyCode">,
  bill: Pick<BillRow, "currencyCode" | "vendorSourceId">,
  baseCurrency: string,
): "other-currency" | "other-vendor" | null {
  if (!sameCurrency(p.currencyCode, bill.currencyCode, baseCurrency)) return "other-currency";
  // A payment stored without a vendor is the bill's: only two different vendors conflict.
  if (p.vendorSourceId && bill.vendorSourceId && p.vendorSourceId !== bill.vendorSourceId)
    return "other-vendor";
  return null;
}

/** Why a payment doesn't pay its bill, in words, for the review list and the ledger. */
export function billPaymentProblemText(problem: BillPaymentProblem): string {
  switch (problem) {
    case "no-bill":
      return "It isn't linked to a bill.";
    case "unknown-bill":
      return "The bill it names doesn't exist.";
    case "bill-not-posted":
      return "Its bill is deleted or a draft.";
    case "other-currency":
      return "It is in another currency than its bill.";
    case "other-vendor":
      return "It is to another vendor than its bill's.";
  }
}

/** Whether a payment pays its bill: billPaymentProblem finds nothing wrong. */
export function paymentSettlesBill(
  p: Pick<BillPaymentRow, "billSourceId" | "vendorSourceId" | "currencyCode">,
  b: Pick<BillRow, "visibilityState" | "issueDate" | "status" | "currencyCode" | "vendorSourceId">,
  baseCurrency: string,
): boolean {
  return billPaymentProblem(p, b, baseCurrency) === null;
}

/** Bills by id, for billPaymentProblem. */
function billsById(db: DatabaseClient): Map<string, BillRow> {
  const out = new Map<string, BillRow>();
  for (const b of db.select().from(bills).all()) out.set(b.sourceId, b);
  return out;
}

/**
 * Cash-basis allocation of bill payments (#160, #172, #233). Each bill's payments, in date order,
 * share out its cost (total less recoverable tax) and its recoverable tax in whole minor units of
 * the bill's currency (cents, or fils for KWD, #481)
 * (src/server/repositories/cash-allocation.ts), so a payment counts only its cost as an expense
 * and a fully paid bill carries exactly its cost and tax. Tax that isn't recoverable (the tax's
 * own Recoverable setting, else the business-wide one) is part of the cost.
 *
 * What is paid beyond the bill's total, over all its payments and whatever the dates, is the
 * step's `excessMinor`: money the supplier owes back, so it is neither cost nor tax (#233). A
 * payment that doesn't pay its bill (billPaymentProblem: no bill, an unknown, deleted or draft
 * bill, another currency or another vendor) is all excess (#257): a Supplier Credit, not a cost.
 * Freshbos refuses such payments now; this keeps reports right for ones stored earlier. Deleted
 * payments are left out.
 */
export function allocateBillCash(
  db: DatabaseClient,
  rules: Pick<TaxRules, "recoverable">,
  baseCurrency: string,
): { byBill: Map<string, CashDocument>; byPayment: Map<string, CashStep> } {
  const billRows = new Map<string, BillRow>();
  const totals = new Map<string, { grossMinor: number; netMinor: number }>();
  for (const b of db.select().from(bills).all()) {
    billRows.set(b.sourceId, b);
    // In the bill's currency's minor units (#481); its payments are in the same currency.
    const currency = b.currencyCode || baseCurrency;
    const grossMinor = parseMinor(b.amount, moneyScale(currency));
    const recoverableMinor = billTaxes(b.rawJson, currency)
      .filter((t) => rules.recoverable(t.name, b.issueDate))
      .reduce((s, t) => s + t.amountMinor, 0);
    totals.set(b.sourceId, { grossMinor, netMinor: grossMinor - recoverableMinor });
  }
  const grouped = new Map<string, CashEntry[]>();
  const byPayment = new Map<string, CashStep>();
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1) continue;
    const entry = {
      id: p.sourceId,
      date: day(p.date),
      amountMinor: parseMinor(p.amount, moneyScale(p.currencyCode || baseCurrency)),
    };
    if (!Number.isFinite(entry.amountMinor)) entry.amountMinor = 0;
    const bill = p.billSourceId ? billRows.get(p.billSourceId) : undefined;
    if (!bill || billPaymentProblem(p, bill, baseCurrency) !== null) {
      // Nothing of it pays the bill: a cap of 0 makes all of it excess.
      byPayment.set(p.sourceId, allocateCash(0, 0, [entry], { capAtTotal: true }).steps[0]);
      continue;
    }
    const list = grouped.get(bill.sourceId) ?? [];
    list.push(entry);
    grouped.set(bill.sourceId, list);
  }
  const byBill = new Map<string, CashDocument>();
  for (const [billId, list] of grouped) {
    const t = totals.get(billId)!;
    const doc = allocateCash(t.grossMinor, t.netMinor, list, { capAtTotal: true });
    byBill.set(billId, doc);
    for (const step of doc.steps) byPayment.set(step.id, step);
  }
  return { byBill, byPayment };
}

/**
 * The part of each bill payment that settles its bill and the part paid beyond it (#233), in minor
 * units, by payment id: what the ledger posts to Accounts Payable and to Supplier Credits. The same
 * cumulative split as the cash basis above, so the reports agree. Deleted payments are left out.
 */
export function billPaymentSettlement(
  db: DatabaseClient,
  baseCurrency: string,
): Map<string, { settledMinor: number; excessMinor: number; problem: BillPaymentProblem | null }> {
  const noTax = { recoverable: () => false };
  const rows = billsById(db);
  const problems = new Map<string, BillPaymentProblem | null>();
  for (const p of db.select().from(billPayments).all())
    problems.set(
      p.sourceId,
      billPaymentProblem(p, p.billSourceId ? rows.get(p.billSourceId) : undefined, baseCurrency),
    );
  const out = new Map<
    string,
    { settledMinor: number; excessMinor: number; problem: BillPaymentProblem | null }
  >();
  for (const [id, step] of allocateBillCash(db, noTax, baseCurrency).byPayment)
    out.set(id, {
      settledMinor: step.allocatedMinor,
      excessMinor: step.excessMinor,
      problem: problems.get(id) ?? null,
    });
  return out;
}

/** A stored bill payment that pays no bill (#257), for Bills → Payments to review. */
export type BillPaymentToReview = {
  sourceId: string;
  date: string | null;
  amount: string | null;
  currencyCode: string | null;
  vendorSourceId: string | null;
  billSourceId: string | null;
  /** The bill's number when the bill it names exists. */
  billNumber: string | null;
  /** The vendor of the bill it names, when that bill exists. */
  billVendorSourceId: string | null;
  problem: BillPaymentProblem;
  reason: string;
};

/**
 * Stored bill payments that pay no bill and haven't been reviewed yet (#257): each one is held as
 * a Supplier Credit until it is linked to the right bill, or kept as a Supplier Credit. Newest first.
 */
export function billPaymentsToReview(
  db: DatabaseClient,
  baseCurrency: string,
): BillPaymentToReview[] {
  const rows = billsById(db);
  const out: BillPaymentToReview[] = [];
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1 || billPaymentReviewed(p.rawJson)) continue;
    const bill = p.billSourceId ? rows.get(p.billSourceId) : undefined;
    const problem = billPaymentProblem(p, bill, baseCurrency);
    if (!problem) continue;
    out.push({
      sourceId: p.sourceId,
      date: p.date,
      amount: p.amount,
      currencyCode: p.currencyCode,
      vendorSourceId: p.vendorSourceId,
      billSourceId: p.billSourceId,
      billNumber: bill?.billNumber ?? null,
      billVendorSourceId: bill?.vendorSourceId ?? null,
      problem,
      reason: billPaymentProblemText(problem),
    });
  }
  return out.sort((a, b) =>
    (b.date ?? "") !== (a.date ?? "")
      ? (b.date ?? "") < (a.date ?? "")
        ? -1
        : 1
      : Number(b.sourceId) - Number(a.sourceId),
  );
}

/** Whether a payment that pays no bill was reviewed and kept as a Supplier Credit (#257). */
export function billPaymentReviewed(rawJson: unknown): boolean {
  return asRecord(rawJson).review === "supplier_credit";
}

const day = (d: string | null | undefined) => (d ?? "").slice(0, 10);

/** Bills that are in the books: not deleted, not drafts, with an issue date (as the ledger posts them). */
function postedBills(db: DatabaseClient, currency: string, baseCurrency: string) {
  return db
    .select()
    .from(bills)
    .all()
    .filter((b) => isPostedBill(b) && (b.currencyCode || baseCurrency).toUpperCase() === currency);
}

/**
 * Bill payments (not deleted) in `currency` by bill, dated on or before `end`. Only a payment that
 * pays its bill counts (billPaymentProblem, #233, #257): one to another vendor, or in another
 * currency, doesn't lower the bill it names.
 */
function paidMinorByBill(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  end: string,
): Map<string, number> {
  const paid = new Map<string, number>();
  const rows = billsById(db);
  for (const p of db.select().from(billPayments).all()) {
    if (p.visibilityState === 1 || !p.billSourceId || !p.date) continue;
    if ((p.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
    if (billPaymentProblem(p, rows.get(p.billSourceId), baseCurrency) !== null) continue;
    const d = day(p.date);
    if (d > end) continue;
    paid.set(
      p.billSourceId,
      (paid.get(p.billSourceId) ?? 0) + parseMinor(p.amount, moneyScale(currency)),
    );
  }
  return paid;
}

/**
 * What each bill still owed at the end of `asOf` (#158): bills issued on or before that day, less
 * the payments dated on or before it. Payments or bills dated later don't change an earlier report,
 * so Accounts Payable Aging agrees with Accounts Payable on the trial balance at any date.
 */
export function billsOutstandingAsOf(
  db: DatabaseClient,
  currency: string,
  baseCurrency: string,
  asOf: string,
): Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> {
  const paid = paidMinorByBill(db, currency, baseCurrency, asOf);
  const out: Array<{ bill: typeof bills.$inferSelect; outstandingMinor: number }> = [];
  for (const b of postedBills(db, currency, baseCurrency)) {
    if (day(b.issueDate) > asOf) continue;
    const outstandingMinor =
      parseMinor(b.amount, moneyScale(currency)) - (paid.get(b.sourceId) ?? 0);
    if (outstandingMinor > 0) out.push({ bill: b, outstandingMinor });
  }
  return out;
}
