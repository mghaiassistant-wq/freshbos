import { and, desc, eq, sql } from "drizzle-orm";
import { formatBusinessDate } from "../../shared/field-date-format";
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import type { DatabaseClient } from "../../db/client";
import { allocateBillCash, billsOutstandingAsOf } from "./bill-tax";
import { transactionMatch } from "../services/reconciliation-service";
import { MULTIPLE_MATCH } from "./bank-match-records";
import { isUncategorizedName, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import {
  appEvents,
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  bills,
  billVendors,
  clients,
  creditNotes,
  estimates,
  expenses,
  expenseTaxes,
  invoiceLines,
  invoices,
  journalEntryAccounts,
  journalEntryDetails,
  journalEntrySubAccounts,
  manualJournalEntries,
  mileageTrips,
  onlinePaymentOrders,
  otherIncomes,
  payments,
  projects,
  recurringProfiles,
  retainers,
  serviceRates,
  services,
  tasks,
  taxes,
  taxPayments,
  timeEntries,
  users,
} from "../../db/schema";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import {
  fromMinor as minorToAmount,
  localDateTimeISO,
  toMinor as amountToMinor,
} from "../../shared/business";
import {
  CASH_MOVE,
  isBalanceSheetType,
  isCashLine,
  isCogsLine,
  loadLedgerLines,
  shownSides,
} from "./ledger";
import {
  createAccountMapper,
  loadCategoriesAt,
  loadPrepaymentRule,
  loadTaxRules,
} from "./account-mapping";
import type { CategorySetting } from "./account-mapping";
import { invoiceLineBasesMinor, isSalesCreditNote, loadTaxLines } from "./tax-lines";
import type { TaxLine } from "./tax-lines";
import type { LedgerLine, LedgerScope, ScopedLedgerLines } from "./ledger";
import {
  allocateInvoiceCash,
  loadSalesCreditCash,
  expenseCost,
  invoiceIncome,
  loadRecoverableExpenseTaxMinor,
  receiptIncome,
} from "./income";
import { cumulativeShareMinor, stepShareMinor, stepTaxPartsMinor } from "./cash-allocation";
import { getBusinessProfile } from "../settings-store";
import {
  AUDIT_RESOURCE_LABELS,
  AUDIT_ACTION_LABELS,
  describeAudit,
  describeEventPayload,
  readAudit,
} from "../../shared/audit-changes";
import { isRecord } from "../app-helpers";
import { loadReportRefunds } from "./report-refunds";
import {
  creditRefunds,
  isOverpaymentCreditType,
  isPrepaymentCreditType,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import {
  flatProjectBalance,
  flatProjectsWithoutTime,
  invoicedValueByEntry,
  noRateAdvice,
  timeRateResolver,
  timeEntryValue,
  valueUnbilledTime,
} from "./time-rates";
import { memberRateBook } from "./project-member-rates";
import { listTeamMembers } from "../services/auth-service";
import type { UnbilledValue } from "./time-rates";
import {
  fiscalStartOf,
  fiscalYearDates,
  fiscalPeriod,
  fiscalYearRange,
  fiscalYearStartOf,
  periodMonths,
} from "../../shared/fiscal-year";
import type { FiscalStart, MonthBucket as SharedMonthBucket } from "../../shared/fiscal-year";
import {
  currencyDecimals,
  formatMinor,
  lineAmountIn,
  moneyScale,
  storedMoney,
  toThousandths,
} from "../../shared/money";
import { stripeConvertedFeeNote } from "../../shared/gateway-amounts";
import { spreadDiscountMinor } from "../../shared/document-math";
import { comparisonPeriod, mergeComparisonRows, parseCompareMode } from "./report-compare";
import { taxPaymentReportDate } from "./tax-payments";
import { daysOverdue, isReceivableInvoice } from "../../shared/receivables";
import { booksCached, memoOn, requestCached } from "./request-cache";
import { IMPORT_ADJUSTMENT_KEY } from "../../shared/late-payments";
import {
  isRecurringActive,
  loadRecurringEvents,
  minDay,
  monthEnds,
  monthLabel,
  recurringTimeline,
  statesAt,
} from "../recurring/mrr-history";

export type ReportColumn = {
  key: string;
  label: string;
  num?: boolean;
  align?: "left" | "right" | "center";
};

export type ReportRow = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indent?: boolean;
  indentLevel?: 0 | 1 | 2;
  clickable?: boolean;
  badgeCells?: boolean;
  icon?: "cogs" | "none";
  currencySuffix?: boolean;
  href?: string;
};

export type Report = {
  type: string;
  title: string;
  companyName?: string;
  subtitle?: string;
  dateRangeLabel?: string;
  accountingMethod?: "accrual" | "cash";
  currency: string;
  availableCurrencies?: string[];
  period: { start: string; end: string };
  /** Profit and Loss compared with an earlier period: that period. */
  comparePeriod?: { start: string; end: string; mode: string };
  columns: ReportColumn[];
  rows: ReportRow[];
  footnotes?: string[];
  summaryCards?: Array<{ label: string; value: string | number; isMoney?: boolean }>;
  /** Audit Log: the next (older) page's cursor, when the period has more events than shown. */
  nextCursor?: string;
  /** Time Entry Details: the team members it can be filtered to, and the one applied (#588). */
  teamMembers?: Array<{ value: string; label: string; status: string }>;
  teamMember?: string;
  generatedAt: string;
  /** Recurring Revenue: MRR at each month end of the period (#635). */
  mrrByMonth?: Array<{ month: string; end: string; label: string; mrr: number }>;
};

export type Params = {
  start?: string;
  end?: string;
  currency?: string;
  method?: string;
  /** Point-in-time reports: balances as of this date (same as `end`). */
  asOf?: string;
  /** Profit and Loss: compare with "previous-period" or "previous-year", side by side. */
  compare?: string;
  /** General Ledger: only this account (its source id), or a sub-account as "sub:<id>". */
  account?: string;
  /** Audit Log: only one record's changes, as "<resource>:<sourceId>" (an invoice's View Audit Log). */
  record?: string;
  /** Payments Collected: "invoice" or "other-income" only (FreshBooks' Payment For); both when unset. */
  paymentFor?: string;
  /** Audit Log: a page's `nextCursor`, for the events older than that page. */
  cursor?: string;
  /** Time Entry Details: one team member's time (their user id), deleted members included (#588). */
  teamMember?: string;
  /** Time Entry Details and Project Profitability: one project only (a project's Reports tab). */
  project?: string;
};

/**
 * An Audit Log page cursor: where the previous page ended (the last event's time and key, in the
 * log's newest-first order) and how many events came before it, so the next page carries on there
 * and can say "events 1,001–2,000 of 2,376".
 */
type AuditCursor = { n: number; at: number; key: string };

export function encodeAuditCursor(c: AuditCursor): string {
  return btoa(JSON.stringify([c.n, c.at, c.key]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function decodeAuditCursor(value: string | undefined): AuditCursor | null {
  if (!value) return null;
  try {
    const [n, at, key] = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isFinite(at) || typeof key !== "string")
      return null;
    return { n, at, key };
  } catch {
    return null;
  }
}

/** An Audit Log record filter ("invoices:12") split into its resource and id, or null. */
export function auditRecordFilter(
  record: string | undefined,
): { resource: string; sourceId: string } | null {
  const m = /^([A-Za-z]+):([\w.-]+)$/.exec(record?.trim() ?? "");
  return m ? { resource: m[1], sourceId: m[2] } : null;
}

/** Base currency plus every currency that appears in the business's own data. */
function listCurrenciesInUse(db: DatabaseClient, baseCurrency: string, selected: string): string[] {
  const set = new Set<string>([
    baseCurrency.toUpperCase(),
    selected.toUpperCase(),
    ...requestCached(db, "report-currencies", () => storedCurrencies(db)),
  ]);
  return Array.from(set).filter(Boolean).sort();
}

/** Every currency the books use (each read is a whole-table scan: once per request). */
function storedCurrencies(db: DatabaseClient): string[] {
  const set = new Set<string>();
  const add = (rows: Array<{ currencyCode: string | null }>) => {
    for (const r of rows) if (r.currencyCode) set.add(r.currencyCode.toUpperCase());
  };
  add(db.selectDistinct({ currencyCode: invoices.currencyCode }).from(invoices).all());
  add(db.selectDistinct({ currencyCode: expenses.currencyCode }).from(expenses).all());
  add(db.selectDistinct({ currencyCode: payments.currencyCode }).from(payments).all());
  add(db.selectDistinct({ currencyCode: bills.currencyCode }).from(bills).all());
  add(
    db
      .selectDistinct({ currencyCode: journalEntryDetails.currencyCode })
      .from(journalEntryDetails)
      .all(),
  );
  return Array.from(set).filter(Boolean).sort();
}

const n = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const cleaned = v.replaceAll(",", "").trim();
    const x = Number(cleaned);
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>)) {
    return n((v as Record<string, unknown>).amount);
  }
  return 0;
};

/** Memoize a loader so it runs at most once, and only if something asks for it. */
const lazy = <T>(load: () => T): (() => T) => {
  let loaded = false;
  let value: T;
  return () => {
    if (!loaded) {
      value = load();
      loaded = true;
    }
    return value;
  };
};

/** Hours and quantities to 2 decimals (not money: money is rounded with roundAmount). */
const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;

/**
 * Money in a report (#481). Every report is in one currency, and its "minor units" are that
 * currency's (moneyScale: cents, or fils for KWD and the other three-decimal currencies), so its
 * sums, splits and rounding keep what the documents keep. runReport sets the scale for the report
 * it builds (synchronously) and puts the previous one back. Values from the books' shared helpers
 * (tax lines, bill and invoice cash allocation) are in the same units for the report's currency.
 *
 * Adding amounts (addMoney, sumMoney) is done in thousandths instead, whatever the report: exact
 * for every stored amount, 2 or 3 decimals, so totals never drift by a cent or a fils, even for
 * data shared between reports of different currencies.
 */
let reportScale = 2;
const toMinor = (v: number | string | null | undefined): number => amountToMinor(v, reportScale);
const fromMinor = (minor: number): number => minorToAmount(minor, reportScale);
/** Money rounded, half away from zero, to the report currency's decimals. */
const roundAmount = (v: number): number => fromMinor(Math.round(v * 10 ** reportScale));
const mills = (v: number | string | null | undefined): number => amountToMinor(v, 3);
const addMoney = (...amounts: Array<number | string | null | undefined>): number =>
  minorToAmount(
    amounts.reduce<number>((sum, a) => sum + mills(a), 0),
    3,
  );

/** Sum money values in integer thousandths so totals never drift by a cent (or a fils). */
const sumMoney = (values: Iterable<number>): number => {
  let minor = 0;
  for (const v of values) minor += mills(v);
  return minorToAmount(minor, 3);
};

/**
 * Splits an amount (minor units) over weights in proportion, in whole units (largest remainder),
 * so the parts add up exactly. With no positive weight it all goes to the last part.
 */
function splitMinor(totalMinor: number, weights: number[]): number[] {
  const w = weights.map((x) => Math.max(0, x));
  const sum = w.reduce((a, b) => a + b, 0);
  const parts = weights.map(() => 0);
  if (parts.length === 0) return parts;
  if (sum <= 0) {
    parts[parts.length - 1] = totalMinor;
    return parts;
  }
  const sign = totalMinor < 0 ? -1 : 1;
  const abs = Math.abs(totalMinor);
  const shares = spreadDiscountMinor(w, abs);
  return shares.map((x) => x * sign);
}

/** Revenue by Client's row for income that isn't billed to a client (other income). */
const OTHER_INCOME_ROW = "Other Income (not billed to a client)";

/** Transactions listed per account on the Bank Reconciliation Summary. */
const BANK_REC_ROW_LIMIT = 100;
const txCount = (count: number): string =>
  `${count} ${count === 1 ? "transaction" : "transactions"}`;
const inRange = (date: string | null | undefined, start: string, end: string): boolean => {
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= start && d <= end;
};

/** Every report type runReport knows (a ":cash" / "--cash" suffix is also accepted). */
export const KNOWN_REPORT_TYPES: ReadonlySet<string> = new Set([
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "credit-balance",
  "expense-report",
  "general-ledger",
  "invoice-details",
  "item-sales",
  "journal-entry",
  "manual-journal-entry",
  "mileage",
  "online-payments",
  "payments-collected",
  "profit-loss",
  "profitability-details",
  "profitability-summary",
  "project-profitability",
  "recurring-revenue",
  "recurring-revenue-details",
  "retainer-summary",
  "revenue-by-client",
  "tax-payments",
  "tax-summary",
  "team-utilization",
  "time-entry",
  "time-entry-details",
  "trial-balance",
]);

/** The report type without a trailing accounting-method suffix (":cash", "--accrual", ...). */
export function baseReportType(rawType: string): string {
  return rawType.replace(/(:|--)(cash|accrual)$/, "");
}

/** True for a real calendar date written as YYYY-MM-DD (2026-02-30 is not). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Default report period: the current fiscal year (in the business timezone).
 * Point-in-time reports default to today instead of the end of the fiscal year.
 */
function defaultPeriod(
  params: Params,
  today: string,
  fiscalStart: FiscalStart = { month: 1, day: 1 },
  asOfToday = false,
): { start: string; end: string } {
  // The same fiscal year as the dashboard (shared/fiscal-year.ts).
  const { start: fyStart, end: fyEnd } = fiscalPeriod(today, fiscalStart);
  const start = params.start && params.start.trim() ? params.start.slice(0, 10) : fyStart;
  const end = params.end && params.end.trim() ? params.end.slice(0, 10) : asOfToday ? today : fyEnd;
  return { start, end };
}

/** Team members by user id, for naming who did something: their name, else their email. */
export function userNames(db: DatabaseClient): Map<string, string> {
  const names = new Map<string, string>();
  for (const u of db.select().from(users).all()) {
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
    names.set(u.sourceId, name || u.email || `User ${u.sourceId}`);
  }
  return names;
}

/**
 * Who performed an app event, taken from the event payload. Never a hardcoded person. A signed-in
 * member's id is looked up in `names`; an event without one was done by Freshbos itself (a webhook,
 * the scheduler, an import).
 */
export function eventActor(payload: unknown, names: Map<string, string> = new Map()): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  const who = eventActorName(p, names);
  // Changes made through an API token or an AI assistant (MCP) say so (src/server/ops/execute.ts).
  return typeof p.via === "string" && p.via ? `${who} (via ${p.via})` : who;
}

function eventActorName(p: Record<string, unknown>, names: Map<string, string>): string {
  const userId = typeof p.userSourceId === "string" ? p.userSourceId : null;
  if (userId) return names.get(userId) ?? `User ${userId}`;
  const user = (p.user ?? p.actor ?? null) as Record<string, unknown> | string | null;
  if (typeof user === "string" && user.trim()) return user.trim();
  if (user && typeof user === "object") {
    const name = [user.firstName, user.lastName]
      .filter((x) => typeof x === "string" && x)
      .join(" ");
    if (name) return name;
    if (typeof user.email === "string" && user.email) return user.email;
  }
  for (const k of ["actorName", "userName", "userEmail", "actorEmail"]) {
    if (typeof p[k] === "string" && (p[k] as string).trim()) return (p[k] as string).trim();
  }
  return "System";
}

/** First day of the fiscal year containing `date` (YYYY-MM-DD), honouring the year end's day. */
function fiscalYearStart(date: string, startMonth: number, startDay = 1): string {
  return fiscalYearStartOf(date, startMonth, startDay);
}

/**
 * Ledger lines for a point-in-time statement (balance sheet, trial balance) as of `asOf`.
 * Balance-sheet accounts are cumulative from inception. Income and expense accounts
 * only include the current fiscal year; everything earlier is closed into a single
 * "Retained Earnings" equity line so the statement still balances.
 */
function pointInTimeLines(
  details: EnrichedJournalDetail[],
  asOf: string,
  fyStart: string,
  currency: string,
): EnrichedJournalDetail[] {
  const out: EnrichedJournalDetail[] = [];
  let priorEarningsMinor = 0;
  for (const d of details) {
    if (d.currencyCode !== currency || !d.userEnteredDate || d.userEnteredDate > asOf) continue;
    if (isBalanceSheetType(d.accountType)) {
      out.push(d);
    } else if (d.userEnteredDate >= fyStart) {
      out.push(d);
    } else {
      priorEarningsMinor += mills(d.creditAmount) - mills(d.debitAmount);
    }
  }
  if (priorEarningsMinor !== 0) {
    const amt = minorToAmount(Math.abs(priorEarningsMinor), 3);
    out.push({
      sourceId: "retained-earnings",
      entryId: "retained-earnings",
      accountSourceId: null,
      accountName: "Retained Earnings",
      accountNumber: "3900",
      accountType: "equity",
      subAccountSourceId: null,
      subAccountName: "Retained Earnings",
      subAccountNumber: "",
      userEnteredDate: fyStart,
      description: "Net income from prior fiscal years",
      detailType: "closing",
      debitAmount: priorEarningsMinor < 0 ? amt : 0,
      creditAmount: priorEarningsMinor > 0 ? amt : 0,
      currencyCode: currency,
      clientSourceId: null,
      invoiceSourceId: null,
      paymentSourceId: null,
      expenseSourceId: null,
    });
  }
  return out;
}

/** How many times a year a recurring frequency occurs ("m", "2w", "monthly", "quarterly", "y", ...). */
function occurrencesPerYear(freq: string | null | undefined): number {
  const f = (freq ?? "").trim().toLowerCase();
  if (!f) return 12;
  const named: Record<string, number> = {
    daily: 365,
    weekly: 52,
    biweekly: 26,
    "bi-weekly": 26,
    fortnightly: 26,
    semimonthly: 24,
    "semi-monthly": 24,
    monthly: 12,
    bimonthly: 6,
    "bi-monthly": 6,
    quarterly: 4,
    semiannually: 2,
    "semi-annually": 2,
    biannually: 2,
    yearly: 1,
    annually: 1,
    annual: 1,
  };
  if (named[f]) return named[f];
  const m = f.match(/^(\d*)\s*([dwmy])/);
  if (m) {
    const k = Number(m[1] || 1) || 1;
    const per = { d: 365, w: 52, m: 12, y: 1 }[m[2] as "d" | "w" | "m" | "y"];
    return per / k;
  }
  return 12;
}

function frequencyLabel(freq: string | null | undefined): string {
  const f = (freq ?? "").trim();
  const m = f.toLowerCase().match(/^(\d*)\s*([dwmy])$/);
  if (!m) return f || "—";
  const unit = { d: "day", w: "week", m: "month", y: "year" }[m[2] as "d" | "w" | "m" | "y"];
  const k = Number(m[1] || 1) || 1;
  return k === 1 ? `Every ${unit}` : `Every ${k} ${unit}s`;
}

function isDraftInvoice(i: { status: string | null; v3Status: string | null }): boolean {
  return /draft/i.test(i.v3Status ?? i.status ?? "");
}

/** Whole days from calendar date `a` to `b` (YYYY-MM-DD), independent of any timezone. */
function calendarDaysBetween(a: string, b: string): number {
  const utc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

/** The business's locale and date format (Settings → Business), for report date labels. */
type DateLabelFormat = { locale: string; dateFormat: string };

/** A date in the business's date format (#586): 12/31/2026, 31/12/2026 or 2026-12-31. */
function humanDate(iso: string, fmt: DateLabelFormat): string {
  return formatBusinessDate(iso, fmt.locale || "en-US", fmt.dateFormat);
}

/** Dates at or past these bounds mean "no limit" (the All Time preset sends 1900-01-01 to 9999-12-31). */
const OPEN_START = "1900-01-01";
const OPEN_END = "9999-12-31";

function formatRangeHuman(start: string, end: string, locale: DateLabelFormat): string {
  const openStart = start <= OPEN_START;
  const openEnd = end >= OPEN_END;
  if (openStart && openEnd) return "All Time";
  if (openStart) return `Up to ${humanDate(end, locale)}`;
  if (openEnd) return `From ${humanDate(start, locale)}`;
  return `For ${humanDate(start, locale)} - ${humanDate(end, locale)}`;
}

/** Point-in-time reports: balances as of the end date (the start date is ignored). */
export const AS_OF_REPORTS = new Set([
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
]);

function formatAsOfHuman(asOf: string, locale: DateLabelFormat): string {
  return `As of ${humanDate(asOf, locale)}`;
}

type MonthBucket = SharedMonthBucket;

/** A report's monthly columns (see periodMonths); "Jan 25" labels when the period spans years. */
function getMonthBuckets(start: string, end: string): MonthBucket[] | null {
  const buckets = periodMonths(start, end);
  if (!buckets) return null;
  const multiYear = buckets[0].year !== buckets.at(-1)!.year;
  return multiYear
    ? buckets.map((b) => ({ ...b, label: `${b.label} ${String(b.year).slice(2)}` }))
    : buckets;
}

type EnrichedInvoice = {
  sourceId: string;
  clientSourceId: string | null;
  clientFallbackName?: string;
  invoiceNumber: string | null;
  status: string | null;
  v3Status: string | null;
  currencyCode: string;
  amount: number;
  paidAmount: number;
  outstanding: number;
  taxTotal: number;
  netAmount: number;
  createDate: string | null;
  dueDate: string | null;
  datePaid: string | null;
  poNumber: string | null;
  description: string | null;
  visibilityState: number;
};

type EnrichedInvoiceLine = {
  invoiceSourceId: string;
  sourceId: string;
  name: string;
  description: string;
  quantity: number;
  unitCostAmount: number;
  /** Line subtotal before the invoice discount. */
  amount: number;
  /** Line subtotal after its share of the invoice discount (what tax and income are based on). */
  discountedAmount: number;
  currencyCode: string;
  taxName1: string | null;
  taxRate1: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2: string | null;
  taxAmount2: number;
};

type EnrichedPayment = {
  sourceId: string;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  clientSourceId: string | null;
  clientFallbackName?: string;
  type: string;
  note: string | null;
  currencyCode: string;
  amount: number;
  date: string;
  fromCredit: boolean;
  /** The credit a payment from credit was taken from, when known. */
  creditNoteSourceId: string | null;
  visibilityState: number;
};

type EnrichedJournalDetail = LedgerLine;

/** Loads all invoices & invoice lines from the app's own tables. */
function loadEnrichedInvoicesAndLines(
  db: DatabaseClient,
  baseCurrency: string,
): {
  invoices: EnrichedInvoice[];
  lines: EnrichedInvoiceLine[];
} {
  // Once per request (the dashboard runs several reports), see ./request-cache.ts.
  return requestCached(db, `report-invoices:${baseCurrency}`, () =>
    loadEnrichedInvoicesAndLinesUncached(db, baseCurrency),
  );
}

function loadEnrichedInvoicesAndLinesUncached(
  db: DatabaseClient,
  baseCurrency: string,
): {
  invoices: EnrichedInvoice[];
  lines: EnrichedInvoiceLine[];
} {
  // Only the columns used below: the raw and settings JSON of every invoice is most of its size.
  const dbInvs = db
    .select({
      sourceId: invoices.sourceId,
      clientSourceId: invoices.clientSourceId,
      organization: invoices.organization,
      firstName: invoices.firstName,
      lastName: invoices.lastName,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      v3Status: invoices.v3Status,
      displayStatus: invoices.displayStatus,
      currencyCode: invoices.currencyCode,
      amount: invoices.amount,
      paidAmount: invoices.paidAmount,
      outstanding: invoices.outstanding,
      createDate: invoices.createDate,
      dueDate: invoices.dueDate,
      datePaid: invoices.datePaid,
      poNumber: invoices.poNumber,
      description: invoices.description,
      visibilityState: invoices.visibilityState,
    })
    .from(invoices)
    .all();
  // Only the columns used, and of each line's raw JSON only what marks a late fee or an import
  // adjustment (src/shared/late-payments.ts): every line's whole JSON is tens of megabytes in
  // large books.
  const dbLines = db
    .select({
      id: invoiceLines.id,
      invoiceSourceId: invoiceLines.invoiceSourceId,
      sourceId: invoiceLines.sourceId,
      name: invoiceLines.name,
      description: invoiceLines.description,
      quantity: invoiceLines.quantity,
      unitCostAmount: invoiceLines.unitCostAmount,
      amount: invoiceLines.amount,
      currencyCode: invoiceLines.currencyCode,
      taxName1: invoiceLines.taxName1,
      taxRate1: invoiceLines.taxRate1,
      taxAmount1: invoiceLines.taxAmount1,
      taxName2: invoiceLines.taxName2,
      taxRate2: invoiceLines.taxRate2,
      taxAmount2: invoiceLines.taxAmount2,
      lateFee: sql<number>`case when json_valid(${invoiceLines.rawJson}) and json_type(${invoiceLines.rawJson}, '$.late_fee') = 'true' then 1 else 0 end`,
      importAdjustment: sql<number>`case when json_valid(${invoiceLines.rawJson}) and json_type(${invoiceLines.rawJson}, ${`$.${IMPORT_ADJUSTMENT_KEY}`}) = 'true' then 1 else 0 end`,
    })
    .from(invoiceLines)
    .all()
    .map(({ lateFee, importAdjustment, ...l }) => ({
      ...l,
      rawJson:
        lateFee || importAdjustment
          ? {
              ...(lateFee ? { late_fee: true } : {}),
              ...(importAdjustment ? { [IMPORT_ADJUSTMENT_KEY]: true } : {}),
            }
          : null,
    }));

  const linesByInv = new Map<string, EnrichedInvoiceLine[]>();
  const allLines: EnrichedInvoiceLine[] = [];
  /** Each line's raw JSON, which marks a late fee or an import adjustment line. */
  const rawByLine = new Map<EnrichedInvoiceLine, unknown>();

  for (const l of dbLines) {
    const el: EnrichedInvoiceLine = {
      invoiceSourceId: l.invoiceSourceId,
      sourceId: l.sourceId ?? String(l.id),
      name: l.name ?? "",
      description: l.description ?? "",
      quantity: n(l.quantity),
      unitCostAmount: n(l.unitCostAmount),
      amount: n(l.amount),
      discountedAmount: n(l.amount),
      currencyCode: (l.currencyCode || baseCurrency).toUpperCase(),
      taxName1: l.taxName1 || null,
      taxRate1: l.taxRate1 || null,
      taxAmount1: n(l.taxAmount1),
      taxName2: l.taxName2 || null,
      taxRate2: l.taxRate2 || null,
      taxAmount2: n(l.taxAmount2),
    };
    allLines.push(el);
    rawByLine.set(el, l.rawJson);
    const list = linesByInv.get(el.invoiceSourceId) ?? [];
    list.push(el);
    linesByInv.set(el.invoiceSourceId, list);
  }

  const invMap = new Map<string, EnrichedInvoice>();
  for (const i of dbInvs) {
    const invLines = linesByInv.get(i.sourceId) ?? [];
    const lineTaxSum = sumMoney(invLines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
    const amt = n(i.amount);
    // Each line's base after the invoice discount, allocated exactly as the invoice did, so line
    // figures (taxable sales, Item Sales) add up to the income on the P&L.
    // In the invoice's own currency's minor units (cents, or fils for KWD, #481).
    const invCurrency = (i.currencyCode || baseCurrency).toUpperCase();
    const bases = invoiceLineBasesMinor(
      amt,
      invLines.map((l) => ({ ...l, rawJson: rawByLine.get(l) })),
      invCurrency,
    );
    invLines.forEach(
      (l, idx) => (l.discountedAmount = minorToAmount(bases[idx], moneyScale(invCurrency))),
    );
    const out = n(i.outstanding);
    const paid =
      i.paidAmount !== null && i.paidAmount !== undefined
        ? n(i.paidAmount)
        : Math.max(0, addMoney(amt, -out));
    invMap.set(i.sourceId, {
      sourceId: i.sourceId,
      clientSourceId: i.clientSourceId,
      clientFallbackName:
        i.organization || [i.firstName, i.lastName].filter(Boolean).join(" ") || undefined,
      invoiceNumber: i.invoiceNumber,
      status: i.status,
      v3Status: i.v3Status ?? i.displayStatus ?? i.status,
      currencyCode: (i.currencyCode || baseCurrency).toUpperCase(),
      amount: amt,
      paidAmount: paid,
      outstanding: out,
      taxTotal: lineTaxSum,
      netAmount: addMoney(amt, -lineTaxSum),
      createDate: i.createDate,
      dueDate: i.dueDate,
      datePaid: i.datePaid,
      poNumber: i.poNumber,
      description: i.description,
      visibilityState: i.visibilityState ?? 0,
    });
  }

  return {
    invoices: Array.from(invMap.values()),
    lines: allLines,
  };
}

/** Loads all (non-deleted) payments from the app's own tables. */
const paymentsByInvoices = new WeakMap<EnrichedInvoice[], EnrichedPayment[]>();

function loadEnrichedPayments(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  baseCurrency: string,
): EnrichedPayment[] {
  return memoOn(paymentsByInvoices, enrichedInvoices, () =>
    loadEnrichedPaymentsUncached(db, enrichedInvoices, baseCurrency),
  );
}

function loadEnrichedPaymentsUncached(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  baseCurrency: string,
): EnrichedPayment[] {
  const dbPays = db
    .select({
      sourceId: payments.sourceId,
      invoiceSourceId: payments.invoiceSourceId,
      clientSourceId: payments.clientSourceId,
      type: payments.type,
      gateway: payments.gateway,
      note: payments.note,
      currencyCode: payments.currencyCode,
      amount: payments.amount,
      date: payments.date,
      fromCredit: payments.fromCredit,
      creditNoteSourceId: payments.creditNoteSourceId,
      visibilityState: payments.visibilityState,
    })
    .from(payments)
    .all();
  const invById = new Map(enrichedInvoices.map((i) => [i.sourceId, i]));
  const result: EnrichedPayment[] = [];

  for (const p of dbPays) {
    if (p.visibilityState === 1) continue;
    const inv = p.invoiceSourceId ? invById.get(p.invoiceSourceId) : undefined;
    const cur = (p.currencyCode || inv?.currencyCode || baseCurrency).toUpperCase();
    const amt = n(p.amount);
    const dt = (p.date ?? "").slice(0, 10);
    result.push({
      sourceId: p.sourceId,
      invoiceSourceId: p.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      clientSourceId: p.clientSourceId ?? inv?.clientSourceId ?? null,
      clientFallbackName: inv?.clientFallbackName,
      type: p.type || p.gateway || "Payment",
      note: p.note,
      currencyCode: cur,
      amount: amt,
      date: dt,
      fromCredit: Boolean(p.fromCredit || p.creditNoteSourceId),
      creditNoteSourceId: p.creditNoteSourceId ?? null,
      visibilityState: p.visibilityState ?? 0,
    });
  }

  return result;
}

/** Tests turn this off to check that a scoped ledger gives the same reports as the whole one. */
export const LEDGER_SCOPING = { enabled: true };

/** Ledger lines built from the same invoice, line and payment arrays (they are only reused in one request). */
const ledgerByInputs = new WeakMap<
  EnrichedInvoice[],
  WeakMap<EnrichedPayment[], WeakMap<EnrichedInvoiceLine[], Map<string, ScopedLedgerLines>>>
>();

/**
 * All ledger lines: stored journal lines plus balanced lines derived from the app's own
 * transactions; with a `scope`, a report's view of them (src/server/repositories/ledger.ts
 * LedgerScope). Built once per set of inputs and scope: several reports (and the dashboard) read
 * it more than once. Callers must not change the lines.
 */
function loadEnrichedJournalDetails(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  enrichedPayments: EnrichedPayment[],
  invoiceLinesForLedger: EnrichedInvoiceLine[],
  baseCurrency: string,
  scope?: LedgerScope,
): ScopedLedgerLines {
  const byPayments = memoOn(ledgerByInputs, enrichedInvoices, () => new WeakMap());
  const byLines = memoOn(byPayments, enrichedPayments, () => new WeakMap());
  const byScope = memoOn(byLines, invoiceLinesForLedger, () => new Map());
  const key = scope ? ledgerScopeKey(scope) : "";
  const hit = byScope.get(key);
  if (hit) return hit;
  const lines = loadLedgerLines(db, {
    baseCurrency,
    expenseTaxRecoverable: loadReportBusinessInfo(db).expenseTaxRecoverable,
    invoices: enrichedInvoices,
    invoiceLines: invoiceLinesForLedger,
    payments: enrichedPayments,
    scope,
  });
  byScope.set(key, lines);
  return lines;
}

/** A name for a ledger view (everything but the `keep` function, which `keepKey` names). */
function ledgerScopeKey(scope: LedgerScope): string {
  return [
    scope.currency,
    scope.end,
    scope.foldBefore,
    (scope.breaks ?? []).join(","),
    scope.keepKey ?? "",
    scope.fold ?? "",
    scope.maxLines ?? "",
    scope.newest ?? "",
    scope.statsFrom ?? "",
    scope.byAccountOnly ? "a" : "",
  ].join("|");
}

/**
 * The closed period's books: every ledger line dated on or before `date`, in every currency, as one
 * comparable string (date, account, sub-account, currency, amounts and the documents each line
 * belongs to; names are left out, so renaming an account or category doesn't count as a change).
 * Writers that can't go through the lock-date guards, like the FreshBooks import, compare it
 * before and after a write so nothing changes a posting on or before the lock date (#211).
 */
export function lockedPostingsFingerprint(db: DatabaseClient, date: string): string {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const data = loadEnrichedInvoicesAndLines(db, baseCurrency);
  const pays = loadEnrichedPayments(db, data.invoices, baseCurrency);
  // An order-free sum of each line's hashes, read as the ledger is posted: years of lines are never
  // all held in memory (a Durable Object has 128 MB).
  let count = 0;
  let sumA = 0;
  let sumB = 0;
  loadLedgerLines(db, {
    baseCurrency,
    expenseTaxRecoverable: loadReportBusinessInfo(db).expenseTaxRecoverable,
    invoices: data.invoices,
    invoiceLines: data.lines,
    payments: pays,
    onLine: (d) => {
      if ((d.userEnteredDate ?? "").slice(0, 10) > date) return;
      const text = [
        (d.userEnteredDate ?? "").slice(0, 10),
        d.accountNumber || d.accountName,
        d.accountType,
        d.subAccountSourceId ?? "",
        d.currencyCode,
        d.debitAmount,
        d.creditAmount,
        d.invoiceSourceId ?? "",
        d.paymentSourceId ?? "",
        d.expenseSourceId ?? "",
      ].join("|");
      count += 1;
      sumA = (sumA + hash32(text, 0x811c9dc5)) % 4_294_967_296;
      sumB = (sumB + hash32(text, 0x01000193)) % 4_294_967_296;
    },
  });
  return `${count}:${sumA}:${sumB}`;
}

/** FNV-1a over a string's UTF-16 code units, from `seed`. */
function hash32(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Sales tax payments in a currency that count in a report period (see taxPaymentReportDate). */
function taxPaymentsForPeriod(db: DatabaseClient, currency: string, start: string, end: string) {
  return db
    .select()
    .from(taxPayments)
    .all()
    .filter(
      (tp) =>
        tp.currencyCode.toUpperCase() === currency && inRange(taxPaymentReportDate(tp), start, end),
    );
}

export type UnbilledTimeSummary = {
  /** The currency `billableAmount` is in: the one asked for, else the business's base currency. */
  currency: string;
  totalSeconds: number;
  totalHours: number;
  /** What the unbilled time in `currency` would bill (time of clients billed in other currencies isn't added in). */
  billableAmount: number;
  /** Unbilled seconds with no rate under the project's billing method; not valued in billableAmount. */
  unratedSeconds: number;
  entriesCount: number;
  /**
   * Every currency the unbilled time bills in (its client's currency, else the base currency),
   * base currency first: an invoice is in one currency, so amounts in different currencies are
   * never added together (#352). Hours, entries and unrated time cover all currencies.
   */
  /**
   * Each client's unbilled time (FreshBooks breaks Unbilled Time down by client, #565), in the
   * client's currency, with the hours of each of its projects. "" is time with no client.
   */
  byClient: Array<{
    clientSourceId: string;
    clientName: string;
    currency: string;
    seconds: number;
    amount: number;
    unratedSeconds: number;
    entries: number;
    projects: Array<{ projectSourceId: string; title: string; seconds: number }>;
  }>;
  byCurrency: Array<{
    currency: string;
    seconds: number;
    amount: number;
    unratedSeconds: number;
    entries: number;
  }>;
};

/**
 * The currency a time entry bills in: its client's (the entry's own client, else its project's),
 * else the business's base currency, as generate_invoice picks it.
 */
export function timeEntryCurrencyResolver(
  db: DatabaseClient,
): (te: { clientSourceId?: string | null; projectSourceId?: string | null }) => string {
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const projectClient = new Map(
    db
      .select({ sourceId: projects.sourceId, clientSourceId: projects.clientSourceId })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p.clientSourceId]),
  );
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, (c.currencyCode || "").toUpperCase()]),
  );
  return (te) => {
    const client =
      te.clientSourceId || (te.projectSourceId ? projectClient.get(te.projectSourceId) : null);
    return (client && clientCurrency.get(client)) || base;
  };
}

/**
 * Unbilled, billable time (optionally in one fiscal year), valued with the shared rate rule
 * (src/shared/time-rates.ts), exactly as generate_invoice would bill it: hourly entries at
 * hours x rate, and each flat-rate project with the rest of its price still to bill, once (with or
 * without unbilled time). Amounts are kept per currency (the client's), never added across currencies.
 */
export function summarizeUnbilledTime(
  db: DatabaseClient,
  options: {
    year?: number;
    /** A date range (YYYY-MM-DD, inclusive) instead of a fiscal year (#565). */
    start?: string;
    end?: string;
    allowClient?: ((clientSourceId: string | null) => boolean) | null;
    /** The currency of `billableAmount` (default: the business's base currency). */
    currency?: string;
  } = {},
): UnbilledTimeSummary {
  const info = loadReportBusinessInfo(db);
  const base = info.baseCurrency.toUpperCase();
  const currency = (options.currency?.trim() || base).toUpperCase();
  // `year` is a fiscal year (the year it starts in).
  const range =
    options.start || options.end
      ? { start: options.start || "0000-01-01", end: options.end || "9999-12-31" }
      : options.year
        ? fiscalYearRange(options.year, info.fiscalYearStartMonth, info.fiscalYearStartDay)
        : null;
  const allow = options.allowClient;
  // Projects' clients and titles, and clients' currencies and names: two columns more than the
  // currency rule needs, for the by-client breakdown.
  const projectRows = new Map(
    db
      .select({
        sourceId: projects.sourceId,
        clientSourceId: projects.clientSourceId,
        title: projects.title,
      })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const clientRows = new Map(
    db
      .select({
        sourceId: clients.sourceId,
        currencyCode: clients.currencyCode,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, c]),
  );
  const clientOf = (te: { clientSourceId?: string | null; projectSourceId?: string | null }) =>
    te.clientSourceId ||
    (te.projectSourceId ? (projectRows.get(te.projectSourceId)?.clientSourceId ?? null) : null);
  // The client's currency, else the base currency, as generate_invoice picks it.
  const currencyOf = (client: string | null) =>
    (client && (clientRows.get(client)?.currencyCode || "").toUpperCase()) || base;
  const SEP = "\u0000";
  // Valued per currency, client and project (hourly time is rounded per entry, so the parts add
  // up to the totals), then added up into currencies and clients.
  const { total, byProject: byKey } = valueUnbilledTime(
    db,
    (te) => {
      if (allow && !allow(clientOf(te))) return false;
      if (!range) return true;
      const date = (te.localStartedAt || te.startedAt || "").slice(0, 10);
      return date >= range.start && date <= range.end;
    },
    (te) => {
      const client = clientOf(te);
      return [currencyOf(client), client ?? "", te.projectSourceId ?? ""].join(SEP);
    },
  );
  // A flat-rate project with nothing unbilled logged still has the rest of its price to bill (all
  // of it, or what earlier hourly billing left), as Generate Invoice and unbilled_summary offer it
  // (#660). Not dated, so no date range drops it; a project with no client isn't invoiced.
  for (const p of flatProjectsWithoutTime(db)) {
    const client = p.clientSourceId ?? null;
    if (!client || (allow && !allow(client))) continue;
    const code = currencyOf(client);
    const balance = flatProjectBalance(p, code);
    if (!(balance > 0)) continue;
    const key = [code, client, p.sourceId].join(SEP);
    const v = byKey.get(key) ?? { seconds: 0, amount: 0, unratedSeconds: 0, entries: 0 };
    // As Generate Invoice bills it: in the currency's decimals.
    v.amount = (Math.round(v.amount * 1000) + toThousandths(lineAmountIn(1, balance, code))) / 1000;
    byKey.set(key, v);
  }
  // In thousandths, as valueUnbilledTime values it (exact for fils and whole yen, #616).
  type Sum = { seconds: number; mills: number; unratedSeconds: number; entries: number };
  const add = (into: Sum, v: UnbilledValue) => {
    into.seconds += v.seconds;
    into.mills += Math.round(v.amount * 1000);
    into.unratedSeconds += v.unratedSeconds;
    into.entries += v.entries;
  };
  const blank = (): Sum => ({ seconds: 0, mills: 0, unratedSeconds: 0, entries: 0 });
  const currencySums = new Map<string, Sum>();
  const clientSums = new Map<string, Sum & { projects: Map<string, number> }>();
  for (const [key, v] of byKey) {
    const [code, client, project] = key.split(SEP);
    const c = currencySums.get(code) ?? blank();
    currencySums.set(code, c);
    add(c, v);
    const ck = `${client}${SEP}${code}`;
    const cl = clientSums.get(ck) ?? { ...blank(), projects: new Map<string, number>() };
    clientSums.set(ck, cl);
    add(cl, v);
    if (project) cl.projects.set(project, (cl.projects.get(project) ?? 0) + v.seconds);
  }
  const byCurrency = Array.from(currencySums, ([code, v]) => ({
    currency: code,
    seconds: v.seconds,
    amount: v.mills / 1000,
    unratedSeconds: v.unratedSeconds,
    entries: v.entries,
  })).sort((a, b) =>
    a.currency === base ? -1 : b.currency === base ? 1 : a.currency.localeCompare(b.currency),
  );
  const clientName = (id: string) => {
    const c = clientRows.get(id);
    return c
      ? c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || id
      : "";
  };
  const byClient = Array.from(clientSums, ([key, v]) => {
    const [client, code] = key.split(SEP);
    return {
      clientSourceId: client,
      clientName: clientName(client),
      currency: code,
      seconds: v.seconds,
      amount: v.mills / 1000,
      unratedSeconds: v.unratedSeconds,
      entries: v.entries,
      projects: Array.from(v.projects, ([id, seconds]) => ({
        projectSourceId: id,
        title: projectRows.get(id)?.title ?? "",
        seconds,
      })).sort((a, b) => b.seconds - a.seconds),
    };
  }).sort((a, b) => b.amount - a.amount || b.seconds - a.seconds);
  const byCurrencyMap = new Map(byCurrency.map((c) => [c.currency, c]));
  return {
    currency,
    totalSeconds: total.seconds,
    totalHours: round2(total.seconds / 3600),
    billableAmount: byCurrencyMap.get(currency)?.amount ?? 0,
    unratedSeconds: total.unratedSeconds,
    entriesCount: total.entries,
    byCurrency,
    byClient,
  };
}

export type MonthlyProfitLoss = {
  month: string;
  label: string;
  incomeBilled: number;
  cashCollected: number;
  /** Accrual-basis expenses (including cost of goods sold). */
  expenses: number;
  /** Cash-basis expenses (bills count when paid). */
  cashExpenses: number;
  netProfit: number;
  cashNetProfit: number;
};

/** Twelve months of profit and loss for a fiscal year (the year it starts in), straight from the Profit and Loss report. */
export function monthlyProfitLoss(
  db: DatabaseClient,
  year: number,
  currency: string,
): MonthlyProfitLoss[] {
  const fiscal = fiscalStartOf(loadReportBusinessInfo(db));
  const range = { ...fiscalYearDates(year, fiscal), currency };
  const pick = (method: "accrual" | "cash") => {
    const r = runReport(db, "profit-loss", { ...range, method });
    const row = (pred: (x: ReportRow) => boolean) =>
      r.rows
        .find(pred)
        ?.cells.slice(0, 12)
        .map((c) => n(c)) ?? new Array(12).fill(0);
    const income = row((x) => x.label === "Total Income");
    const cogs = row((x) => x.label === "Cost of Goods Sold");
    const exp = row((x) => x.label === "Total Expenses");
    const net = row((x) => x.kind === "total");
    return { income, expenses: exp.map((v, i) => addMoney(v, cogs[i])), net };
  };
  const accrual = pick("accrual");
  const cash = pick("cash");
  return (periodMonths(range.start, range.end) ?? []).map(({ key, label }, i) => ({
    month: key,
    label,
    incomeBilled: accrual.income[i],
    cashCollected: cash.income[i],
    expenses: accrual.expenses[i],
    cashExpenses: cash.expenses[i],
    netProfit: accrual.net[i],
    cashNetProfit: cash.net[i],
  }));
}

/**
 * Reports that sum the whole business's books (or its team), which can't be narrowed to some
 * clients. Members whose Client Access hides clients can't run them; the client reports (revenue,
 * invoices, payments, aging, credits, items, time, profitability, retainers, recurring revenue)
 * count only the clients they see.
 */
export const BUSINESS_WIDE_REPORTS: ReadonlySet<string> = new Set([
  "account-balances",
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "general-ledger",
  "journal-entry",
  "manual-journal-entry",
  "profit-loss",
  "tax-summary",
  "team-utilization",
  "trial-balance",
]);

export type ReportOptions = {
  /** Client Access: only rows of clients this allows are counted (rows with no client pass). */
  allowClient?: ((clientSourceId: string | null) => boolean) | null;
  /**
   * Members who see only their own time (record-scope.ts): their ids, and the projects whose
   * team's time they see as project manager. Time Entry Details lists only that time (#588).
   */
  ownTime?: { ownerIds: ReadonlySet<string>; managedProjectIds: ReadonlySet<string> } | null;
};

export function runReport(
  db: DatabaseClient,
  rawType: string,
  params: Params = {},
  options: ReportOptions = {},
): Report {
  // The report's money scale is set once its currency is known (buildReport); a report built
  // inside another (a comparison period) puts the outer one's back.
  const outerScale = reportScale;
  try {
    return buildReport(db, rawType, params, options);
  } finally {
    reportScale = outerScale;
  }
}

function buildReport(
  db: DatabaseClient,
  rawType: string,
  params: Params,
  options: ReportOptions,
): Report {
  // Parse optional method encoded in type or currency (so GET /api/reports/:type?currency=USD:cash works seamlessly)
  let type = rawType;
  let methodParam = params.method?.toLowerCase();
  if (type.endsWith(":cash") || type.endsWith("--cash")) {
    type = type.replace(/(:cash|--cash)$/, "");
    methodParam = "cash";
  } else if (type.endsWith(":accrual") || type.endsWith("--accrual")) {
    type = type.replace(/(:accrual|--accrual)$/, "");
    methodParam = "accrual";
  }

  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency;
  let rawCurrency = (params.currency ?? "").trim();
  if (rawCurrency.includes(":")) {
    const [curPart, methPart] = rawCurrency.split(":");
    rawCurrency = curPart ?? "";
    if (methPart) methodParam = methPart.toLowerCase();
  }
  const currency = (rawCurrency || baseCurrency).toUpperCase();
  reportScale = moneyScale(currency);
  const accountingMethod: "accrual" | "cash" =
    methodParam === "cash" || methodParam === "collected" ? "cash" : "accrual";

  // Point-in-time reports accept `asOf` (alias for `end`) and are labelled "As of".
  if (params.asOf && !params.end) params = { ...params, end: params.asOf };
  const period = defaultPeriod(
    params,
    businessToday(business),
    { month: business.fiscalYearStartMonth, day: business.fiscalYearStartDay },
    AS_OF_REPORTS.has(type),
  );
  const profile = getBusinessProfile(db);
  const locale = { locale: profile.locale, dateFormat: profile.dateFormat };
  const dateRangeLabel = AS_OF_REPORTS.has(type)
    ? formatAsOfHuman(period.end, locale)
    : formatRangeHuman(period.start, period.end, locale);
  const base = {
    type,
    companyName: business.companyName,
    currency,
    availableCurrencies: listCurrenciesInUse(db, baseCurrency, currency),
    accountingMethod,
    period,
    dateRangeLabel,
    generatedAt: new Date().toISOString(),
  };

  // Shared data is loaded lazily, only by the reports that need it, and at most once
  // per request (a Chart of Accounts or ledger report never loads every invoice).
  const allowClient = options.allowClient ?? null;
  if (allowClient && BUSINESS_WIDE_REPORTS.has(baseReportType(type))) {
    throw Object.assign(
      new Error("This report covers every client, and your client access is limited"),
      { status: 403 },
    );
  }
  /** Rows of clients the member may see (all rows without Client Access). */
  const visible = <T extends { clientSourceId?: string | null }>(rows: T[]): T[] =>
    allowClient ? rows.filter((r) => allowClient(r.clientSourceId ?? null)) : rows;
  const getClients = lazy(() =>
    db
      .select()
      .from(clients)
      .all()
      .filter((c) => !allowClient || allowClient(c.sourceId)),
  );
  const getClientById = lazy(() => new Map(getClients().map((c) => [c.sourceId, c])));
  const clientName = (id: string | null | undefined, fallback?: string): string => {
    if (id) {
      const c = getClientById().get(id);
      if (c) {
        return (
          c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          fallback ||
          // A client with no name or email (FreshBooks allows it): its id, rather than a dash.
          `Client ${c.sourceId}`
        );
      }
    }
    return fallback || "—";
  };

  const getInvoiceData = lazy(() => {
    const data = loadEnrichedInvoicesAndLines(db, baseCurrency);
    if (!allowClient) return data;
    const invs = visible(data.invoices);
    const ids = new Set(invs.map((i) => i.sourceId));
    return { invoices: invs, lines: data.lines.filter((l) => ids.has(l.invoiceSourceId)) };
  });
  const getPayments = lazy(() =>
    visible(loadEnrichedPayments(db, getInvoiceData().invoices, baseCurrency)),
  );
  /**
   * Cash basis (#712): refunds of online payments, as ./report-refunds.ts works them out. A refunded
   * payment counts at what was received on its own date (`receivedAmount`), and each refund of it
   * is a negative receipt on the refund's date (`paymentRefundReceipts`), so a refund never changes
   * a past (or locked) period.
   */
  const getReportRefunds = lazy(() => loadReportRefunds(db));
  const receivedAmount = (p: EnrichedPayment): number =>
    getReportRefunds().received.get(`payments:${p.sourceId}`) ?? p.amount;
  const getPaymentRefundReceipts = lazy(() => {
    const byId = new Map(getPayments().map((p) => [p.sourceId, p]));
    return getReportRefunds().lines.flatMap((l) => {
      const p = l.table === "payments" ? byId.get(l.sourceId) : undefined;
      if (!p || p.visibilityState === 1) return [];
      return [
        {
          id: `payment-refund:${p.sourceId}:${l.refundId}`,
          invoiceSourceId: p.invoiceSourceId,
          date: l.date,
          amount: -l.amount,
          currencyCode: p.currencyCode,
          clientSourceId: p.clientSourceId,
          clientFallbackName: p.clientFallbackName,
        },
      ];
    });
  });
  /**
   * The ledger as this report sees it: its currency, up to its end date, with lines before the
   * fiscal year its period starts in summed into opening lines (memory, in large books).
   */
  const endYearStart = fiscalYearStart(
    period.end,
    business.fiscalYearStartMonth,
    business.fiscalYearStartDay,
  );
  const ledgerScope: LedgerScope = {
    currency,
    end: period.end,
    // A report as of a date only sums each account (this fiscal year's income and expense apart).
    foldBefore: AS_OF_REPORTS.has(type)
      ? endYearStart
      : [
          period.start,
          fiscalYearStart(period.start, business.fiscalYearStartMonth, business.fiscalYearStartDay),
          endYearStart,
        ].sort()[0],
  };
  /**
   * The ledger as this report reads it (see LedgerScope): a `keep` filter and summing options per
   * report keep memory bounded however many years of books there are. `key` names the options, so
   * the same view is built once per request.
   */
  const getLedger = (
    view: Omit<Partial<LedgerScope>, "currency" | "end"> & { key?: string } = {},
  ): ScopedLedgerLines => {
    const scope = LEDGER_SCOPING.enabled
      ? { ...ledgerScope, ...view, keepKey: view.key ?? view.keepKey }
      : undefined;
    const load = () =>
      loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
        scope,
      );
    // Summed views are small: kept between requests while the books are unchanged (they don't
    // even read the invoices then). Not for a member who sees only some clients.
    if (!scope || !scope.fold || allowClient) return load();
    return booksCached(
      db,
      `ledger|${baseCurrency}|${ledgerScopeKey(scope)}`,
      load,
      (lines) => lines.length <= 5_000,
    );
  };
  const docLine = (d: EnrichedJournalDetail) =>
    Boolean(d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId);
  const inPeriod = (d: EnrichedJournalDetail) =>
    inRange(d.userEnteredDate, period.start, period.end);
  const startYearStart = fiscalYearStart(
    period.start,
    business.fiscalYearStartMonth,
    business.fiscalYearStartDay,
  );
  /** Revenue by Client reads the period's income lines: credit notes, and those on no document. */
  const revenueView = {
    key: "revenue",
    keep: (d: EnrichedJournalDetail) =>
      d.accountType === "income" && inPeriod(d) && (d.detailType === "credit-note" || !docLine(d)),
  };
  /** Reports as of a date only total each account (this fiscal year's income and expense apart). */
  const pointInTimeView = {
    key: "point-in-time",
    fold: "period" as const,
    breaks: [],
    byAccountOnly: true,
  };
  const getCreditRows = lazy(() =>
    db
      .select()
      .from(creditNotes)
      .all()
      .filter((cn) => cn.visibilityState !== 1),
  );
  /**
   * Overpayment and prepayment credits: cash received beyond an invoice's total or before there
   * was one, held as client credit (a liability, #68, #390). That cash isn't income until the
   * credit pays an invoice.
   */
  const getOverpaymentCreditIds = lazy(
    () =>
      new Set(
        getCreditRows()
          .filter((cn) => isOverpaymentCreditType(cn.creditType))
          .map((cn) => cn.sourceId),
      ),
  );
  const getPrepaymentCreditIds = lazy(
    () =>
      new Set(
        getCreditRows()
          .filter((cn) => isPrepaymentCreditType(cn.creditType))
          .map((cn) => cn.sourceId),
      ),
  );
  const getPrepaymentRule = lazy(() => loadPrepaymentRule(db));
  /**
   * Cash basis: does this payment count as money received for its invoice? A cash payment does.
   * A payment from an overpayment or prepayment credit does too: that cash was held as a liability
   * when it came in, and becomes income when it pays this invoice. A payment from a credit note
   * isn't cash. (A prepayment applied in a period closed before #390 keeps its old treatment.)
   */
  const paidInCash = (p: EnrichedPayment): boolean =>
    !p.fromCredit ||
    (p.creditNoteSourceId !== null &&
      (getOverpaymentCreditIds().has(p.creditNoteSourceId) ||
        (getPrepaymentCreditIds().has(p.creditNoteSourceId) && getPrepaymentRule()(p.date))));
  /**
   * Cash-basis refunds of sales credit notes (negative receipts) and each credit's total and net,
   * shared with the dashboard (src/server/repositories/income.ts, #213).
   */
  const getSalesCreditCash = lazy(() =>
    requestCached(db, `report-sales-credit-cash:${baseCurrency}`, () =>
      loadSalesCreditCash(db, baseCurrency),
    ),
  );
  const getCreditRefunds = () => getSalesCreditCash().refunds;
  /**
   * Cash-basis split of every payment into income and sales tax (#172), allocated in whole cents
   * over each invoice's payments in date order, up to the invoice's total: anything paid beyond it
   * is an overpayment (client credit), not income or tax. Payments from credit take their place in
   * the order (they settle part of the invoice); `paidInCash` says which ones the reports count.
   */
  const getInvoiceCash = lazy(() =>
    allocateInvoiceCash(
      new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i])),
      [
        ...getPayments().map((p) => ({
          id: p.sourceId,
          invoiceSourceId: p.invoiceSourceId,
          date: p.date,
          amount: receivedAmount(p),
          currencyCode: p.currencyCode,
        })),
        ...getPaymentRefundReceipts(),
        ...getCreditRefunds(),
      ],
      getSalesCreditCash().totals,
    ),
  );
  /** Projects the member may see, and the client of a time entry (its own, else its project's). */
  const getProjects = lazy(() => visible(db.select().from(projects).all()));
  const entryVisible = (() => {
    let projectClient: Map<string, string | null> | null = null;
    return (t: { clientSourceId: string | null; projectSourceId: string | null }): boolean => {
      if (!allowClient) return true;
      if (t.clientSourceId) return allowClient(t.clientSourceId);
      projectClient ??= new Map(
        db
          .select()
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.clientSourceId]),
      );
      return allowClient(t.projectSourceId ? (projectClient.get(t.projectSourceId) ?? null) : null);
    };
  })();

  switch (type) {
    case "profit-loss": {
      const compareMode = parseCompareMode(params.compare);
      if (compareMode) {
        const single = { ...params, compare: undefined, currency, method: accountingMethod };
        const current = runReport(db, "profit-loss", { ...single, ...period });
        const open = period.start <= OPEN_START || period.end >= OPEN_END;
        if (open) {
          return {
            ...current,
            footnotes: [
              ...(current.footnotes ?? []),
              "A period with no start or no end date can't be compared with an earlier period.",
            ],
          };
        }
        const prevPeriod = comparisonPeriod(period.start, period.end, compareMode);
        const previous = runReport(db, "profit-loss", { ...single, ...prevPeriod });
        const prevLabel = formatRangeHuman(prevPeriod.start, prevPeriod.end, locale).replace(
          /^For /,
          "",
        );
        const curLabel = formatRangeHuman(period.start, period.end, locale).replace(/^For /, "");
        const netCard = (r: Report) =>
          n(r.summaryCards?.find((c) => c.label.startsWith("Net Profit"))?.value);
        return {
          ...current,
          comparePeriod: { ...prevPeriod, mode: compareMode },
          subtitle: `${current.subtitle} · Compared with ${compareMode === "previous-year" ? "the previous year" : "the previous period"}`,
          columns: [
            { key: "label", label: "" },
            { key: "current", label: curLabel, num: true },
            { key: "previous", label: prevLabel, num: true },
            { key: "change", label: "Change", num: true },
            { key: "changePercent", label: "% Change", align: "right" },
          ],
          rows: mergeComparisonRows(current.rows, previous.rows),
          summaryCards: [
            ...(current.summaryCards ?? []),
            {
              label: "Net Profit Change",
              value: addMoney(netCard(current), -netCard(previous)),
              isMoney: true,
            },
          ],
          footnotes: [
            ...(current.footnotes ?? []),
            `Compared with ${prevLabel}${compareMode === "previous-year" ? " (the same dates a year earlier)" : " (the period of the same length just before)"}. % Change is the change as a share of the earlier period.`,
          ],
        };
      }
      const isCash = accountingMethod === "cash";
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      // Strictly filter by currencyCode === currency and visibilityState !== 1
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          inRange(i.createDate, period.start, period.end),
      );
      // A payment from a credit note is not cash received, so the cash basis leaves it out; one
      // from an overpayment credit counts (see paidInCash).
      const periodPayments = getPayments().filter(
        (p) =>
          p.visibilityState !== 1 &&
          paidInCash(p) &&
          p.currencyCode === currency &&
          inRange(p.date, period.start, period.end),
      );

      // Categories as they were on each expense's date: a locked period keeps its settings (#170).
      const categoriesAt = loadCategoriesAt(db);
      const periodExpenses = db
        .select({
          sourceId: expenses.sourceId,
          amount: expenses.amount,
          categorySourceId: expenses.categorySourceId,
          currencyCode: expenses.currencyCode,
          date: expenses.date,
          isCogs: expenses.isCogs,
          visibilityState: expenses.visibilityState,
        })
        .from(expenses)
        // The period, through the date index ("~" sorts after any time suffix on the end date).
        .where(sql`${expenses.date} >= ${period.start} and ${expenses.date} <= ${`${period.end}~`}`)
        .all()
        .filter(
          (e) =>
            e.visibilityState !== 1 &&
            (e.currencyCode || baseCurrency).toUpperCase() === currency &&
            inRange(e.date, period.start, period.end),
        );

      const expenseTaxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
      const costOf = (e: (typeof periodExpenses)[number]): number =>
        expenseCost(n(e.amount), expenseTaxMinor.get(e.sourceId) ?? 0, currency);
      const invoiceById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));

      // An expense is a cost of goods sold when it posts to a COGS account, as the ledger (and so
      // the Trial Balance) has it: a category mapped to Cost of Goods Sold, a COGS category on the
      // default account, or an expense marked COGS on its own.
      const accountFor = createAccountMapper(db, loadTaxRules(db, business.expenseTaxRecoverable));
      const isExpenseCogs = (e: (typeof periodExpenses)[number]): boolean => {
        const date = (e.date ?? "").slice(0, 10);
        const cat = e.categorySourceId ? categoriesAt(date).get(e.categorySourceId) : undefined;
        return isCogsLine(accountFor.expense(cat, Boolean(e.isCogs || cat?.isCogs), date));
      };

      const cogsExpenses = periodExpenses.filter((e) => isExpenseCogs(e));
      const opExpenses = periodExpenses.filter((e) => !isExpenseCogs(e));

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      const salesMonthly = makeSeries();
      const cogsMonthly = makeSeries();

      let totalSales = 0;
      if (isCash) {
        for (const p of periodPayments) {
          const amt = receiptIncome(
            getInvoiceCash().byEntry,
            p.sourceId,
            receivedAmount(p),
            currency,
          );
          totalSales = addMoney(totalSales, amt);
          const idx = bucketIndex(p.date);
          if (idx >= 0) salesMonthly[idx] = addMoney(salesMonthly[idx], amt);
        }
        // A refund of an online payment: income given back on the refund's date (#712).
        for (const r of getPaymentRefundReceipts()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          const amt = receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency);
          totalSales = addMoney(totalSales, amt);
          const idx = bucketIndex(r.date);
          if (idx >= 0) salesMonthly[idx] = addMoney(salesMonthly[idx], amt);
        }
      } else {
        for (const inv of periodInvoices) {
          const amt = invoiceIncome(inv);
          totalSales = addMoney(totalSales, amt);
          const idx = bucketIndex(inv.createDate);
          if (idx >= 0) salesMonthly[idx] = addMoney(salesMonthly[idx], amt);
        }
      }

      // Everything else that reaches an income or expense account in the ledger: credit
      // notes, other income, bills and manual journal entries. Invoice, payment and expense
      // lines are left out here because they are counted above from their own tables. This
      // keeps net profit equal to Current Year Earnings on the balance sheet.
      // Cash basis: bills count when paid (bill payments) and credit notes are not cash.
      type ExtraLine = {
        kind: "income" | "expense" | "cogs";
        group: string;
        child?: string;
        /** A bill line's expense category: it shows with the category's expenses (#204). */
        categorySourceId?: string | null;
        /** A Reconcile "Expense refund": with its category's expenses, or Uncategorized. */
        expenseRefund?: boolean;
        date: string;
        amount: number;
      };
      const extraLines: ExtraLine[] = [];
      // Only what the P&L reads from the ledger: income and expense lines not on an invoice, payment
      // or expense in the period, and the lines of every bill (a cash-basis payment shares over them).
      const ledgerLines = getLedger({
        key: "profit-loss",
        keep: (d) =>
          (d.detailType === "bill" && d.accountType === "expense") ||
          ((d.accountType === "income" || d.accountType === "expense") &&
            !docLine(d) &&
            inPeriod(d)),
      });
      /** Where a bill's cost goes, per line (P&L kind, group and category). */
      const billLineOf = (d: (typeof ledgerLines)[number]) => ({
        kind: (isCogsLine(d) ? "cogs" : "expense") as ExtraLine["kind"],
        group: d.subAccountName || d.accountName,
        categorySourceId: d.categorySourceId ?? null,
      });
      for (const d of ledgerLines) {
        if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
          continue;
        if (d.accountType !== "income" && d.accountType !== "expense") continue;
        if (d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId) continue;
        if (isCash && (d.detailType === "bill" || d.detailType === "credit-note")) continue;
        if (d.accountType === "income") {
          const isCredit = d.detailType === "credit-note";
          extraLines.push({
            kind: "income",
            group: isCredit ? "Credit Notes" : d.accountName,
            date: d.userEnteredDate,
            amount: addMoney(d.creditAmount, -d.debitAmount),
          });
        } else {
          const amount = addMoney(d.debitAmount, -d.creditAmount);
          if (d.detailType === "bill") {
            extraLines.push({ ...billLineOf(d), date: d.userEnteredDate, amount });
            continue;
          }
          if (d.detailType === "bank-transaction") {
            // A Reconcile "Expense refund" (#315): it lowers its category's expenses, or the one
            // Uncategorized Expenses row when no category was picked.
            extraLines.push({
              kind: isCogsLine(d) ? "cogs" : "expense",
              group: d.accountName,
              categorySourceId: d.categorySourceId ?? null,
              expenseRefund: true,
              date: d.userEnteredDate,
              amount,
            });
            continue;
          }
          extraLines.push({
            kind: isCogsLine(d) ? "cogs" : "expense",
            group: d.accountName,
            child:
              d.subAccountName && d.subAccountName !== d.accountName ? d.subAccountName : undefined,
            date: d.userEnteredDate,
            amount,
          });
        }
      }
      if (isCash) {
        // A bill's recoverable tax isn't a cost (#160): each payment counts its share of the
        // bill's cost before tax, allocated in whole cents over the bill's payments (#172).
        const billCash = allocateBillCash(
          db,
          loadTaxRules(db, business.expenseTaxRecoverable),
          baseCurrency,
        );
        // Each payment's cost is shared over the bill's lines like the bill's cost (#204).
        const billCostLinesById = new Map<string, Array<(typeof ledgerLines)[number]>>();
        for (const d of ledgerLines) {
          if (d.detailType !== "bill" || d.accountType !== "expense") continue;
          const list = billCostLinesById.get(d.entryId) ?? [];
          list.push(d);
          billCostLinesById.set(d.entryId, list);
        }
        for (const bp of db.select().from(billPayments).all()) {
          if (
            bp.visibilityState === 1 ||
            (bp.currencyCode || baseCurrency).toUpperCase() !== currency
          )
            continue;
          if (!inRange(bp.date, period.start, period.end)) continue;
          const step = billCash.byPayment.get(bp.sourceId);
          const date = (bp.date ?? "").slice(0, 10);
          // A payment that pays no bill (#257) is a Supplier Credit, not a cost: its step is all excess.
          const paidMinor = step ? step.netMinor : toMinor(n(bp.amount));
          if (paidMinor === 0) continue;
          const lines = bp.billSourceId ? billCostLinesById.get(`bill-${bp.billSourceId}`) : null;
          if (!lines?.length) {
            extraLines.push({
              kind: "expense",
              group: "Bills",
              date,
              amount: fromMinor(paidMinor),
            });
            continue;
          }
          const weights = lines.map((d) => toMinor(d.debitAmount) - toMinor(d.creditAmount));
          // Cumulative, like the payment's own share (cash-allocation.ts): each payment takes the
          // change in each line's share of the cost paid so far, so a bill paid in full puts
          // exactly each line's cost on the P&L, however many payments it took (QA round 3).
          const doc = billCash.byBill.get(bp.billSourceId!);
          const parts =
            step && doc && doc.grossMinor > 0
              ? (() => {
                  const net = Math.min(doc.grossMinor, Math.max(0, doc.netMinor));
                  const at = (pos: number) =>
                    splitMinor(cumulativeShareMinor(net, doc.grossMinor, pos), weights);
                  const before = at(step.beforeMinor);
                  return at(step.afterMinor).map((v, i) => v - before[i]);
                })()
              : splitMinor(paidMinor, weights);
          parts.forEach((minor, i) => {
            if (minor !== 0)
              extraLines.push({ ...billLineOf(lines[i]), date, amount: fromMinor(minor) });
          });
        }
      }

      const creditNotesMonthly = makeSeries();
      let totalCreditNotes = 0;
      const otherIncomeGroups = new Map<string, { monthly: number[]; total: number }>();
      for (const x of extraLines.filter((l) => l.kind === "income")) {
        const idx = bucketIndex(x.date);
        if (x.group === "Credit Notes") {
          totalCreditNotes = addMoney(totalCreditNotes, x.amount);
          if (idx >= 0) creditNotesMonthly[idx] = addMoney(creditNotesMonthly[idx], x.amount);
        } else {
          const g = otherIncomeGroups.get(x.group) ?? { monthly: makeSeries(), total: 0 };
          g.total = addMoney(g.total, x.amount);
          if (idx >= 0) g.monthly[idx] = addMoney(g.monthly[idx], x.amount);
          otherIncomeGroups.set(x.group, g);
        }
      }
      // Cash basis: money paid back to a client from a credit note (a refund) is income given back,
      // counted when paid: its share of the credit's pre-tax amount, as the credit note already
      // reversed its sales tax (#213). A refund of an overpayment credit only settles the Client Credits
      // liability, as it does on the accrual basis, so it isn't income.
      const refundsMonthly = makeSeries();
      let totalRefunds = 0;
      if (isCash) {
        for (const r of getCreditRefunds()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          const amt = receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency);
          totalRefunds = addMoney(totalRefunds, amt);
          const idx = bucketIndex(r.date);
          if (idx >= 0) refundsMonthly[idx] = addMoney(refundsMonthly[idx], amt);
        }
      }

      const salesOnlyMonthly = [...salesMonthly];
      const invoiceTotal = totalSales;
      totalSales = addMoney(totalSales, totalCreditNotes, totalRefunds);
      for (let i = 0; i < colCount; i++)
        salesOnlyMonthly[i] = addMoney(
          salesOnlyMonthly[i],
          creditNotesMonthly[i],
          refundsMonthly[i],
        );
      const incomeMonthly = [...salesOnlyMonthly];
      let totalIncome = totalSales;
      for (const g of otherIncomeGroups.values()) {
        totalIncome = addMoney(totalIncome, g.total);
        for (let i = 0; i < colCount; i++)
          incomeMonthly[i] = addMoney(incomeMonthly[i], g.monthly[i]);
      }

      let totalCogs = 0;
      for (const e of cogsExpenses) {
        const amt = costOf(e);
        totalCogs = addMoney(totalCogs, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], amt);
      }
      for (const x of extraLines.filter((l) => l.kind === "cogs")) {
        totalCogs = addMoney(totalCogs, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], x.amount);
      }

      const grossProfitMonthly = incomeMonthly.map((inc, i) => addMoney(inc, -cogsMonthly[i]));
      const totalGrossProfit = addMoney(totalIncome, -totalCogs);

      const fmtMarginPct = (inc: number, cogs: number): string => {
        if (inc <= 0) return "0%";
        const pct = Math.round(((inc - cogs) / inc) * 100);
        return `${pct}%`;
      };
      const grossMarginMonthly = incomeMonthly.map((inc, i) => fmtMarginPct(inc, cogsMonthly[i]));
      const totalGrossMargin = fmtMarginPct(totalIncome, totalCogs);

      // Build hierarchical Expense Categories
      type CatNode = {
        id: string;
        name: string;
        monthly: number[];
        total: number;
        children: Map<string, { id: string; name: string; monthly: number[]; total: number }>;
      };
      const parentGroups = new Map<string, CatNode>();
      const expMonthlyTotal = makeSeries();
      let totalExpenses = 0;

      /** Adds an amount to an expense category's row (under its parent category). */
      const addToCategory = (
        cat: CategorySetting | undefined,
        catById: Map<string, CategorySetting>,
        amt: number,
        idx: number,
      ) => {
        const parentCat =
          cat?.parentSourceId && catById.has(cat.parentSourceId)
            ? catById.get(cat.parentSourceId)!
            : cat;
        // An expense with no category and one in a category named "Uncategorized Expenses" (FreshBooks
        // has one, so imports bring it in) share one row, like the Expense Report (#315).
        // The "Uncategorized" category bank imports create and a Reconcile expense refund with no
        // category join that row too: one Uncategorized line.
        const uncategorized = !parentCat || isUncategorizedName(parentCat.category);
        const parentId = uncategorized ? "uncategorized" : parentCat.sourceId;
        const parentName = uncategorized
          ? UNCATEGORIZED_LABEL
          : (parentCat.category ?? UNCATEGORIZED_LABEL);

        let group = parentGroups.get(parentId);
        if (!group) {
          group = {
            id: parentId,
            name: parentName,
            monthly: makeSeries(),
            total: 0,
            children: new Map(),
          };
          parentGroups.set(parentId, group);
        }
        group.total = addMoney(group.total, amt);
        if (idx >= 0) group.monthly[idx] = addMoney(group.monthly[idx], amt);

        if (cat && parentCat && cat.sourceId !== parentCat.sourceId) {
          let child = group.children.get(cat.sourceId);
          if (!child) {
            child = {
              id: cat.sourceId,
              name: cat.category ?? "Subcategory",
              monthly: makeSeries(),
              total: 0,
            };
            group.children.set(cat.sourceId, child);
          }
          child.total = addMoney(child.total, amt);
          if (idx >= 0) child.monthly[idx] = addMoney(child.monthly[idx], amt);
        }
      };

      for (const e of opExpenses) {
        const amt = costOf(e);
        totalExpenses = addMoney(totalExpenses, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], amt);
        const catById = categoriesAt(e.date);
        addToCategory(
          e.categorySourceId ? catById.get(e.categorySourceId) : undefined,
          catById,
          amt,
          idx,
        );
      }

      for (const x of extraLines.filter((l) => l.kind === "expense")) {
        totalExpenses = addMoney(totalExpenses, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], x.amount);
        // A bill line in an expense category shows with that category's expenses (#204).
        const catById = x.categorySourceId ? categoriesAt(x.date) : null;
        const cat = catById && x.categorySourceId ? catById.get(x.categorySourceId) : undefined;
        if (catById && cat) {
          addToCategory(cat, catById, x.amount, idx);
          continue;
        }
        if (x.expenseRefund) {
          addToCategory(undefined, new Map(), x.amount, idx);
          continue;
        }
        const parentId = `ledger:${x.group}`;
        let group = parentGroups.get(parentId);
        if (!group) {
          group = {
            id: parentId,
            name: x.group,
            monthly: makeSeries(),
            total: 0,
            children: new Map(),
          };
          parentGroups.set(parentId, group);
        }
        group.total = addMoney(group.total, x.amount);
        if (idx >= 0) group.monthly[idx] = addMoney(group.monthly[idx], x.amount);
        if (x.child) {
          let child = group.children.get(x.child);
          if (!child) {
            child = { id: x.child, name: x.child, monthly: makeSeries(), total: 0 };
            group.children.set(x.child, child);
          }
          child.total = addMoney(child.total, x.amount);
          if (idx >= 0) child.monthly[idx] = addMoney(child.monthly[idx], x.amount);
        }
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];

      const expRows: ReportRow[] = [];
      const sortedParents = Array.from(parentGroups.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
      );

      if (sortedParents.length === 0) {
        expRows.push({
          label: "Expenses",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      } else {
        for (const pGroup of sortedParents) {
          expRows.push({
            label: pGroup.name,
            cells: cellsFor(pGroup.monthly, pGroup.total),
            kind: "line",
            indent: true,
            indentLevel: 1,
            clickable: pGroup.children.size === 0,
          });
          const childrenSorted = Array.from(pGroup.children.values()).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
          for (const ch of childrenSorted) {
            expRows.push({
              label: ch.name,
              cells: cellsFor(ch.monthly, ch.total),
              kind: "line",
              indent: true,
              indentLevel: 2,
              clickable: true,
            });
          }
        }
      }

      const netProfitMonthly = grossProfitMonthly.map((gp, i) => addMoney(gp, -expMonthlyTotal[i]));
      const totalNetProfit = addMoney(totalGrossProfit, -totalExpenses);

      const columns: ReportColumn[] = [
        { key: "label", label: "" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "total", label: "Total", num: true },
      ];

      const sectionBlankCells: Array<string | number> = new Array(columns.length - 1).fill("");

      const rows: ReportRow[] = [
        {
          label: isCash ? "Income (Collected)*" : "Income (Billed)*",
          cells: sectionBlankCells,
          kind: "section",
        },
        {
          label: "Sales",
          cells: cellsFor(salesOnlyMonthly, totalSales),
          kind: "line",
          indent: true,
          indentLevel: 1,
        },
        {
          label: isCash ? "Payments" : "Invoice",
          cells: cellsFor(salesMonthly, invoiceTotal),
          kind: "line",
          indent: true,
          indentLevel: 2,
          clickable: true,
          href: isCash ? "/payments" : "/invoices",
        },
        ...(totalCreditNotes !== 0
          ? [
              {
                label: "Credit Notes",
                cells: cellsFor(creditNotesMonthly, totalCreditNotes),
                kind: "line" as const,
                indent: true,
                indentLevel: 2 as const,
              },
            ]
          : []),
        ...(totalRefunds !== 0
          ? [
              {
                label: "Credit Refunds",
                cells: cellsFor(refundsMonthly, totalRefunds),
                kind: "line" as const,
                indent: true,
                indentLevel: 2 as const,
              },
            ]
          : []),
        ...Array.from(otherIncomeGroups.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([label, g]) => ({
            label,
            cells: cellsFor(g.monthly, g.total),
            kind: "line" as const,
            indent: true,
            indentLevel: 1 as const,
          })),
        {
          label: "Total Income",
          cells: cellsFor(incomeMonthly, totalIncome),
          kind: "subtotal",
        },
        {
          label: "Cost of Goods Sold",
          cells: cellsFor(cogsMonthly, totalCogs),
          kind: "line",
          indent: true,
          indentLevel: 1,
          icon: "cogs",
        },
        {
          label: "Gross Profit",
          cells: cellsFor(grossProfitMonthly, totalGrossProfit),
          kind: "subtotal",
        },
        {
          label: "Gross Margin",
          cells: monthBuckets ? [...grossMarginMonthly, totalGrossMargin] : [totalGrossMargin],
          kind: "subtotal",
          badgeCells: true,
        },
        {
          label: "Less Expenses",
          cells: sectionBlankCells,
          kind: "section",
        },
        ...expRows,
        {
          label: "Total Expenses",
          cells: cellsFor(expMonthlyTotal, totalExpenses),
          kind: "subtotal",
        },
        {
          label: `Net Profit (${currency})`,
          cells: cellsFor(netProfitMonthly, totalNetProfit),
          kind: "total",
          currencySuffix: true,
        },
      ];

      return {
        ...base,
        title: "Profit and Loss",
        subtitle: isCash ? `Payments Collected (${currency})` : `Income Billed (${currency})`,
        columns,
        rows,
        summaryCards: [
          { label: "Total Income", value: totalIncome, isMoney: true },
          { label: "Cost of Goods Sold", value: totalCogs, isMoney: true },
          { label: "Total Expenses", value: totalExpenses, isMoney: true },
          { label: `Net Profit (${currency})`, value: totalNetProfit, isMoney: true },
        ],
        footnotes: [
          isCash
            ? "*Income is counted when a payment is received (cash basis). Amounts exclude the sales tax share of each payment."
            : "*Income is counted when an invoice is issued (accrual basis). Amounts exclude sales tax.",
          "Expenses exclude recoverable sales tax recorded on them; tax that isn't recoverable is part of their cost.",
          isCash
            ? "Also includes other income, bills when paid, and manual journal entries to income and expense accounts."
            : "Also includes credit notes, other income, bills, and manual journal entries to income and expense accounts, so net profit matches Current Year Earnings on the Balance Sheet.",
        ],
      };
    }

    case "tax-summary": {
      const allTaxes = db.select().from(taxes).all();
      const taxByName = new Map(allTaxes.map((t) => [(t.name ?? "").trim(), t]));

      // Accrual: invoices issued in the period, full tax. Cash: invoices with cash received or
      // refunded in the period, each receipt carrying its allocated share of the invoice's tax
      // (#172), the same split as the cash Profit and Loss. Payments made from a credit aren't cash.
      const isCashTax = accountingMethod === "cash";
      const invoiceCash = isCashTax ? getInvoiceCash() : null;
      const notCashIds = new Set(
        getPayments()
          .filter((p) => !paidInCash(p))
          .map((p) => p.sourceId),
      );
      const cashCurrencyById = new Map<string, string>([
        ...getPayments().map((p): [string, string] => [p.sourceId, p.currencyCode]),
        ...getPaymentRefundReceipts().map((r): [string, string] => [r.id, r.currencyCode]),
        ...getCreditRefunds().map((r): [string, string] => [r.id, r.currencyCode]),
      ]);
      /** An invoice's cash receipts in the period, with their allocation. */
      const cashStepsInPeriod = (invoiceId: string) =>
        (invoiceCash?.byInvoice.get(invoiceId)?.steps ?? []).filter(
          (st) =>
            !notCashIds.has(st.id) &&
            cashCurrencyById.get(st.id) === currency &&
            inRange(st.date, period.start, period.end),
        );
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          (isCashTax
            ? cashStepsInPeriod(i.sourceId).length > 0
            : inRange(i.createDate, period.start, period.end)),
      );
      const validInvIds = new Set(periodInvoices.map((i) => i.sourceId));
      const invoicedInPeriod = isCashTax
        ? fromMinor(
            periodInvoices.reduce(
              (sum, i) =>
                sum + cashStepsInPeriod(i.sourceId).reduce((s2, st) => s2 + st.allocatedMinor, 0),
              0,
            ),
          )
        : sumMoney(periodInvoices.map((i) => i.amount));
      // Total Invoiced covers the documents Taxable Invoiced does (#378): other income (cash, on its
      // date, either basis) adds, and a sales credit note takes off, on its date (accrual) or as it
      // is refunded (cash), the same as its tax.
      const otherIncomeInPeriod = sumMoney(
        visible(db.select().from(otherIncomes).all())
          .filter(
            (oi) =>
              oi.visibilityState !== 1 &&
              (oi.currencyCode || baseCurrency).toUpperCase() === currency &&
              inRange(oi.date, period.start, period.end),
          )
          .map((oi) => n(oi.amount)),
      );
      const salesCreditsInPeriod = isCashTax
        ? sumMoney(
            getCreditRefunds()
              .filter(
                (r) => r.currencyCode === currency && inRange(r.date, period.start, period.end),
              )
              .map((r) => r.amount),
          )
        : -sumMoney(
            visible(getCreditRows())
              .filter(
                (cn) =>
                  isSalesCreditNote(cn, getPrepaymentRule()) &&
                  (cn.currencyCode || baseCurrency).toUpperCase() === currency &&
                  inRange(cn.date, period.start, period.end),
              )
              .map((cn) => n(cn.amount)),
          );
      const totalInvoiced = addMoney(invoicedInPeriod, otherIncomeInPeriod, salesCreditsInPeriod);

      type TaxBucket = {
        name: string;
        number: string | null;
        rate: string;
        /** Taxable sales (less credits), tax billed (less credits) and recoverable tax paid, minor units. */
        taxableMinor: number;
        billedMinor: number;
        paidMinor: number;
        /** Tax payments (remittances) for the period, net of refunds, in minor units. */
        remittedMinor: number;
      };
      const buckets = new Map<string, TaxBucket>();

      const ensureBucket = (rawName: string, fallbackRate?: string | null): TaxBucket => {
        const cleanName = rawName.trim();
        let b = buckets.get(cleanName);
        if (!b) {
          const def = taxByName.get(cleanName);
          b = {
            name: cleanName,
            number: def?.number ?? null,
            rate: fallbackRate || def?.amount || "0",
            taxableMinor: 0,
            billedMinor: 0,
            paidMinor: 0,
            remittedMinor: 0,
          };
          buckets.set(cleanName, b);
        } else if (!b.rate && fallbackRate) {
          b.rate = fallbackRate;
        }
        return b;
      };

      // Seed every tax the business has configured (registration numbers come from each tax row)
      for (const t of allTaxes) {
        if (t.name) {
          ensureBucket(t.name, t.amount);
        }
      }

      // Tax charged, credited and recoverable tax paid: the same tax lines the ledger posts to
      // Sales Taxes Payable (src/server/repositories/tax-lines.ts), so Net Tax Owing matches it.
      // On the cash basis an invoice's tax counts in the share of it paid in the period; credit
      // notes, other income and expenses count on their date. A vendor bill's tax counts on its
      // issue date (accrual) or as its payments in the period are made (cash, #160, #172).
      const billCash = isCashTax
        ? allocateBillCash(db, loadTaxRules(db, business.expenseTaxRecoverable), baseCurrency)
        : null;
      const billPaymentIds = new Set<string>();
      if (billCash) {
        for (const bp of db.select().from(billPayments).all()) {
          if ((bp.currencyCode || baseCurrency).toUpperCase() === currency)
            billPaymentIds.add(bp.sourceId);
        }
      }
      const taxLines = loadTaxLines(db, {
        baseCurrency,
        invoices: getInvoiceData().invoices,
        invoiceLines: getInvoiceData().lines,
        rules: loadTaxRules(db, business.expenseTaxRecoverable),
      });
      // Taxable sales in total: each taxed line once, even with two taxes on it (each tax's row
      // shows the line's full amount, as FreshBooks does).
      let totalTaxableMinor = 0;
      const countedTaxable = new Set<string>();
      const addTaxLine = (
        tl: TaxLine,
        owedMinor: number,
        salesShare: (base: number) => number = (base) => base,
        stepId = "",
      ): void => {
        const b = ensureBucket(tl.taxName, tl.rate);
        if (tl.source === "expense" || tl.source === "bill") {
          b.paidMinor -= owedMinor;
        } else {
          const taxableMinor = salesShare(tl.taxableMinor);
          b.billedMinor += owedMinor;
          b.taxableMinor += taxableMinor;
          const key = `${tl.lineKey}|${stepId}`;
          if (!countedTaxable.has(key)) {
            countedTaxable.add(key);
            totalTaxableMinor += taxableMinor;
          }
        }
      };
      /** Cash basis: a document's tax lines, split over its payments in the period. */
      const cashTaxLines = new Map<string, TaxLine[]>();
      for (const tl of taxLines) {
        if (tl.currencyCode !== currency) continue;
        if (tl.source === "invoice") {
          if (!validInvIds.has(tl.sourceId)) continue;
          if (isCashTax) {
            const key = `invoice:${tl.sourceId}`;
            cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
            continue;
          }
        } else if (tl.source === "credit-note" && isCashTax) {
          // Cash basis: a credit note's tax is given back as it is refunded (its share of each
          // refund in the period), as the cash P&L gives back the refund's pre-tax share (#213).
          // A credit applied to an invoice isn't cash, like the payment it makes.
          const key = `credit:${tl.sourceId}`;
          cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
          continue;
        } else if (tl.source === "bill" && billCash) {
          const key = `bill:${tl.sourceId}`;
          cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
          continue;
        } else if (!inRange(tl.date, period.start, period.end)) continue;
        addTaxLine(tl, tl.owedMinor);
      }
      // Cash basis: each payment (or refund) in the period carries its allocated share of the
      // document's tax, split over its tax lines; the taxable amount follows the same shares.
      for (const [key, lines] of cashTaxLines) {
        const isBill = key.startsWith("bill:");
        const isCredit = key.startsWith("credit:");
        const id = key.slice(key.indexOf(":") + 1);
        const doc = isBill
          ? billCash?.byBill.get(id)
          : isCredit
            ? invoiceCash?.byCredit.get(id)
            : invoiceCash?.byInvoice.get(id);
        if (!doc) continue;
        const steps = isBill
          ? doc.steps.filter(
              (st) => billPaymentIds.has(st.id) && inRange(st.date, period.start, period.end),
            )
          : isCredit
            ? doc.steps.filter(
                (st) =>
                  cashCurrencyById.get(st.id) === currency &&
                  inRange(st.date, period.start, period.end),
              )
            : cashStepsInPeriod(id);
        if (isCredit) {
          // Refund steps are negative; the credit's tax lines are negative too. Allocate the
          // magnitudes, so each refund gives back its share of each tax (and of the taxable sales).
          for (const [stepIndex, st] of steps.entries()) {
            const owedParts = stepTaxPartsMinor(
              doc,
              st,
              lines.map((tl) => -tl.owedMinor),
            );
            lines.forEach((tl, i) =>
              addTaxLine(
                tl,
                owedParts[i],
                (base) => stepShareMinor(-base, doc.grossMinor, st),
                String(stepIndex),
              ),
            );
          }
          continue;
        }
        // Bill tax lines are negative (tax paid); allocate their magnitude.
        const sign = isBill ? -1 : 1;
        for (const [stepIndex, st] of steps.entries()) {
          const owedParts = stepTaxPartsMinor(
            doc,
            st,
            lines.map((tl) => sign * tl.owedMinor),
          );
          lines.forEach((tl, i) =>
            addTaxLine(
              tl,
              sign * owedParts[i],
              (base) => stepShareMinor(base, doc.grossMinor, st),
              String(stepIndex),
            ),
          );
        }
      }

      // Tax payments (remittances) and refunds dated in the period, as the ledger posts them (the
      // same rule as the Tax Payments report): a locked period's summary never changes when its tax
      // is paid later. The period a payment covers is noted below for information.
      const earlierPeriodPayments: string[] = [];
      for (const tp of taxPaymentsForPeriod(db, currency, period.start, period.end)) {
        const b = ensureBucket(tp.taxName);
        b.remittedMinor += tp.amountMinor;
        if (tp.periodEnd && tp.periodEnd < period.start)
          earlierPeriodPayments.push(
            `${tp.taxName} ${formatMinor(tp.amountMinor, currencyDecimals(currency))} on ${humanDate(tp.date, locale)} (for ${tp.periodStart ? humanDate(tp.periodStart, locale) : "…"} – ${humanDate(tp.periodEnd, locale)})`,
          );
      }
      const decimals = currencyDecimals(currency);
      const remitted = (minor: number) => Number(formatMinor(minor, decimals));

      // Sort: active taxes first, then taxes with a registration number, then the rest
      const allBuckets = Array.from(buckets.values()).sort((a, b) => {
        const aActive = a.billedMinor !== 0 || a.paidMinor !== 0 || a.remittedMinor !== 0 ? 1 : 0;
        const bActive = b.billedMinor !== 0 || b.paidMinor !== 0 || b.remittedMinor !== 0 ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aReg = a.number ? 1 : 0;
        const bReg = b.number ? 1 : 0;
        if (aReg !== bReg) return bReg - aReg;
        return a.name.localeCompare(b.name);
      });

      const rows: ReportRow[] = allBuckets.map((b) => {
        const netOwing = fromMinor(b.billedMinor - b.paidMinor);
        const label = b.number ? `${b.name} (#${b.number})` : b.name;
        const paid = remitted(b.remittedMinor);
        return {
          label,
          cells: [
            `${b.rate}%`,
            fromMinor(b.taxableMinor),
            fromMinor(b.billedMinor),
            fromMinor(b.paidMinor),
            netOwing,
            paid,
            addMoney(netOwing, -paid),
          ],
          kind: "line",
        };
      });

      const sumBuckets = (pick: (b: TaxBucket) => number) =>
        fromMinor(allBuckets.reduce((sum, b) => sum + pick(b), 0));
      const totTaxable = fromMinor(totalTaxableMinor);
      const totBilled = sumBuckets((b) => b.billedMinor);
      const totPaid = sumBuckets((b) => b.paidMinor);
      const totNet = addMoney(totBilled, -totPaid);
      const totRemitted = remitted(allBuckets.reduce((sum, b) => sum + b.remittedMinor, 0));
      const totBalance = addMoney(totNet, -totRemitted);

      rows.push({
        label: "Total Invoiced (Including Tax-Exempt)",
        cells: ["—", totalInvoiced, totBilled, totPaid, totNet, totRemitted, totBalance],
        kind: "subtotal",
      });
      rows.push({
        label: `Net Tax Owing (${currency})`,
        cells: ["", totTaxable, totBilled, totPaid, totNet, totRemitted, totBalance],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Sales Tax Summary",
        subtitle: `${accountingMethod === "cash" ? "Cash Based" : "Accrual (Invoice Based)"} (${currency})`,
        columns: [
          { key: "taxName", label: "Tax Name" },
          { key: "taxRate", label: "Tax Rate" },
          { key: "taxableInvoiced", label: "Taxable Invoiced", num: true },
          { key: "taxesBilled", label: "Taxes Billed (Sales)", num: true },
          { key: "taxesPaid", label: "Taxes Paid (Expenses)", num: true },
          { key: "netTaxOwing", label: "Net Tax Owing", num: true },
          { key: "taxPayments", label: "Tax Payments", num: true },
          { key: "balanceOwing", label: "Balance Owing", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Invoiced", value: totalInvoiced, isMoney: true },
          { label: "Taxes Billed (Sales)", value: totBilled, isMoney: true },
          { label: "Taxes Paid (Expenses)", value: totPaid, isMoney: true },
          { label: "Net Tax Owing", value: totNet, isMoney: true },
          { label: "Tax Payments", value: totRemitted, isMoney: true },
          { label: "Balance Owing", value: totBalance, isMoney: true },
        ],
        footnotes: [
          "Tax Payments are the sales tax you paid to (or got back from) the tax agency in these dates: payments recorded in Accounting → Tax Payments, counted on their payment date as in the ledger. Balance Owing is Net Tax Owing less those payments; a payment for an earlier period settles tax owed from that period.",
          ...(earlierPeriodPayments.length
            ? [`Paid in these dates for earlier periods: ${earlierPeriodPayments.join("; ")}.`]
            : []),
        ],
      };
    }

    case "tax-payments": {
      // Every sales tax payment (remittance) and refund for the period, by date, with a total per
      // tax, reconciled with the Sales Tax Summary for the same period, method and currency.
      const list = taxPaymentsForPeriod(db, currency, period.start, period.end).sort(
        (a, b) =>
          taxPaymentReportDate(a).localeCompare(taxPaymentReportDate(b)) ||
          a.date.localeCompare(b.date),
      );
      const decimals = currencyDecimals(currency);
      const amt = (minor: number) => Number(formatMinor(minor, decimals));
      const byTax = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = list.map((tp) => {
        byTax.set(tp.taxName, (byTax.get(tp.taxName) ?? 0) + tp.amountMinor);
        totalMinor += tp.amountMinor;
        return {
          label: tp.date,
          cells: [
            tp.taxName,
            tp.periodEnd ? `${tp.periodStart ?? "…"} – ${tp.periodEnd}` : "—",
            tp.reference || (tp.amountMinor < 0 ? "Refund" : "—"),
            tp.notes || "",
            amt(tp.amountMinor),
          ],
          kind: "line",
        };
      });
      if (rows.length === 0) {
        rows.push({
          label: "No tax payments for this period",
          cells: ["", "", "", "", 0],
          kind: "line",
        });
      }
      for (const [name, minor] of Array.from(byTax.entries()).sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        rows.push({
          label: `Total ${name}`,
          cells: ["", "", "", "", amt(minor)],
          kind: "subtotal",
        });
      }
      rows.push({
        label: `Total Tax Payments (${currency})`,
        cells: ["", "", "", "", amt(totalMinor)],
        kind: "total",
        currencySuffix: true,
      });
      const summary = runReport(db, "tax-summary", {
        start: period.start,
        end: period.end,
        currency,
        method: accountingMethod,
      });
      const owing = n(summary.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value);
      const paid = amt(totalMinor);
      return {
        ...base,
        title: "Tax Payments",
        subtitle: `Sales tax paid and refunded (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "tax", label: "Tax" },
          { key: "period", label: "Period Covered" },
          { key: "reference", label: "Reference" },
          { key: "notes", label: "Notes" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Net Tax Owing", value: owing, isMoney: true },
          { label: "Tax Payments", value: paid, isMoney: true },
          { label: "Balance Owing", value: addMoney(owing, -paid), isMoney: true },
        ],
        footnotes: [
          "Payments to the tax agency are positive, refunds from it negative. A payment counts in the period it covers (its period end), or on its payment date when no period is given.",
          `Net Tax Owing is the Sales Tax Summary for the same dates (${accountingMethod === "cash" ? "cash" : "accrual"} basis). Balance Owing is what is left to pay for the period.`,
        ],
      };
    }

    case "trial-balance": {
      const accounts = db.select().from(journalEntryAccounts).all();
      const subAccounts = db.select().from(journalEntrySubAccounts).all();
      const acctById = new Map(accounts.map((a) => [a.sourceId, a]));
      const subById = new Map(subAccounts.map((s) => [s.sourceId, s]));

      const details = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );

      type SubAgg = {
        accountNumber: string;
        accountName: string;
        subAccountNumber: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const groups = new Map<string, SubAgg>();

      for (const d of details) {
        const acct = d.accountSourceId ? acctById.get(d.accountSourceId) : undefined;
        const sub = d.subAccountSourceId ? subById.get(d.subAccountSourceId) : undefined;
        const acctNum = d.accountNumber || acct?.accountNumber || "";
        const acctName = d.accountName || acct?.accountName || acct?.name || "Account";
        const subNum = d.subAccountNumber || sub?.subAccountNumber || "";
        const subName = d.subAccountName || sub?.name || acctName;
        const acctType = d.accountType || acct?.accountType || "asset";

        const key = `${acctNum}:${subNum}:${subName}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            accountNumber: acctNum,
            accountName: acctName,
            subAccountNumber: subNum,
            subAccountName: subName,
            accountType: acctType,
            debit: 0,
            credit: 0,
          };
          groups.set(key, g);
        }
        g.debit = addMoney(g.debit, d.debitAmount);
        g.credit = addMoney(g.credit, d.creditAmount);
      }

      const sorted = Array.from(groups.values()).sort((a, b) => {
        const na = Number(a.accountNumber) || 0;
        const nb = Number(b.accountNumber) || 0;
        if (na !== nb) return na - nb;
        return (Number(a.subAccountNumber) || 0) - (Number(b.subAccountNumber) || 0);
      });

      const rows: ReportRow[] = [];
      let totalDebit = 0;
      let totalCredit = 0;

      for (const g of sorted) {
        const net = addMoney(g.debit, -g.credit);
        if (Math.abs(net) < 0.005) continue;
        const netDebit = net > 0 ? net : 0;
        const netCredit = net < 0 ? Math.abs(net) : 0;
        totalDebit = addMoney(totalDebit, netDebit);
        totalCredit = addMoney(totalCredit, netCredit);
        // The account number belongs to the account, not to the category or tax under it.
        const acctLabel = g.accountNumber ? `${g.accountName} (${g.accountNumber})` : g.accountName;
        const label =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${acctLabel} — ${g.subAccountName}${g.subAccountNumber ? ` (${[g.accountNumber, g.subAccountNumber].filter(Boolean).join("-")})` : ""}`
            : acctLabel;
        rows.push({
          label,
          cells: [g.accountType.toUpperCase(), netDebit, netCredit],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      if (rows.length === 0) {
        rows.push({
          label: `No ledger activity in ${currency} as of ${humanDate(period.end, locale)}`,
          cells: ["—", 0, 0],
          kind: "line",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", totalDebit, totalCredit],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Trial Balance",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "type", label: "Type" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: totalDebit, isMoney: true },
          { label: "Total Credits", value: totalCredit, isMoney: true },
          { label: "Active Accounts", value: Math.max(0, rows.length - 1) },
        ],
      };
    }

    case "account-balances": {
      // Per-account balances as of period.end, used by the Chart of Accounts page.
      // cells: [accountSourceId, subAccountSourceId, accountNumber, accountType, balance]
      const lines = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );
      type Agg = {
        accountSourceId: string;
        subAccountSourceId: string;
        name: string;
        number: string;
        type: string;
        minor: number;
      };
      const byKey = new Map<string, Agg>();
      const add = (key: string, init: Omit<Agg, "minor">, minor: number) => {
        const a = byKey.get(key) ?? { ...init, minor: 0 };
        a.minor += minor;
        byKey.set(key, a);
      };
      for (const d of lines) {
        const debitNormal = d.accountType === "asset" || d.accountType === "expense";
        const minor = debitNormal
          ? toMinor(d.debitAmount) - toMinor(d.creditAmount)
          : toMinor(d.creditAmount) - toMinor(d.debitAmount);
        const acctKey = d.accountSourceId
          ? `a:${d.accountSourceId}`
          : `n:${d.accountNumber}:${d.accountName}`;
        add(
          acctKey,
          {
            accountSourceId: d.accountSourceId ?? "",
            subAccountSourceId: "",
            name: d.accountName,
            number: d.accountNumber,
            type: d.accountType,
          },
          minor,
        );
        if (d.subAccountSourceId) {
          add(
            `s:${d.subAccountSourceId}`,
            {
              accountSourceId: d.accountSourceId ?? "",
              subAccountSourceId: d.subAccountSourceId,
              name: d.subAccountName,
              number: d.subAccountNumber,
              type: d.accountType,
            },
            minor,
          );
        }
      }
      const rows: ReportRow[] = Array.from(byKey.values())
        .sort((a, b) => a.number.localeCompare(b.number))
        .map((a) => ({
          label: a.name,
          cells: [a.accountSourceId, a.subAccountSourceId, a.number, a.type, fromMinor(a.minor)],
          kind: "line" as const,
        }));
      return {
        ...base,
        title: "Account Balances",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "accountSourceId", label: "Account ID" },
          { key: "subAccountSourceId", label: "Sub-account ID" },
          { key: "number", label: "Number" },
          { key: "type", label: "Type" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows,
      };
    }

    case "general-ledger": {
      // Drill-down from the Chart of Accounts: one account (with its sub-accounts), or one
      // sub-account as "sub:<id>" (account and sub-account ids are separate sequences).
      const accountFilter = params.account?.trim() || "";
      const subFilter = accountFilter.startsWith("sub:") ? accountFilter.slice(4) : "";
      const inAccount = (d: EnrichedJournalDetail) =>
        !accountFilter ||
        (subFilter ? d.subAccountSourceId === subFilter : d.accountSourceId === accountFilter);
      // The account's lines; past the line limit, summed by account (the balances stay exact).
      const allDetails = getLedger({
        key: `general-ledger:${accountFilter}`,
        keep: inAccount,
        breaks: [startYearStart, period.start],
        maxLines: REPORT_LIMITS.maxLines,
        statsFrom: period.start,
      });
      const details = allDetails.filter(
        (d) =>
          d.currencyCode === currency &&
          inRange(d.userEnteredDate, period.start, period.end) &&
          inAccount(d),
      );
      // Starting balances, as FreshBooks shows them: each account's balance the day before the
      // range starts, the same way the Trial Balance works it out. Balance sheet accounts carry
      // everything before; income and expense accounts start the fiscal year at zero, with earlier
      // years' net income in Retained Earnings. So a range's ending balance is the account's
      // balance on the end date.
      const openingLines = pointInTimeLines(
        allDetails.filter((d) => d.userEnteredDate && d.userEnteredDate < period.start),
        period.start,
        fiscalYearStart(period.start, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      ).filter(inAccount);

      type AcctLedger = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        openingDebit: number;
        openingCredit: number;
        entries: EnrichedJournalDetail[];
      };
      const byAcct = new Map<string, AcctLedger>();
      const groupFor = (d: EnrichedJournalDetail): AcctLedger => {
        // A real sub-account gets its own section; so does each category or tax under an account.
        const key = `${d.accountNumber}:${d.subAccountSourceId ?? ""}:${d.subAccountName}`;
        let group = byAcct.get(key);
        if (!group) {
          group = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            openingDebit: 0,
            openingCredit: 0,
            entries: [],
          };
          byAcct.set(key, group);
        }
        return group;
      };
      for (const d of openingLines) {
        const group = groupFor(d);
        group.openingDebit = addMoney(group.openingDebit, d.debitAmount);
        group.openingCredit = addMoney(group.openingCredit, d.creditAmount);
      }
      for (const d of details) groupFor(d).entries.push(d);

      const sortedGroups = Array.from(byAcct.values())
        .filter((g) => g.entries.length > 0 || Math.abs(g.openingDebit - g.openingCredit) >= 0.005)
        .sort((a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0));
      // Too many lines to show (years of a busy business's books): each account's starting and
      // ending balance and totals; one account (from the Chart of Accounts) or a shorter period
      // shows every line.
      const summaryOnly = allDetails.stats
        ? allDetails.stats.overflowed
        : !accountFilter && details.length > REPORT_LIMITS.maxLines;
      const lineCount = allDetails.stats?.count ?? details.length;

      const rows: ReportRow[] = [];
      let grandDebit = 0;
      let grandCredit = 0;

      for (const g of sortedGroups) {
        const headerTitle =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${g.accountNumber} · ${g.accountName} — ${g.subAccountName}`
            : `${g.accountNumber} · ${g.accountName}`;
        rows.push({
          label: headerTitle,
          cells: ["", "", "", ""],
          kind: "section",
        });

        const creditNormal =
          g.accountType === "liability" || g.accountType === "equity" || g.accountType === "income";
        const net = (debit: number, credit: number) =>
          creditNormal ? addMoney(credit, -debit) : addMoney(debit, -credit);
        let running = net(g.openingDebit, g.openingCredit);
        rows.push({
          label: period.start,
          cells: ["Starting Balance", "", "", running],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });

        g.entries.sort((a, b) => a.userEnteredDate.localeCompare(b.userEnteredDate));
        let subDebit = 0;
        let subCredit = 0;

        for (const e of g.entries) {
          const shown = shownSides(e.debitAmount, e.creditAmount);
          subDebit = addMoney(subDebit, shown.debit);
          subCredit = addMoney(subCredit, shown.credit);
          running = addMoney(running, net(e.debitAmount, e.creditAmount));
          if (summaryOnly) continue;

          const clientLabel = e.clientSourceId ? clientName(e.clientSourceId) : "";
          const descParts = [
            e.description || e.detailType.toUpperCase(),
            clientLabel && clientLabel !== "—" ? `(${clientLabel})` : "",
          ].filter(Boolean);

          rows.push({
            label: e.userEnteredDate,
            cells: [
              descParts.join(" "),
              shown.debit > 0 ? shown.debit : "",
              shown.credit > 0 ? shown.credit : "",
              running,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
          });
        }

        grandDebit = addMoney(grandDebit, subDebit);
        grandCredit = addMoney(grandCredit, subCredit);

        rows.push({
          label: `Total ${g.accountName} — ${g.subAccountName}`,
          cells: ["Ending Balance", subDebit, subCredit, running],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total General Ledger (${currency})`,
        cells: ["", grandDebit, grandCredit, addMoney(grandDebit, -grandCredit)],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "General Ledger",
        subtitle:
          accountFilter && sortedGroups[0]
            ? `${sortedGroups[0].accountNumber} · ${
                sortedGroups[0].subAccountName &&
                sortedGroups[0].subAccountName !== sortedGroups[0].accountName &&
                sortedGroups.every((g) => g.subAccountName === sortedGroups[0].subAccountName)
                  ? `${sortedGroups[0].accountName} — ${sortedGroups[0].subAccountName}`
                  : sortedGroups[0].accountName
              } (${currency})`
            : summaryOnly
              ? `Balances by account (${currency}): ${lineCount.toLocaleString("en-US")} lines, more than ${REPORT_LIMITS.maxLines.toLocaleString("en-US")}; pick a shorter period or one account to see each line`
              : `Complete Double-Entry Transaction Record (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "desc", label: "Transaction / Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
          { key: "balance", label: "Net Balance", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: grandDebit, isMoney: true },
          { label: "Total Credits", value: grandCredit, isMoney: true },
          { label: "Journal Lines", value: lineCount },
        ],
      };
    }

    case "balance-sheet": {
      const details = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );

      type SubBal = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const bySub = new Map<string, SubBal>();
      for (const d of details) {
        const key = `${d.accountNumber}:${d.subAccountName}`;
        let b = bySub.get(key);
        if (!b) {
          b = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            debit: 0,
            credit: 0,
          };
          bySub.set(key, b);
        }
        b.debit = addMoney(b.debit, d.debitAmount);
        b.credit = addMoney(b.credit, d.creditAmount);
      }

      const bsLabel = (x: SubBal): string => {
        const acctLabel = x.accountNumber ? `${x.accountName} (${x.accountNumber})` : x.accountName;
        return x.subAccountName && x.subAccountName !== x.accountName
          ? `${acctLabel} — ${x.subAccountName}`
          : acctLabel;
      };
      const allSubs = Array.from(bySub.values()).sort(
        (a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0),
      );

      const assetRows: ReportRow[] = [];
      let totalAssets = 0;
      for (const s of allSubs.filter((x) => x.accountType === "asset")) {
        const bal = addMoney(s.debit, -s.credit);
        if (Math.abs(bal) < 0.005) continue;
        totalAssets = addMoney(totalAssets, bal);
        assetRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const liabilityRows: ReportRow[] = [];
      let totalLiabilities = 0;
      for (const s of allSubs.filter((x) => x.accountType === "liability")) {
        const bal = addMoney(s.credit, -s.debit);
        if (Math.abs(bal) < 0.005) continue;
        totalLiabilities = addMoney(totalLiabilities, bal);
        liabilityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const equityRows: ReportRow[] = [];
      let totalEquity = 0;
      for (const s of allSubs.filter((x) => x.accountType === "equity")) {
        const bal = addMoney(s.credit, -s.debit);
        if (Math.abs(bal) < 0.005) continue;
        totalEquity = addMoney(totalEquity, bal);
        equityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const netIncome = sumMoney(
        allSubs.flatMap((x) =>
          x.accountType === "income"
            ? [x.credit, -x.debit]
            : x.accountType === "expense"
              ? [x.credit, -x.debit]
              : [],
        ),
      );
      totalEquity = addMoney(totalEquity, netIncome);
      equityRows.push({
        label: "Current Year Earnings",
        cells: [netIncome],
        kind: "line",
        indent: true,
        indentLevel: 1,
      });

      const totalLiabAndEquity = addMoney(totalLiabilities, totalEquity);

      return {
        ...base,
        title: "Balance Sheet",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows: [
          { label: "Assets", cells: [""], kind: "section" },
          ...assetRows,
          { label: "Total Assets", cells: [totalAssets], kind: "subtotal" },
          { label: "Liabilities", cells: [""], kind: "section" },
          ...liabilityRows,
          { label: "Total Liabilities", cells: [totalLiabilities], kind: "subtotal" },
          { label: "Equity", cells: [""], kind: "section" },
          ...equityRows,
          { label: "Total Equity", cells: [totalEquity], kind: "subtotal" },
          {
            label: `Total Liabilities & Equity (${currency})`,
            cells: [totalLiabAndEquity],
            kind: "total",
            currencySuffix: true,
          },
        ],
        summaryCards: [
          { label: "Total Assets", value: totalAssets, isMoney: true },
          { label: "Total Liabilities", value: totalLiabilities, isMoney: true },
          { label: "Total Equity", value: totalEquity, isMoney: true },
        ],
      };
    }

    case "journal-entry":
    case "manual-journal-entry": {
      // journal_entry_details is the single source of ledger lines. Manual journal
      // entry rows only supply header metadata (name/description) for grouping.
      const manualHeaders = new Map(
        db
          .select()
          .from(manualJournalEntries)
          .all()
          .filter((m) => m.visibilityState !== 1)
          .map((m) => [m.sourceId, m]),
      );

      const isShown = (d: EnrichedJournalDetail) =>
        type !== "manual-journal-entry" ||
        d.detailType === "manual" ||
        manualHeaders.has(d.entryId);
      // The period's lines, only about the newest REPORT_LIMITS.maxLines of them held (whole days):
      // the totals count every line.
      const view = getLedger({
        key: `journal-entry:${type}`,
        keep: (d) => inPeriod(d) && isShown(d),
        newest: REPORT_LIMITS.maxLines,
        statsFrom: period.start,
      });
      const details = view
        .filter(
          (d) =>
            d.currencyCode === currency && inRange(d.userEnteredDate, period.start, period.end),
        )
        .filter(isShown)
        .sort(
          (a, b) =>
            b.userEnteredDate.localeCompare(a.userEnteredDate) ||
            a.entryId.localeCompare(b.entryId) ||
            b.debitAmount - a.debitAmount,
        );

      const rows: ReportRow[] = [];
      let totalDebitMinor = 0;
      let totalCreditMinor = 0;
      let lastEntry: string | null = null;
      // Newest first, whole entries: past REPORT_LIMITS.maxLines only the totals count the rest.
      let shownLines = 0;
      let capped = false;

      for (const d of details) {
        if (!capped && d.entryId !== lastEntry && shownLines >= REPORT_LIMITS.maxLines)
          capped = true;
        const shown = shownSides(d.debitAmount, d.creditAmount);
        if (capped) {
          totalDebitMinor += mills(shown.debit);
          totalCreditMinor += mills(shown.credit);
          continue;
        }
        shownLines += 1;
        if (d.entryId !== lastEntry) {
          lastEntry = d.entryId;
          const header = manualHeaders.get(d.entryId);
          if (header) {
            rows.push({
              label: d.userEnteredDate,
              cells: [header.name || "Manual Journal Entry", "", header.description || "", "", ""],
              kind: "section",
            });
          }
        }
        totalDebitMinor += mills(shown.debit);
        totalCreditMinor += mills(shown.credit);
        rows.push({
          label: d.userEnteredDate,
          cells: [
            [d.accountNumber, d.subAccountNumber].filter(Boolean).join("-"),
            d.subAccountName && d.subAccountName !== d.accountName
              ? `${d.accountName}: ${d.subAccountName}`
              : d.accountName,
            d.description || d.detailType,
            shown.debit > 0 ? shown.debit : "",
            shown.credit > 0 ? shown.credit : "",
          ],
          kind: "line",
          indent: manualHeaders.has(d.entryId),
        });
      }

      // Thousandths, like the scoped ledger's stats.
      if (view.stats) {
        totalDebitMinor = view.stats.debitMinor;
        totalCreditMinor = view.stats.creditMinor;
      }
      const lineCount = view.stats?.count ?? details.length;
      rows.push({
        label: `Total (${currency})`,
        cells: ["", "", "", minorToAmount(totalDebitMinor, 3), minorToAmount(totalCreditMinor, 3)],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: type === "manual-journal-entry" ? "Manual Journal Entries" : "Journal Entry",
        subtitle:
          lineCount > shownLines
            ? `Journal Entries & Adjustments (${currency}): the latest ${shownLines.toLocaleString("en-US")} of ${lineCount.toLocaleString("en-US")} lines; pick a shorter period to see the rest`
            : `Journal Entries & Adjustments (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "code", label: "Account #" },
          { key: "account", label: "Account" },
          { key: "desc", label: "Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
      };
    }

    case "expense-report": {
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      const exps = visible(db.select().from(expenses).all()).filter(
        (e) =>
          e.visibilityState !== 1 &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(e.date, period.start, period.end),
      );
      const categoriesAt = loadCategoriesAt(db);

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      const byCat = new Map<string, { monthly: number[]; total: number }>();
      const monthlyTotals = makeSeries();
      let grandTotal = 0;

      for (const e of exps) {
        const amt = n(e.amount);
        grandTotal = addMoney(grandTotal, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);

        const c = e.categorySourceId ? categoriesAt(e.date).get(e.categorySourceId) : undefined;
        const label =
          !c || isUncategorizedName(c.category)
            ? UNCATEGORIZED_LABEL
            : (c.category ?? UNCATEGORIZED_LABEL);
        let entry = byCat.get(label);
        if (!entry) {
          entry = { monthly: makeSeries(), total: 0 };
          byCat.set(label, entry);
        }
        entry.total = addMoney(entry.total, amt);
        if (idx >= 0) entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];

      const rows: ReportRow[] = Array.from(byCat.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .map(([label, v]) => ({
          label,
          cells: cellsFor(v.monthly, v.total),
          kind: "line" as const,
          clickable: true,
        }));

      if (rows.length === 0) {
        rows.push({
          label: "No expenses recorded for this currency in the selected period",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
        });
      }

      rows.push({
        label: `Total Expenses (${currency})`,
        cells: cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
      });

      const columns: ReportColumn[] = [
        { key: "label", label: "Expense Category" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "amount", label: "Total", num: true },
      ];

      return {
        ...base,
        title: "Expense Report",
        subtitle: `Expenses by Category (${currency})`,
        columns,
        rows,
        footnotes: (() => {
          const taxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
          const tax = fromMinor(exps.reduce((acc, e) => acc + (taxMinor.get(e.sourceId) ?? 0), 0));
          const notes = [
            "Amounts are the full amount paid, including any sales tax recorded on the expense.",
          ];
          if (tax !== 0) {
            // In the currency's own decimals: whole yen for JPY (#660).
            const text = (v: number) => v.toFixed(currencyDecimals(currency));
            notes.push(
              `${text(tax)} ${currency} of that is recoverable sales tax. Profit and Loss and the dashboard's Spending count these expenses without it (${text(addMoney(grandTotal, -tax))} ${currency}).`,
            );
          }
          return notes;
        })(),
        summaryCards: [
          { label: "Total Expenses", value: grandTotal, isMoney: true },
          { label: "Expense Count", value: exps.length },
          { label: "Categories", value: byCat.size },
        ],
      };
    }

    case "revenue-by-client": {
      const isCash = accountingMethod === "cash";
      const monthBuckets = getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };
      const makeSeries = (): number[] => new Array(colCount).fill(0);

      const byClient = new Map<string, { name: string; monthly: number[]; total: number }>();
      const monthlyTotals = makeSeries();
      let grandTotal = 0;
      const add = (name: string, amt: number, date: string | null | undefined) => {
        let entry = byClient.get(name);
        if (!entry) {
          entry = { name, monthly: makeSeries(), total: 0 };
          byClient.set(name, entry);
        }
        entry.total = addMoney(entry.total, amt);
        grandTotal = addMoney(grandTotal, amt);
        const idx = bucketIndex(date);
        if (idx >= 0) {
          entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
          monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
        }
      };

      // Credit notes reduce a client's revenue as they reduce Sales on the P&L, so the total is
      // the P&L's income from sales: accrual, a credit note's pre-tax amount on its date; cash,
      // what is refunded from it (overpayment credits aren't revenue either way).
      if (isCash) {
        for (const r of getCreditRefunds()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          if (allowClient && !allowClient(r.clientSourceId)) continue;
          add(
            clientName(r.clientSourceId),
            receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency),
            r.date,
          );
        }
      } else {
        for (const d of getLedger(revenueView)) {
          if (d.detailType !== "credit-note" || d.accountType !== "income") continue;
          if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
            continue;
          if (allowClient && !allowClient(d.clientSourceId)) continue;
          add(
            clientName(d.clientSourceId),
            addMoney(d.creditAmount, -d.debitAmount),
            d.userEnteredDate,
          );
        }
      }

      if (isCash) {
        const periodPays = getPayments().filter(
          (p) =>
            p.visibilityState !== 1 &&
            paidInCash(p) &&
            p.currencyCode === currency &&
            inRange(p.date, period.start, period.end),
        );
        const invoiceById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));
        // A refund of an online payment takes the client's income back on its date (#712).
        for (const r of getPaymentRefundReceipts()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          if (allowClient && !allowClient(r.clientSourceId)) continue;
          add(
            clientName(r.clientSourceId, r.clientFallbackName),
            receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency),
            r.date,
          );
        }
        for (const p of periodPays) {
          const name = clientName(p.clientSourceId, p.clientFallbackName);
          const amt = receiptIncome(
            getInvoiceCash().byEntry,
            p.sourceId,
            receivedAmount(p),
            currency,
          );
          let entry = byClient.get(name);
          if (!entry) {
            entry = { name, monthly: makeSeries(), total: 0 };
            byClient.set(name, entry);
          }
          entry.total = addMoney(entry.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(p.date);
          if (idx >= 0) {
            entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      } else {
        const periodInvs = getInvoiceData().invoices.filter(
          (i) =>
            i.visibilityState !== 1 &&
            i.status !== "1" &&
            i.status !== "draft" &&
            i.currencyCode === currency &&
            inRange(i.createDate, period.start, period.end),
        );
        for (const inv of periodInvs) {
          const name = clientName(inv.clientSourceId, inv.clientFallbackName);
          let entry = byClient.get(name);
          if (!entry) {
            entry = { name, monthly: makeSeries(), total: 0 };
            byClient.set(name, entry);
          }
          const amt = invoiceIncome(inv);
          entry.total = addMoney(entry.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(inv.createDate);
          if (idx >= 0) {
            entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      }

      // Other income (and income journal entries) isn't billed to a client, but it is income on
      // the P&L on both bases: one row for it, so the total equals the P&L's Total Income (QA
      // round 3). A member who sees only some clients doesn't get the business-wide figure.
      // Other income assigned to a client (FreshBooks' "Assign to Client") is that client's.
      const otherIncome = { monthly: makeSeries(), total: 0 };
      {
        for (const d of getLedger(revenueView)) {
          if (d.accountType !== "income" || d.detailType === "credit-note") continue;
          if (d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId) continue;
          if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
            continue;
          const amt = addMoney(d.creditAmount, -d.debitAmount);
          if (d.detailType === "other-income" && d.clientSourceId) {
            if (!allowClient || allowClient(d.clientSourceId))
              add(clientName(d.clientSourceId), amt, d.userEnteredDate);
            continue;
          }
          if (allowClient) continue;
          otherIncome.total = addMoney(otherIncome.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(d.userEnteredDate);
          if (idx >= 0) {
            otherIncome.monthly[idx] = addMoney(otherIncome.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];

      const rows: ReportRow[] = Array.from(byClient.values())
        .sort((a, b) => b.total - a.total)
        .map((c) => ({
          label: c.name,
          cells: cellsFor(c.monthly, c.total),
          kind: "line" as const,
          clickable: true,
        }));

      if (otherIncome.total !== 0)
        rows.push({
          label: OTHER_INCOME_ROW,
          cells: cellsFor(otherIncome.monthly, otherIncome.total),
          kind: "line",
        });

      if (rows.length === 0) {
        rows.push({
          label: "No client revenue for this currency in the selected period",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
        });
      }

      rows.push({
        label: `Total Revenue (${currency})`,
        cells: cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
      });

      const columns: ReportColumn[] = [
        { key: "label", label: "Client" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "amount", label: "Total", num: true },
      ];

      return {
        ...base,
        title: "Revenue by Client",
        subtitle: `${isCash ? "Payments Collected" : "Revenue Billed"} (${currency})`,
        columns,
        rows,
        summaryCards: [
          { label: "Total Revenue", value: grandTotal, isMoney: true },
          { label: "Active Clients", value: byClient.size },
        ],
        ...(otherIncome.total !== 0
          ? {
              footnotes: [
                `${OTHER_INCOME_ROW} is income recorded under Other Income (or a journal entry) with no client assigned. It is included so the total equals Total Income on the Profit and Loss.`,
              ],
            }
          : {}),
      };
    }

    case "invoice-details": {
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            // Archived invoices still count; drafts and deleted ones don't (src/shared/receivables.ts).
            isReceivableInvoice(i) &&
            i.currencyCode === currency &&
            inRange(i.createDate, period.start, period.end),
        )
        .sort((a, b) => (b.createDate ?? "").localeCompare(a.createDate ?? ""));

      // Group invoices by client
      const byClient = new Map<string, EnrichedInvoice[]>();
      for (const i of invs) {
        const cname = clientName(i.clientSourceId, i.clientFallbackName);
        const list = byClient.get(cname) ?? [];
        list.push(i);
        byClient.set(cname, list);
      }

      const rows: ReportRow[] = [];
      let totAmount = 0;
      let totPaid = 0;
      let totOut = 0;

      for (const [cname, clientInvs] of byClient.entries()) {
        rows.push({
          label: cname,
          cells: ["", "", "", "", "", ""],
          kind: "section",
        });
        let cAmt = 0;
        let cPaid = 0;
        let cOut = 0;
        for (const i of clientInvs) {
          cAmt = addMoney(cAmt, i.amount);
          cPaid = addMoney(cPaid, i.paidAmount);
          cOut = addMoney(cOut, i.outstanding);
          rows.push({
            label: `#${i.invoiceNumber ?? i.sourceId}`,
            cells: [
              cname,
              i.createDate ?? "",
              (i.v3Status ?? i.status ?? "sent").toUpperCase(),
              i.amount,
              i.paidAmount,
              i.outstanding,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
            clickable: true,
            href: `/invoices/${i.sourceId}`,
          });
        }
        totAmount = addMoney(totAmount, cAmt);
        totPaid = addMoney(totPaid, cPaid);
        totOut = addMoney(totOut, cOut);
        rows.push({
          label: `Total ${cname}`,
          cells: [
            "",
            "",
            `${clientInvs.length} invoice${clientInvs.length === 1 ? "" : "s"}`,
            cAmt,
            cPaid,
            cOut,
          ],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", "", "", totAmount, totPaid, totOut],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Invoice Details",
        subtitle: `Billed Invoices Summary (${currency})`,
        columns: [
          { key: "num", label: "Invoice #" },
          { key: "client", label: "Client" },
          { key: "date", label: "Issue Date" },
          { key: "status", label: "Status" },
          { key: "amount", label: "Total", num: true },
          { key: "paid", label: "Paid", num: true },
          { key: "out", label: "Amount Due", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Invoiced", value: totAmount, isMoney: true },
          { label: "Total Paid", value: totPaid, isMoney: true },
          { label: "Total Outstanding", value: totOut, isMoney: true },
          { label: "Clients Billed", value: byClient.size },
        ],
      };
    }

    case "payments-collected": {
      // FreshBooks' "Payment For" filter: invoice payments, other income, or both (the default).
      const paymentFor =
        params.paymentFor === "invoice" || params.paymentFor === "other-income"
          ? params.paymentFor
          : "all";
      // Cash basis (#700): a refunded online payment (and the rounding or tip booked with it) shows
      // what was received on its own date, and each refund is money out on the day it was made, so
      // a refund never changes a past period's total. See ./report-refunds.ts.
      const refunds = loadReportRefunds(db);
      const received = (table: "payments" | "otherIncomes", sourceId: string, now: number) =>
        refunds.received.get(`${table}:${sourceId}`) ?? now;
      // Credit-note applications are recorded as payments but no money was received.
      const paymentCounts = (p: EnrichedPayment) =>
        p.visibilityState !== 1 && !p.fromCredit && p.currencyCode === currency;
      const allPays = paymentFor === "other-income" ? [] : getPayments().filter(paymentCounts);
      const pays = allPays.filter((p) => inRange(p.date, period.start, period.end));
      // Other income is money received too (#362): listed under its client, or its source.
      const allIncomes =
        paymentFor === "invoice"
          ? []
          : db
              .select()
              .from(otherIncomes)
              .all()
              .filter(
                (o) =>
                  o.visibilityState !== 1 &&
                  Boolean(o.date) &&
                  (o.currencyCode || baseCurrency).toUpperCase() === currency &&
                  (!allowClient || (o.clientSourceId !== null && allowClient(o.clientSourceId))),
              );
      const incomes = allIncomes.filter((o) => inRange(o.date, period.start, period.end));
      const payById = new Map(allPays.map((p) => [p.sourceId, p]));
      const incomeById = new Map(allIncomes.map((o) => [o.sourceId, o]));

      const paymentRow = (
        p: EnrichedPayment,
        date: string,
        method: string,
        note: string,
        amount: number,
      ) => ({
        label: date,
        cells: [
          clientName(p.clientSourceId, p.clientFallbackName),
          "Invoice",
          p.invoiceNumber ? `#${p.invoiceNumber}` : "—",
          method,
          note,
          amount,
        ],
        kind: "line" as const,
        clickable: true,
      });
      const incomeRow = (
        o: (typeof allIncomes)[number],
        date: string,
        method: string,
        note: string,
        amount: number,
      ) => ({
        label: date,
        cells: [
          o.clientSourceId ? clientName(o.clientSourceId) : o.sourceName || "Other Income",
          "Other Income",
          "—",
          method,
          note,
          amount,
        ],
        kind: "line" as const,
      });
      const incomeNote = (o: (typeof allIncomes)[number]) =>
        o.note || [o.sourceName, o.categoryName].filter(Boolean).join(" — ") || "—";

      const lines: Array<{ date: string; amount: number; row: ReportRow; refund?: boolean }> = [
        ...pays.map((p) => {
          const amount = received("payments", p.sourceId, p.amount);
          return {
            date: p.date,
            amount,
            row: paymentRow(p, p.date, p.type || "Payment", p.note || "—", amount),
          };
        }),
        ...incomes.map((o) => {
          const date = (o.date ?? "").slice(0, 10);
          const amount = received("otherIncomes", o.sourceId, n(o.amount));
          return {
            date,
            amount,
            row: incomeRow(o, date, o.paymentType || "Other", incomeNote(o), amount),
          };
        }),
        // Each refund on its own day, as money going out.
        ...refunds.lines.flatMap((r) => {
          if (!inRange(r.date, period.start, period.end)) return [];
          const amount = -r.amount;
          if (r.table === "payments") {
            const p = payById.get(r.sourceId);
            if (!p) return [];
            const note = `Refund of the ${p.date ? humanDate(p.date, locale) : ""} payment`;
            return [
              {
                date: r.date,
                amount,
                refund: true,
                row: paymentRow(p, r.date, "Refund", note, amount),
              },
            ];
          }
          const o = incomeById.get(r.sourceId);
          if (!o) return [];
          const note =
            `Refund of ${o.categoryName || "other income"} received ${o.date ? humanDate(o.date, locale) : ""}`.trim();
          return [
            {
              date: r.date,
              amount,
              refund: true,
              row: incomeRow(o, r.date, "Refund", note, amount),
            },
          ];
        }),
      ].sort((a, b) => b.date.localeCompare(a.date));

      const rows: ReportRow[] = lines.map((l) => l.row);
      const totalCollected = sumMoney(lines.map((l) => l.amount));
      const refundLines = lines.filter((l) => l.refund);

      rows.push({
        label: `Total Collected (${currency})`,
        cells: ["", "", "", "", "", totalCollected],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Payments Collected",
        subtitle:
          paymentFor === "invoice"
            ? `Invoice Payments Received (${currency})`
            : paymentFor === "other-income"
              ? `Other Income Received (${currency})`
              : `Payments Received (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "paymentFor", label: "Payment For" },
          { key: "invoice", label: "Invoice #" },
          { key: "method", label: "Method" },
          { key: "notes", label: "Description" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Collected", value: totalCollected, isMoney: true },
          // Payments received, not the refund lines.
          { label: "Payment Count", value: lines.filter((l) => !l.refund).length },
          ...(refundLines.length > 0
            ? [
                {
                  label: "Refunded",
                  value: sumMoney(refundLines.map((l) => -l.amount)),
                  isMoney: true,
                },
              ]
            : []),
        ],
      };
    }

    case "accounts-aging": {
      // Balance as of the report date: the invoice's total less only the payments made by then
      // (#212, reported by ApicVir). What was paid beyond the total by then is client credit, not a
      // negative receivable, and a later payment (or overpayment) can't change an earlier date, so
      // a past aging report matches Accounts Receivable on the balance sheet. Any difference
      // between today's stored balance and its payments (an imported balance) carries through.
      const paidMinor = new Map<string, { all: number; byEnd: number }>();
      for (const p of getPayments()) {
        if (p.visibilityState === 1 || !p.invoiceSourceId) continue;
        const m = paidMinor.get(p.invoiceSourceId) ?? { all: 0, byEnd: 0 };
        m.all += toMinor(p.amount);
        // What was received by then: a later refund doesn't change a past date (#712).
        if (!p.date || p.date.slice(0, 10) <= period.end) m.byEnd += toMinor(receivedAmount(p));
        paidMinor.set(p.invoiceSourceId, m);
      }
      for (const r of getPaymentRefundReceipts()) {
        if (!r.invoiceSourceId || r.date > period.end) continue;
        const m = paidMinor.get(r.invoiceSourceId);
        if (m) m.byEnd += toMinor(r.amount);
      }
      const outstandingAsOf = (i: EnrichedInvoice): number => {
        const totalMinor = toMinor(i.amount);
        const paid = paidMinor.get(i.sourceId) ?? { all: 0, byEnd: 0 };
        const adjustMinor = toMinor(i.outstanding) - Math.max(0, totalMinor - paid.all);
        return fromMinor(
          Math.max(0, Math.min(totalMinor, Math.max(0, totalMinor - paid.byEnd) + adjustMinor)),
        );
      };
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            // The dashboard's rule (src/shared/receivables.ts): issued, not deleted; archived counts.
            isReceivableInvoice(i) &&
            i.currencyCode === currency &&
            Boolean(i.createDate) &&
            (i.createDate ?? "").slice(0, 10) <= period.end,
        )
        .map((i) => ({ ...i, outstanding: outstandingAsOf(i) }))
        .filter((i) => i.outstanding > 0);

      const buckets = new Map<string, [number, number, number, number, number]>();
      for (const i of invs) {
        const key = clientName(i.clientSourceId, i.clientFallbackName);
        // Plain calendar-date difference: overdue days as of the report date.
        const days = daysOverdue(i, period.end);
        const b = buckets.get(key) ?? [0, 0, 0, 0, 0];
        const out = i.outstanding;
        if (days <= 0) b[0] = addMoney(b[0], out);
        else if (days <= 30) b[1] = addMoney(b[1], out);
        else if (days <= 60) b[2] = addMoney(b[2], out);
        else if (days <= 90) b[3] = addMoney(b[3], out);
        else b[4] = addMoney(b[4], out);
        buckets.set(key, b);
      }

      const rows: ReportRow[] = Array.from(buckets.entries())
        .map(([label, b]) => {
          const rowTot = sumMoney(b);
          return {
            label,
            cells: [...b, rowTot],
            kind: "line" as const,
            clickable: true,
          };
        })
        .sort((a, b) => n(b.cells[5]) - n(a.cells[5]));

      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [0, 0, 0, 0, 0, 0],
      );

      rows.push({
        label: `Total Accounts Receivable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Aging",
        subtitle: `Unpaid Invoices Aging as of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "cur", label: "Current", num: true },
          { key: "1", label: "1–30", num: true },
          { key: "2", label: "31–60", num: true },
          { key: "3", label: "61–90", num: true },
          { key: "4", label: "91+", num: true },
          { key: "tot", label: "Total", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Outstanding", value: totals[5], isMoney: true },
          { label: "1–30 Days", value: totals[1], isMoney: true },
          { label: "31–90 Days", value: addMoney(totals[2], totals[3]), isMoney: true },
          { label: "91+ Days Overdue", value: totals[4], isMoney: true },
        ],
      };
    }

    case "accounts-payable-aging": {
      const allVendors = db.select().from(billVendors).all();
      const vendorName = (id: string | null) =>
        allVendors.find((v) => v.sourceId === id)?.name || "Vendor";

      // As of the report date (#158): bills and payments dated after it don't count, the same way
      // Accounts Receivable Aging handles later payments, so this agrees with the trial balance.
      const buckets = new Map<string, [number, number, number, number, number]>();
      for (const { bill: b, outstandingMinor } of billsOutstandingAsOf(
        db,
        currency,
        baseCurrency,
        period.end,
      )) {
        const key = vendorName(b.vendorSourceId);
        const dueStr = b.dueDate || b.issueDate || period.end;
        // Plain calendar-date difference: overdue days as of the report date.
        const days = calendarDaysBetween(dueStr.slice(0, 10), period.end);
        const arr = buckets.get(key) ?? [0, 0, 0, 0, 0];
        const out = fromMinor(outstandingMinor);
        if (days <= 0) arr[0] = addMoney(arr[0], out);
        else if (days <= 30) arr[1] = addMoney(arr[1], out);
        else if (days <= 60) arr[2] = addMoney(arr[2], out);
        else if (days <= 90) arr[3] = addMoney(arr[3], out);
        else arr[4] = addMoney(arr[4], out);
        buckets.set(key, arr);
      }

      const rows: ReportRow[] = Array.from(buckets.entries()).map(([label, b]) => ({
        label,
        cells: [...b, sumMoney(b)],
        kind: "line",
      }));
      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [0, 0, 0, 0, 0, 0],
      );
      if (rows.length === 0) {
        rows.push({
          label: "No outstanding vendor bills for this currency",
          cells: [0, 0, 0, 0, 0, 0],
          kind: "line",
        });
      }
      rows.push({
        label: `Total Accounts Payable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Payable Aging",
        subtitle: `Unpaid Bills by Vendor as of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "vendor", label: "Vendor" },
          { key: "cur", label: "Current", num: true },
          { key: "1", label: "1–30", num: true },
          { key: "2", label: "31–60", num: true },
          { key: "3", label: "61–90", num: true },
          { key: "4", label: "91+", num: true },
          { key: "tot", label: "Total", num: true },
        ],
        rows,
        // The same cards as Accounts Aging (receivables).
        summaryCards: [
          { label: "Total Outstanding", value: totals[5], isMoney: true },
          { label: "1–30 Days", value: totals[1], isMoney: true },
          { label: "31–90 Days", value: addMoney(totals[2], totals[3]), isMoney: true },
          { label: "91+ Days Overdue", value: totals[4], isMoney: true },
        ],
      };
    }

    case "item-sales": {
      const validInvs = new Map(
        getInvoiceData()
          .invoices.filter(
            (i) =>
              i.visibilityState !== 1 &&
              i.status !== "1" &&
              i.status !== "draft" &&
              i.currencyCode === currency &&
              inRange(i.createDate, period.start, period.end),
          )
          .map((i) => [i.sourceId, i]),
      );

      const byItem = new Map<
        string,
        { qty: number; unitTotal: number; count: number; tax: number; amount: number }
      >();

      for (const l of getInvoiceData().lines) {
        if (!validInvs.has(l.invoiceSourceId)) continue;
        const key = (l.name || l.description || "General Item").trim();
        const cur = byItem.get(key) ?? { qty: 0, unitTotal: 0, count: 0, tax: 0, amount: 0 };
        cur.qty = round2(cur.qty + (l.quantity || 1));
        cur.unitTotal = addMoney(cur.unitTotal, l.unitCostAmount);
        cur.count += 1;
        cur.tax = addMoney(cur.tax, l.taxAmount1, l.taxAmount2);
        cur.amount = addMoney(cur.amount, l.discountedAmount);
        byItem.set(key, cur);
      }

      const sorted = Array.from(byItem.entries())
        .sort((a, b) => b[1].amount - a[1].amount)
        .slice(0, 200);

      const rows: ReportRow[] = sorted.map(([label, v]) => {
        const avgPrice = v.qty > 0 ? roundAmount(v.amount / v.qty) : v.unitTotal;
        return {
          label,
          cells: [v.qty, avgPrice, v.tax, v.amount],
          kind: "line",
          clickable: true,
        };
      });

      const totQty = sumMoney(sorted.map(([, v]) => v.qty));
      const totTax = sumMoney(sorted.map(([, v]) => v.tax));
      const totAmt = sumMoney(sorted.map(([, v]) => v.amount));

      rows.push({
        label: `Total Item Sales (${currency})`,
        cells: [totQty, "", totTax, totAmt],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Item Sales",
        subtitle: `Sales Breakdown by Line Item (${currency})`,
        columns: [
          { key: "item", label: "Item / Line Name" },
          { key: "qty", label: "Qty Sold" },
          { key: "avg", label: "Avg Price", num: true },
          { key: "tax", label: "Taxes", num: true },
          { key: "amount", label: "Total Revenue", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Revenue", value: totAmt, isMoney: true },
          { label: "Total Units Sold", value: totQty },
          { label: "Distinct Items", value: byItem.size },
        ],
      };
    }

    case "cash-flow": {
      // Built from the ledger's cash and bank accounts, so it includes manual journal
      // entries to cash and its closing balance matches Cash on the balance sheet.
      // Cash accounts only, summed per month (the report totals money in and out by month). Money
      // moved between two of them (Cash to Checking) is neither in nor out.
      const cashLines = getLedger({
        key: "cash",
        keep: (d) => isCashLine(d) && d.detailType !== CASH_MOVE,
        fold: "month",
        byAccountOnly: true,
        breaks: [period.start],
      }).filter((d) => d.currencyCode === currency && Boolean(d.userEnteredDate) && isCashLine(d));
      let openingMinor = 0;
      let inMinor = 0;
      let outMinor = 0;
      const months = new Map<string, { inMinor: number; outMinor: number }>();
      const monthBuckets = getMonthBuckets(period.start, period.end);
      if (monthBuckets) {
        for (const b of monthBuckets) months.set(b.key, { inMinor: 0, outMinor: 0 });
      }
      for (const d of cashLines) {
        const net = toMinor(d.debitAmount) - toMinor(d.creditAmount);
        if (d.userEnteredDate < period.start) {
          openingMinor += net;
          continue;
        }
        if (d.userEnteredDate > period.end) continue;
        const day = d.userEnteredDate.slice(0, 10);
        const k =
          monthBuckets?.find((bk) => day >= bk.start && day <= bk.end)?.key ?? day.slice(0, 7);
        const m = months.get(k) ?? { inMinor: 0, outMinor: 0 };
        // Money in and money out are shown separately, even within one entry.
        m.inMinor += toMinor(d.debitAmount);
        m.outMinor += toMinor(d.creditAmount);
        inMinor += toMinor(d.debitAmount);
        outMinor += toMinor(d.creditAmount);
        months.set(k, m);
      }

      const opening = fromMinor(openingMinor);
      let runningMinor = openingMinor;
      const rows: ReportRow[] = [
        { label: "Opening Cash Balance", cells: ["", "", "", opening], kind: "subtotal" },
        ...Array.from(months.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([m, v]): ReportRow => {
            const netMinor = v.inMinor - v.outMinor;
            runningMinor += netMinor;
            return {
              label: m,
              cells: [
                fromMinor(v.inMinor),
                fromMinor(v.outMinor),
                fromMinor(netMinor),
                fromMinor(runningMinor),
              ],
              kind: "line",
            };
          }),
      ];

      const tin = fromMinor(inMinor);
      const tout = fromMinor(outMinor);
      const tnet = fromMinor(inMinor - outMinor);
      const closing = fromMinor(openingMinor + inMinor - outMinor);

      rows.push({
        label: `Total Net Cash Flow (${currency})`,
        cells: [tin, tout, tnet, closing],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Cash Flow",
        subtitle: `Cash Inflows & Outflows (${currency})`,
        columns: [
          { key: "month", label: "Month" },
          { key: "in", label: "Cash In", num: true },
          { key: "out", label: "Cash Out", num: true },
          { key: "net", label: "Net Cash Flow", num: true },
          { key: "ending", label: "Cash Balance", num: true },
        ],
        rows,
        footnotes: [
          "Cash in and out of your cash and bank accounts: payments received (not credits applied), other income, expenses, bill payments, sales tax payments and manual journal entries. Transfers between them aren't counted, and a purchase on a credit card with its own account counts when the card is paid. The cash balance includes everything before the start date.",
        ],
        summaryCards: [
          { label: "Opening Cash", value: opening, isMoney: true },
          { label: "Total Cash In", value: tin, isMoney: true },
          { label: "Total Cash Out", value: tout, isMoney: true },
          { label: "Net Cash Flow", value: tnet, isMoney: true },
          { label: "Closing Cash", value: closing, isMoney: true },
        ],
      };
    }

    case "credit-balance": {
      // Per client, from the Client Credits lines of the ledger (QA round 2): the credit at the
      // start of the range, credit issued in it (credit notes, prepayments and overpayments), applied to
      // invoices and refunded in it, and what is available at its end. Available Credit is the
      // client's Client Credits balance on the end date, so the total matches the balance sheet.
      type ClientCredit = {
        name: string;
        opening: number;
        issued: number;
        overpayments: number;
        applied: number;
        refunded: number;
        available: number;
      };
      const byClient = new Map<string, ClientCredit>();
      const start = period.start;
      const end = period.end;
      // Liability lines only, summed (the report totals by client and kind before and in the period).
      for (const d of getLedger({
        key: "liability",
        keep: (l) => l.accountType === "liability",
        fold: "period",
        breaks: [period.start],
      })) {
        if (d.currencyCode !== currency || d.accountType !== "liability") continue;
        const credit = toMinor(d.creditAmount);
        const debit = toMinor(d.debitAmount);
        // Which lines are Client Credits: what a credit note or an overpayment credits, what
        // a payment from a credit or a refund debits.
        const kind =
          (d.detailType === "credit-note" ||
            d.detailType === "overpayment" ||
            d.detailType === "prepayment") &&
          credit > 0
            ? d.detailType
            : d.detailType === "payment" && debit > 0
              ? "applied"
              : d.detailType === "credit-refund" && debit > 0
                ? "refunded"
                : null;
        if (!kind) continue;
        const date = d.userEnteredDate;
        if (!date || date > end) continue;
        const key = d.clientSourceId ?? "";
        const row = byClient.get(key) ?? {
          name: clientName(d.clientSourceId),
          opening: 0,
          issued: 0,
          overpayments: 0,
          applied: 0,
          refunded: 0,
          available: 0,
        };
        const net = credit - debit;
        row.available += net;
        if (date < start) row.opening += net;
        else if (kind === "applied") row.applied += debit;
        else if (kind === "refunded") row.refunded += debit;
        else {
          row.issued += credit;
          if (kind === "overpayment") row.overpayments += credit;
        }
        byClient.set(key, row);
      }

      const rows: ReportRow[] = [];
      const totals = [0, 0, 0, 0, 0, 0];
      const sorted = Array.from(byClient.values())
        .filter((c) =>
          [c.opening, c.issued, c.applied, c.refunded, c.available].some((v) => v !== 0),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const c of sorted) {
        const cells = [c.opening, c.issued, c.overpayments, c.applied, c.refunded, c.available];
        cells.forEach((v, i) => (totals[i] += v));
        rows.push({ label: c.name, cells: cells.map((v) => fromMinor(v)), kind: "line" });
      }

      // Only the ledger counts: a client's cached credit balance (`creditBalanceJson`) is today's
      // figure, so it can't be used for an earlier date (QA round 3). Imported credits are credit
      // notes in the ledger like any other.

      if (rows.length === 0) {
        rows.push({
          label: "No client credit in this currency",
          cells: [0, 0, 0, 0, 0, 0],
          kind: "line",
        });
      }

      rows.push({
        label: `Total Credit Balance (${currency})`,
        cells: totals.map((v) => fromMinor(v)),
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Credit Balance",
        subtitle: `Client Credits (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "opening", label: "Opening Credit", num: true },
          { key: "issued", label: "Credit Issued", num: true },
          { key: "overpayments", label: "From Overpayments", num: true },
          { key: "applied", label: "Applied", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "remaining", label: "Available Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Credit Issued", value: fromMinor(totals[1]), isMoney: true },
          { label: "Applied", value: fromMinor(totals[3]), isMoney: true },
          { label: "Refunded", value: fromMinor(totals[4]), isMoney: true },
          { label: "Available Credit", value: fromMinor(totals[5]), isMoney: true },
        ],
        footnotes: [
          "Opening Credit is the client's credit at the start of the range. Credit Issued (credit notes and overpayments, payments above an invoice's total), Applied and Refunded are what happened in the range. Available Credit is what the client could still apply to an invoice or be refunded on the end date; it matches Client Credits on the balance sheet on that date.",
        ],
      };
    }

    case "online-payments": {
      const allOrders = visible(db.select().from(onlinePaymentOrders).all()).filter(
        (o) => (o.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const list = allOrders.filter((o) => inRange(o.transactionDate, period.start, period.end));
      // Refunds of a Stripe payment (src/server/payments/refunds.ts); the order keeps the gross.
      const refundedOf = (o: (typeof allOrders)[number]) =>
        n(isRecord(o.rawJson) ? (o.rawJson.refunded_amount as string | undefined) : 0);
      // Net after refunds (#378): the gateway's stored net (gross less its fee) is what was paid
      // out before any refund, so a refund comes off it the same as off a computed net.
      const netOf = (o: (typeof allOrders)[number]) =>
        o.netAmount
          ? addMoney(n(o.netAmount), -refundedOf(o))
          : addMoney(n(o.amount), -n(o.feeAmount), -refundedOf(o));
      const invById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));

      const rows: ReportRow[] = list
        .sort((a, b) => (b.transactionDate ?? "").localeCompare(a.transactionDate ?? ""))
        .map((o) => {
          const inv = o.invoiceSourceId ? invById.get(o.invoiceSourceId) : undefined;
          const gross = n(o.amount);
          const refunded = refundedOf(o);
          const fee = n(o.feeAmount);
          const net = netOf(o);
          return {
            label: (o.transactionDate ?? "").slice(0, 10),
            cells: [
              clientName(o.clientSourceId ?? inv?.clientSourceId),
              inv?.invoiceNumber ? `#${inv.invoiceNumber}` : (o.invoiceSourceId ?? "—"),
              o.gateway || "—",
              o.chargeId ?? "—",
              (o.status || "—").toUpperCase(),
              gross,
              refunded,
              fee,
              net,
            ],
            kind: "line",
          };
        });

      const totGross = sumMoney(list.map((o) => n(o.amount)));
      const totRefunded = sumMoney(list.map(refundedOf));
      const totFee = sumMoney(list.map((o) => n(o.feeAmount)));
      const totNet = sumMoney(list.map(netOf));
      if (list.length === 0) {
        rows.push({
          label: "No online payments in this period",
          cells: ["", "", "", "", "", "", "", "", ""],
          kind: "line",
        });
      }

      rows.push({
        label: `Total Online Payments (${currency})`,
        cells: ["", "", "", "", "", totGross, totRefunded, totFee, totNet],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Online Payments",
        subtitle: `Gateway Payouts & Transactions (${currency})`,
        ...(list.some((o) => stripeConvertedFeeNote(o.rawJson, currency))
          ? {
              footnotes: [
                "Some Stripe fees are approximate: Stripe charged them in the account's settlement currency, and they are converted at Stripe's exchange rate for the payment. Stripe's own figures are shown on each payment in Payments → Online Payments.",
              ],
            }
          : {}),
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "invoice", label: "Invoice #" },
          { key: "gateway", label: "Gateway" },
          { key: "charge", label: "Charge ID" },
          { key: "status", label: "Status" },
          { key: "gross", label: "Gross", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "fee", label: "Fee", num: true },
          { key: "net", label: "Net", num: true },
        ],
        rows,
      };
    }

    case "mileage": {
      // FreshBooks' Mileage Tracking Report: every business trip in the period with its distance and
      // the amount it's worth at its rate (deductible or reimbursable), in the report currency.
      const trips = db
        .select()
        .from(mileageTrips)
        .all()
        .filter(
          (t) =>
            inRange(t.date, period.start, period.end) &&
            (t.currencyCode || baseCurrency).toUpperCase() === currency,
        )
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
      const people = new Map(
        db
          .select()
          .from(users)
          .all()
          .map((u) => [
            u.sourceId,
            [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email || "—",
          ]),
      );
      const distanceByUnit = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = trips.map((t) => {
        const distance = Number(t.distance) || 0;
        distanceByUnit.set(
          t.unit,
          Math.round(((distanceByUnit.get(t.unit) ?? 0) + distance) * 100) / 100,
        );
        totalMinor += toMinor(n(t.amount));
        const route = [t.startLocation, t.endLocation].filter(Boolean).join(" → ");
        return {
          label: t.date,
          cells: [
            (t.staffSourceId && people.get(t.staffSourceId)) || "—",
            [t.purpose, route ? `(${route})` : ""].filter(Boolean).join(" ").slice(0, 90) || "—",
            t.clientSourceId ? clientName(t.clientSourceId) : "—",
            t.vehicle || "—",
            `${distance} ${t.unit}`,
            t.rateBreakdown || `${t.rate}/${t.unit}`,
            roundAmount(n(t.amount)),
          ],
          kind: "line",
        };
      });
      if (trips.length === 0) {
        rows.push({
          label: "No trips in this currency in the selected period",
          cells: ["", "", "", "", "", "", 0],
          kind: "line",
        });
      }
      const distanceLabel =
        [...distanceByUnit].map(([unit, d]) => `${d} ${unit}`).join(" + ") || "0";
      rows.push({
        label: `Total (${currency})`,
        cells: [
          "",
          `${trips.length} trip${trips.length === 1 ? "" : "s"}`,
          "",
          "",
          distanceLabel,
          "",
          fromMinor(totalMinor),
        ],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: "Mileage Report",
        subtitle: `Business trips (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "driver", label: "Driver" },
          { key: "purpose", label: "Purpose / Route" },
          { key: "client", label: "Client" },
          { key: "vehicle", label: "Vehicle" },
          { key: "distance", label: "Distance", num: true },
          { key: "rate", label: "Rate", num: true },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Trips", value: trips.length },
          { label: "Distance", value: distanceLabel },
          { label: "Amount", value: fromMinor(totalMinor), isMoney: true },
        ],
        footnotes: [
          "Each trip is valued at the rate in effect on its date: its rate table in Expenses → Mileage → Rates (CRA, HMRC or IRS), or a custom rate. Each trip is also recorded as an expense.",
        ],
      };
    }

    case "time-entry-details":
    case "time-entry": {
      // Team Member column and filter (#588): each entry's member by name, former and deleted
      // members too (their records stay on the books), as FreshBooks filters Time Entry Details.
      const ownTime = options.ownTime ?? null;
      const ownEntry = (t: { identitySourceId: string | null; projectSourceId: string | null }) =>
        !ownTime ||
        (t.identitySourceId !== null && ownTime.ownerIds.has(t.identitySourceId)) ||
        (t.projectSourceId !== null && ownTime.managedProjectIds.has(t.projectSourceId));
      let members: ReturnType<typeof listTeamMembers> = [];
      try {
        members = listTeamMembers(db);
      } catch {
        // No team tables yet.
      }
      const memberOf = new Map<string, (typeof members)[number]>();
      for (const m of members) if (m.userSourceId) memberOf.set(m.userSourceId, m);
      for (const m of members)
        if (m.sourceId && !memberOf.has(m.sourceId)) memberOf.set(m.sourceId, m);
      for (const u of db
        .select({ sourceId: users.sourceId, identityUuid: users.identityUuid })
        .from(users)
        .all()) {
        const m = memberOf.get(u.sourceId);
        if (m && u.identityUuid && !memberOf.has(u.identityUuid)) memberOf.set(u.identityUuid, m);
      }
      const memberIdOf = (identity: string | null) =>
        identity ? (memberOf.get(identity)?.userSourceId ?? identity) : "";
      const memberLabel = (m: (typeof members)[number]) =>
        `${m.fullName || m.email || "Team member"}${
          m.status === "Deleted" ? " (deleted)" : m.status === "Archived" ? " (archived)" : ""
        }`;
      const memberName = (identity: string | null) => {
        const m = identity ? memberOf.get(identity) : undefined;
        return m ? memberLabel(m) : identity ? "Former team member" : "—";
      };
      const teamMemberOptions = members
        .filter((m) => !ownTime || ownTime.ownerIds.has(m.userSourceId))
        .map((m) => ({ value: m.userSourceId, label: memberLabel(m), status: m.status }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const teamMember = (params.teamMember ?? "").trim();
      const onlyProject = params.project?.trim() || null;
      const allEntries = db
        .select()
        .from(timeEntries)
        .all()
        .filter(entryVisible)
        .filter(ownEntry)
        .filter((t) => !teamMember || memberIdOf(t.identitySourceId) === teamMember)
        .filter((t) => !onlyProject || t.projectSourceId === onlyProject);
      const allProjects = getProjects();
      const allServices = db.select().from(services).all();
      const allTasks = db.select().from(tasks).all();

      const projById = new Map(allProjects.map((p) => [p.sourceId, p]));
      const srvById = new Map(allServices.map((s) => [s.sourceId, s]));
      const taskById = new Map(allTasks.map((t) => [t.sourceId, t]));
      const rates = timeRateResolver(db);
      const invoiced = invoicedValueByEntry(db);

      // Time in the report's currency only: each entry bills in its client's currency (else the
      // base currency), and amounts in different currencies are never added together (#352).
      const currencyOf = timeEntryCurrencyResolver(db);
      const inPeriod = allEntries.filter((t) =>
        inRange(t.localStartedAt || t.startedAt, period.start, period.end),
      );
      const entries = inPeriod.filter((t) => currencyOf(t) === currency.toUpperCase());
      const otherCurrencies = Array.from(
        new Set(inPeriod.map(currencyOf).filter((c) => c !== currency.toUpperCase())),
      ).sort();

      let totalSeconds = 0;
      let totalValueMinor = 0;
      let unratedBillable = 0;

      const rows: ReportRow[] = entries
        .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))
        .map((t) => {
          const secs = t.duration ?? 0;
          totalSeconds += secs;
          const hrs = round2(secs / 3600);
          const proj = t.projectSourceId ? projById.get(t.projectSourceId) : undefined;
          const srv = t.serviceSourceId ? srvById.get(t.serviceSourceId) : undefined;
          const tsk = t.taskSourceId ? taskById.get(t.taskSourceId) : undefined;
          // Billed time is shown at what it was invoiced for; unbilled time at the shared rate rule.
          // Time on a flat-rate project has no hourly value (the fixed price covers it).
          const { rate, source } = rates.rateFor(t);
          const billedValue = t.billed ? invoiced.get(t.sourceId) : undefined;
          const val: number | string = !t.billable
            ? 0
            : billedValue !== undefined
              ? roundAmount(billedValue)
              : source === "flat"
                ? "Flat rate"
                : rate > 0
                  ? timeEntryValue(secs, rate)
                  : "Rate not set";
          if (typeof val === "number") totalValueMinor += toMinor(val);
          else if (val === "Rate not set") unratedBillable += 1;

          return {
            label: (t.localStartedAt || t.startedAt || "").slice(0, 10),
            cells: [
              memberName(t.identitySourceId),
              clientName(t.clientSourceId ?? proj?.clientSourceId),
              proj?.title ?? "General",
              srv?.name || tsk?.name || "—",
              (t.note ?? "—").slice(0, 70),
              t.billed ? "Billed" : t.billable ? "Billable" : "Non-Billable",
              `${hrs.toFixed(2)}h`,
              val,
            ],
            kind: "line",
          };
        });

      const totalHours = round2(totalSeconds / 3600);
      const totalValue = fromMinor(totalValueMinor);
      if (entries.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: ["", "", "", "", "", "", "", ""],
          kind: "line",
        });
      }
      rows.push({
        label: `Total Time Logged (${currency})`,
        cells: [
          "",
          "",
          "",
          "",
          "",
          `${entries.length} entries`,
          `${totalHours.toFixed(2)}h`,
          totalValue,
        ],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Time Entry Details",
        subtitle: `Logged Time Entries${
          teamMember
            ? ` — ${teamMemberOptions.find((o) => o.value === teamMember)?.label ?? "Former team member"}`
            : ""
        } (${currency})${onlyProject ? ` · Project: ${projById.get(onlyProject)?.title ?? onlyProject}` : ""}`,
        teamMembers: teamMemberOptions,
        ...(teamMember ? { teamMember } : {}),
        footnotes: [
          ...(unratedBillable > 0
            ? [
                `${unratedBillable} billable ${unratedBillable === 1 ? "entry has" : "entries have"} no hourly rate. ${noRateAdvice([currency], baseCurrency)}`,
              ]
            : []),
          ...(otherCurrencies.length > 0
            ? [
                `Time for clients billed in ${otherCurrencies.join(", ")} is in that currency's report.`,
              ]
            : []),
        ],
        columns: [
          { key: "date", label: "Date" },
          { key: "member", label: "Team Member" },
          { key: "client", label: "Client" },
          { key: "project", label: "Project" },
          { key: "service", label: "Service / Task" },
          { key: "note", label: "Notes" },
          { key: "status", label: "Status" },
          { key: "hours", label: "Hours", num: true },
          { key: "amount", label: "Billable Value", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Entries", value: entries.length },
          { label: "Total Hours", value: `${totalHours.toFixed(1)}h` },
          { label: "Billable Value", value: totalValue, isMoney: true },
        ],
      };
    }

    case "project-profitability":
    case "profitability-summary":
    case "profitability-details": {
      const onlyProject = params.project?.trim() || null;
      const allProjects = getProjects().filter((p) => !onlyProject || p.sourceId === onlyProject);
      const allEntries = db.select().from(timeEntries).all().filter(entryVisible);
      const periodExps = visible(db.select().from(expenses).all()).filter(
        (e) =>
          e.visibilityState !== 1 &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(e.date, period.start, period.end),
      );
      const periodInvs = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.currencyCode === currency &&
          !isDraftInvoice(i) &&
          inRange(i.createDate, period.start, period.end),
      );

      // Revenue attribution, line by line (#378), the way a project's billed amount is counted:
      // a line marked with a project (generate_invoice marks every line it makes) is that
      // project's; a line for a project's expense is that project's; a line that lists time
      // entries is split between their projects by seconds. Any other line (a late fee, a line
      // typed by hand) isn't a project's. Each line counts after its share of the invoice discount.
      const expenseProject = new Map<string, string>();
      for (const e of db
        .select({ sourceId: expenses.sourceId, projectSourceId: expenses.projectSourceId })
        .from(expenses)
        .all()) {
        if (e.projectSourceId) expenseProject.set(e.sourceId, e.projectSourceId);
      }
      const entryById = new Map<string, { projectSourceId: string | null; seconds: number }>();
      for (const t of db
        .select({
          sourceId: timeEntries.sourceId,
          projectSourceId: timeEntries.projectSourceId,
          duration: timeEntries.duration,
        })
        .from(timeEntries)
        .all()) {
        entryById.set(t.sourceId, {
          projectSourceId: t.projectSourceId,
          seconds: Number(t.duration ?? 0),
        });
      }
      const periodInvIds = new Set(periodInvs.map((i) => i.sourceId));
      const lineSource = new Map<
        string,
        { projectId: string | null; expenseSourceId: string | null; entryIds: string[] }
      >();
      for (const l of db
        .select({
          id: invoiceLines.id,
          sourceId: invoiceLines.sourceId,
          invoiceSourceId: invoiceLines.invoiceSourceId,
          expenseSourceId: invoiceLines.expenseSourceId,
          entries: invoiceLines.modernTimeEntriesJson,
          raw: invoiceLines.rawJson,
        })
        .from(invoiceLines)
        .all()) {
        if (!periodInvIds.has(l.invoiceSourceId)) continue;
        const raw = isRecord(l.raw) ? l.raw : {};
        const pid =
          raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== ""
            ? String(raw.project_id)
            : null;
        lineSource.set(`${l.invoiceSourceId}:${l.sourceId ?? String(l.id)}`, {
          projectId: pid,
          expenseSourceId: l.expenseSourceId,
          entryIds: lineTimeEntryIds(l.entries),
        });
      }
      /** Each project's share of a line, in minor units (empty when the line is no project's). */
      const lineShares = (
        src: {
          projectId: string | null;
          expenseSourceId: string | null;
          entryIds: string[];
        },
        minor: number,
      ): Array<[string, number]> => {
        if (src.projectId) return [[src.projectId, minor]];
        const expPid = src.expenseSourceId ? expenseProject.get(src.expenseSourceId) : undefined;
        if (expPid) return [[expPid, minor]];
        const secsByProject = new Map<string, number>();
        for (const id of src.entryIds) {
          const e = entryById.get(id);
          if (!e?.projectSourceId) continue;
          secsByProject.set(
            e.projectSourceId,
            (secsByProject.get(e.projectSourceId) ?? 0) + e.seconds,
          );
        }
        const parts = Array.from(secsByProject.entries());
        if (parts.length === 0) return [];
        const totalSecs = parts.reduce((s, [, secs]) => s + secs, 0);
        let allocated = 0;
        return parts.map(([pid, secs], idx) => {
          const share =
            idx === parts.length - 1
              ? minor - allocated
              : totalSecs > 0
                ? Math.round((minor * secs) / totalSecs)
                : Math.round(minor / parts.length);
          allocated += share;
          return [pid, share];
        });
      };

      type ProjectRevenue = {
        invoiceSourceId: string;
        invoiceNumber: string | null;
        date: string;
        minor: number;
      };
      const revenueByProject = new Map<string, ProjectRevenue[]>();
      const invById = new Map(periodInvs.map((i) => [i.sourceId, i]));
      const perInvoiceProject = new Map<string, Map<string, number>>();
      for (const l of getInvoiceData().lines) {
        const inv = invById.get(l.invoiceSourceId);
        if (!inv) continue;
        const src = lineSource.get(`${l.invoiceSourceId}:${l.sourceId}`);
        if (!src) continue;
        for (const [pid, minor] of lineShares(src, toMinor(l.discountedAmount))) {
          const m = perInvoiceProject.get(inv.sourceId) ?? new Map<string, number>();
          m.set(pid, (m.get(pid) ?? 0) + minor);
          perInvoiceProject.set(inv.sourceId, m);
        }
      }
      // An invoice whose lines say nothing about projects (time linked to it some other way, as
      // in older data) splits its pre-tax amount by the hours of the time billed on it.
      const entryIdsByInvoice = new Map<string, string[]>();
      for (const t of allEntries) {
        if (!t.invoiceSourceId || !t.projectSourceId || !invById.has(t.invoiceSourceId)) continue;
        const ids = entryIdsByInvoice.get(t.invoiceSourceId) ?? [];
        ids.push(t.sourceId);
        entryIdsByInvoice.set(t.invoiceSourceId, ids);
      }
      for (const [invId, entryIds] of entryIdsByInvoice) {
        if (perInvoiceProject.has(invId)) continue;
        const inv = invById.get(invId)!;
        const shares = lineShares(
          { projectId: null, expenseSourceId: null, entryIds },
          toMinor(inv.netAmount),
        );
        if (shares.length > 0) perInvoiceProject.set(invId, new Map(shares));
      }
      for (const inv of periodInvs) {
        for (const [pid, minor] of perInvoiceProject.get(inv.sourceId) ?? []) {
          if (minor === 0) continue;
          const list = revenueByProject.get(pid) ?? [];
          list.push({
            invoiceSourceId: inv.sourceId,
            invoiceNumber: inv.invoiceNumber,
            date: (inv.createDate ?? "").slice(0, 10),
            minor,
          });
          revenueByProject.set(pid, list);
        }
      }

      // Labour cost (#560, #578): each entry's hours at the member's cost rate on the project (the
      // project's cost rate for them, else their profile Cost Rate). Cost rates are in the base
      // currency, so labour is counted in the base-currency report only.
      const costRates = memberRateBook(db);
      const countLabour = currency === baseCurrency.toUpperCase();
      const labourMinorOf = (t: (typeof allEntries)[number]) => {
        if (!countLabour) return 0;
        const rate = costRates.costRate(t.projectSourceId, t.identitySourceId);
        return rate > 0 ? toMinor(timeEntryValue(Number(t.duration ?? 0), rate)) : 0;
      };

      const rows: ReportRow[] = [];
      let totSecs = 0;
      let totBilledMinor = 0;
      let totExpMinor = 0;
      let totLabourMinor = 0;
      const isDetails = type === "profitability-details";

      for (const p of allProjects) {
        const pEntries = allEntries.filter(
          (t) =>
            t.projectSourceId === p.sourceId &&
            inRange(t.localStartedAt || t.startedAt, period.start, period.end),
        );
        const secs = pEntries.reduce((s, t) => s + (t.duration ?? 0), 0);
        const labourMinor = pEntries.reduce((s, t) => s + labourMinorOf(t), 0);
        const pExps = periodExps.filter((e) => e.projectSourceId === p.sourceId);
        const expMinor = pExps.reduce((s, e) => s + toMinor(n(e.amount)), 0);
        const revenue = revenueByProject.get(p.sourceId) ?? [];
        const billedMinor = revenue.reduce((s, r) => s + r.minor, 0);
        // A deleted project (#378): its revenue and expenses are real, so it stays while it has
        // either in the range, marked "(deleted)" and without a link; time alone doesn't keep it.
        const pRaw = isRecord(p.rawJson) ? p.rawJson : {};
        const deleted = Number(pRaw.vis_state) === 1;
        if (
          deleted
            ? expMinor === 0 && billedMinor === 0
            : secs === 0 && expMinor === 0 && billedMinor === 0
        )
          continue;
        const title = `${p.title ?? p.sourceId}${deleted ? " (deleted)" : ""}`;
        const profitMinor = billedMinor - expMinor - labourMinor;
        const margin = billedMinor > 0 ? `${Math.round((profitMinor / billedMinor) * 100)}%` : "—";

        totSecs += secs;
        totBilledMinor += billedMinor;
        totExpMinor += expMinor;
        totLabourMinor += labourMinor;

        const hours = `${round2(secs / 3600).toFixed(1)}h`;
        if (isDetails) {
          rows.push({
            label: title,
            cells: [clientName(p.clientSourceId), "", "", "", "", "", ""],
            kind: "section",
          });
          for (const r of revenue) {
            rows.push({
              label: r.date,
              cells: [
                r.invoiceNumber ? `Invoice #${r.invoiceNumber}` : "Invoice",
                "",
                fromMinor(r.minor),
                "",
                "",
                "",
                "",
              ],
              kind: "line",
              indent: true,
              href: `/invoices/${r.invoiceSourceId}`,
            });
          }
          for (const e of pExps) {
            rows.push({
              label: (e.date ?? "").slice(0, 10),
              cells: [e.vendor || e.notes || "Expense", "", "", n(e.amount), "", "", ""],
              kind: "line",
              indent: true,
              href: `/expenses/${e.sourceId}`,
            });
          }
          if (labourMinor !== 0) {
            rows.push({
              label: "Labour",
              cells: ["Logged time at cost rates", hours, "", "", fromMinor(labourMinor), "", ""],
              kind: "line",
              indent: true,
            });
          }
          rows.push({
            label: `Total ${title}`,
            cells: [
              "",
              hours,
              fromMinor(billedMinor),
              fromMinor(expMinor),
              fromMinor(labourMinor),
              fromMinor(profitMinor),
              margin,
            ],
            kind: "subtotal",
          });
        } else {
          rows.push({
            label: title,
            cells: [
              clientName(p.clientSourceId),
              hours,
              fromMinor(billedMinor),
              fromMinor(expMinor),
              fromMinor(labourMinor),
              fromMinor(profitMinor),
              margin,
            ],
            kind: "line",
            ...(deleted ? {} : { clickable: true, href: `/projects/${p.sourceId}` }),
          });
        }
      }

      if (rows.length === 0) {
        rows.push({
          label: "No project activity in this period",
          cells: ["", "", "", "", "", "", ""],
          kind: "line",
        });
      }
      const totProfitMinor = totBilledMinor - totExpMinor - totLabourMinor;
      rows.push({
        label: `Total Project Profitability (${currency})`,
        cells: [
          "",
          `${round2(totSecs / 3600).toFixed(1)}h`,
          fromMinor(totBilledMinor),
          fromMinor(totExpMinor),
          fromMinor(totLabourMinor),
          fromMinor(totProfitMinor),
          totBilledMinor > 0 ? `${Math.round((totProfitMinor / totBilledMinor) * 100)}%` : "—",
        ],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: isDetails ? "Profitability Details" : "Profitability Summary",
        subtitle: onlyProject
          ? `Project Hours, Revenue & Margin (${currency}) · Project: ${allProjects[0]?.title ?? onlyProject}`
          : `Project Hours, Revenue & Margin (${currency})`,
        columns: [
          { key: "project", label: isDetails ? "Project / Date" : "Project" },
          { key: "client", label: isDetails ? "Client / Item" : "Client" },
          { key: "hours", label: "Logged Hours" },
          { key: "billed", label: "Invoiced Revenue", num: true },
          { key: "expenses", label: "Expenses", num: true },
          { key: "labour", label: "Labour Cost", num: true },
          { key: "profit", label: "Net Profit", num: true },
          { key: "margin", label: "Margin %" },
        ],
        rows,
        footnotes: [
          "Revenue is the pre-tax amount, after discounts, of the invoice lines billed for each project on invoices dated in the period. A line that lists time from several projects is split by hours; lines for no project (a late fee, a line added by hand) are not attributed.",
          "Expenses are expenses dated in the period that are assigned to the project.",
          "Labour Cost is the time logged to the project in the period at each team member's cost rate: their cost rate on the project, else the Cost Rate on their team member profile. Net Profit is revenue less expenses and labour.",
        ],
      };
    }

    case "team-utilization": {
      const allUsers = db.select().from(users).all();
      const nameFor = (id: string | null): string => {
        if (!id) return "Unassigned";
        const u = allUsers.find((x) => x.sourceId === id || x.identityUuid === id);
        return (
          (u && ([u.firstName, u.lastName].filter(Boolean).join(" ") || u.email)) ||
          `Team member ${id}`
        );
      };
      // Capacity (#560): each member's weekly Capacity times the weeks in the period, as
      // FreshBooks measures utilization against it.
      let members: ReturnType<typeof listTeamMembers> = [];
      try {
        members = listTeamMembers(db);
      } catch {
        // No team tables yet.
      }
      const memberOf = new Map<string, (typeof members)[number]>();
      for (const m of members) if (m.userSourceId) memberOf.set(m.userSourceId, m);
      for (const m of members)
        if (m.sourceId && !memberOf.has(m.sourceId)) memberOf.set(m.sourceId, m);
      const periodDays =
        Math.round(
          (Date.parse(`${period.end}T00:00:00Z`) - Date.parse(`${period.start}T00:00:00Z`)) /
            86400000,
        ) + 1;
      const weeks = Number.isFinite(periodDays) && periodDays > 0 ? periodDays / 7 : 0;
      const entries = db
        .select()
        .from(timeEntries)
        .all()
        .filter((t) => inRange(t.localStartedAt || t.startedAt, period.start, period.end));
      const byMember = new Map<
        string,
        { total: number; billable: number; billed: number; capacity: number }
      >();
      const blank = () => ({ total: 0, billable: 0, billed: 0, capacity: 0 });
      for (const t of entries) {
        const id = t.identitySourceId ?? "";
        const key = memberOf.get(id)?.userSourceId ?? id;
        const cur = byMember.get(key) ?? blank();
        const secs = t.duration ?? 0;
        cur.total += secs;
        if (t.billable) cur.billable += secs;
        if (t.billed) cur.billed += secs;
        byMember.set(key, cur);
      }
      for (const m of members) {
        if (!(m.capacityHours > 0)) continue;
        const logged = byMember.get(m.userSourceId);
        // Active members are expected to work; a member who has left shows only for their time.
        if (!logged && !m.active) continue;
        const cur = logged ?? blank();
        cur.capacity = Math.round(m.capacityHours * weeks * 3600);
        byMember.set(m.userSourceId, cur);
      }
      const h = (secs: number) => `${round2(secs / 3600).toFixed(2)}h`;
      const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
      const cellsOf = (m: {
        total: number;
        billable: number;
        billed: number;
        capacity: number;
      }) => [
        h(m.total),
        h(m.billable),
        h(m.total - m.billable),
        h(m.billed),
        pct(m.billable, m.total),
        m.capacity > 0 ? h(m.capacity) : "—",
        pct(m.total, m.capacity),
      ];
      const rows: ReportRow[] = Array.from(byMember.entries())
        .sort((a, b) => b[1].total - a[1].total || b[1].capacity - a[1].capacity)
        .map(([id, m]) => ({
          label: memberOf.get(id)?.fullName || nameFor(id || null),
          cells: cellsOf(m),
          kind: "line" as const,
        }));
      if (rows.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: ["", "", "", "", "", "", ""],
          kind: "line",
        });
      }
      const tot = Array.from(byMember.values()).reduce(
        (a, m) => ({
          total: a.total + m.total,
          billable: a.billable + m.billable,
          billed: a.billed + m.billed,
          capacity: a.capacity + m.capacity,
        }),
        blank(),
      );
      rows.push({ label: "Total", cells: cellsOf(tot), kind: "total" });
      return {
        ...base,
        title: "Team Utilization",
        subtitle: "Logged time by team member",
        columns: [
          { key: "member", label: "Team Member" },
          { key: "total", label: "Total Hours" },
          { key: "billable", label: "Billable Hours" },
          { key: "nonbillable", label: "Non-Billable Hours" },
          { key: "billed", label: "Billed Hours" },
          { key: "util", label: "Billable %" },
          { key: "capacity", label: "Capacity" },
          { key: "capacityUse", label: "Logged / Capacity" },
        ],
        rows,
        footnotes: [
          "Billable % is billable hours as a share of all hours logged in the period.",
          "Capacity is each team member's weekly Capacity (Team Members → edit) times the weeks in the period; Logged / Capacity is the hours they logged as a share of it.",
        ],
      };
    }

    case "retainer-summary": {
      // Retainers that have started by the end of the range (#378), the way Recurring Revenue
      // counts a profile created by then.
      const list = visible(db.select().from(retainers).all()).filter(
        (r) =>
          r.visibilityState !== 1 &&
          (r.currencyCode || baseCurrency).toUpperCase() === currency &&
          (!r.startDate || r.startDate.slice(0, 10) <= period.end),
      );
      const rows: ReportRow[] = [];
      let annualMinor = 0;
      for (const r of list) {
        const perYear = occurrencesPerYear(r.frequency);
        const amt = n(r.amount);
        const active = !/cancel|inactive|ended|archiv|paused/i.test(r.status ?? "");
        if (active) annualMinor += Math.round(toMinor(amt) * perYear);
        rows.push({
          label: r.title || clientName(r.clientSourceId),
          cells: [
            clientName(r.clientSourceId),
            frequencyLabel(r.frequency),
            r.status || "—",
            r.nextIssueDate || r.startDate || "—",
            amt,
            active ? roundAmount(amt * perYear) : 0,
          ],
          kind: "line",
        });
      }
      if (rows.length === 0)
        rows.push({
          label: "No retainers in this currency",
          cells: ["", "", "", "", "", ""],
          kind: "line",
        });
      rows.push({
        label: `Total Annualized (${currency})`,
        cells: ["", "", "", "", "", fromMinor(annualMinor)],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: "Retainer Summary",
        subtitle: `Retainers (${currency})`,
        columns: [
          { key: "title", label: "Retainer" },
          { key: "client", label: "Client" },
          { key: "freq", label: "Frequency" },
          { key: "status", label: "Status" },
          { key: "next", label: "Next Issue" },
          { key: "amount", label: "Amount", num: true },
          { key: "annual", label: "Annualized", num: true },
        ],
        rows,
      };
    }

    case "recurring-revenue":
    case "recurring-revenue-details": {
      const today = businessToday(business);
      const isDetails = type === "recurring-revenue-details";
      const inCurrency = (code: string | null) => (code || baseCurrency).toUpperCase() === currency;
      const annualOf = (s: { amount: string | null; frequency: string | null }) =>
        Math.round(toMinor(n(s.amount)) * occurrencesPerYear(s.frequency));
      // A deleted client's templates are stopped (#342): they leave MRR from the day the client was
      // deleted until it's restored (#691).
      const deletedClientSince = new Map(
        db
          .select({ sourceId: clients.sourceId, updatedAt: clients.updatedAt })
          .from(clients)
          .where(eq(clients.visibilityState, 1))
          .all()
          .map((c) => [c.sourceId, c.updatedAt ?? null] as const),
      );
      const activeNow = (p: typeof recurringProfiles.$inferSelect) =>
        isRecurringActive(p) && !deletedClientSince.has(p.clientSourceId ?? "");
      // Every template the member may see, deleted ones too: they count in the months they billed.
      const all = visible(db.select().from(recurringProfiles).all());
      const profiles = all.filter(
        (p) =>
          activeNow(p) &&
          inCurrency(p.currencyCode) &&
          // A profile counts when it was created on or before the end of the period.
          (!p.createDate || p.createDate.slice(0, 10) <= period.end),
      );
      // MRR at each month end of the period, up to this month (#635), from each template's history.
      const months = monthEnds(period.start, minDay(period.end, today));
      const events = months.length ? loadRecurringEvents(db) : new Map();
      const monthlyByProfile = new Map<string, number[]>();
      for (const p of all) {
        const deletedAt = deletedClientSince.get(p.clientSourceId ?? "");
        const timeline = recurringTimeline(
          {
            ...p,
            active: activeNow(p),
            // Stopped when its client was deleted, not at the template's own last edit.
            ...(deletedAt && isRecurringActive(p)
              ? { updatedAt: deletedAt > (p.updatedAt ?? "") ? deletedAt : p.updatedAt }
              : {}),
          },
          events.get(p.sourceId) ?? [],
          today,
        );
        const annual = statesAt(timeline, months).map((st) =>
          st && st.active && inCurrency(st.currencyCode) ? annualOf(st) : 0,
        );
        if (annual.some((a) => a !== 0)) monthlyByProfile.set(p.sourceId, annual);
      }
      const monthTotals = months.map(() => 0);
      for (const annual of monthlyByProfile.values())
        annual.forEach((a, i) => (monthTotals[i] += a));
      const showMonths = months.length > 1;
      const monthCells = (annual: number[] | undefined) =>
        showMonths ? months.map((_, i) => fromMinor(Math.round((annual?.[i] ?? 0) / 12))) : [];
      const emptyMonths = showMonths ? months.map(() => "") : [];

      const rows: ReportRow[] = [];
      let annualMinor = 0;
      const current = new Set(profiles.map((p) => p.sourceId));
      // Templates that billed in the period's months but don't now (stopped, paused, deleted).
      const past = all.filter((p) => !current.has(p.sourceId) && monthlyByProfile.has(p.sourceId));
      if (isDetails) {
        for (const p of [...profiles, ...(showMonths ? past : [])]) {
          const active = current.has(p.sourceId);
          const perYear = active ? occurrencesPerYear(p.frequency) : 0;
          const amt = n(p.amount);
          annualMinor += Math.round(toMinor(amt) * perYear);
          rows.push({
            label: clientName(p.clientSourceId),
            cells: [
              p.profileNumber || p.description || "—",
              frequencyLabel(p.frequency),
              active ? p.nextDate || "—" : p.visibilityState === 1 ? "Deleted" : p.status || "—",
              amt,
              roundAmount((amt * perYear) / 12),
              roundAmount(amt * perYear),
              ...monthCells(monthlyByProfile.get(p.sourceId)),
            ],
            kind: "line",
          });
        }
      } else {
        const byClient = new Map<
          string,
          { count: number; annualMinor: number; months: number[] }
        >();
        const entry = (name: string) => {
          const cur = byClient.get(name) ?? {
            count: 0,
            annualMinor: 0,
            months: months.map(() => 0),
          };
          byClient.set(name, cur);
          return cur;
        };
        for (const p of profiles) {
          const cur = entry(clientName(p.clientSourceId));
          cur.count += 1;
          cur.annualMinor += annualOf(p);
        }
        if (showMonths)
          for (const p of all) {
            const annual = monthlyByProfile.get(p.sourceId);
            if (!annual) continue;
            const cur = entry(clientName(p.clientSourceId));
            annual.forEach((a, i) => (cur.months[i] += a));
          }
        for (const [name, c] of Array.from(byClient.entries()).sort(
          (a, b) =>
            b[1].annualMinor - a[1].annualMinor ||
            (b[1].months.at(-1) ?? 0) - (a[1].months.at(-1) ?? 0),
        )) {
          annualMinor += c.annualMinor;
          rows.push({
            label: name,
            cells: [
              `${c.count} profile${c.count === 1 ? "" : "s"}`,
              "",
              "",
              "",
              fromMinor(Math.round(c.annualMinor / 12)),
              fromMinor(c.annualMinor),
              ...monthCells(c.months),
            ],
            kind: "line",
          });
        }
      }
      if (rows.length === 0)
        rows.push({
          label: "No active recurring invoice profiles in this currency",
          cells: ["", "", "", "", "", "", ...emptyMonths],
          kind: "line",
        });
      rows.push({
        label: `Total Recurring Revenue (${currency})`,
        cells: [
          "",
          "",
          "",
          "",
          fromMinor(Math.round(annualMinor / 12)),
          fromMinor(annualMinor),
          ...monthCells(monthTotals),
        ],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: isDetails ? "Recurring Revenue Details" : "Recurring Revenue Annual",
        subtitle: `Active recurring invoice profiles as of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "profile", label: isDetails ? "Profile" : "Profiles" },
          { key: "freq", label: "Frequency" },
          { key: "next", label: "Next Issue" },
          { key: "amount", label: "Amount per Invoice", num: true },
          { key: "mrr", label: "Monthly", num: true },
          { key: "arr", label: "Annualized", num: true },
          ...(showMonths
            ? months.map((m) => ({
                key: `mrr-${m.slice(0, 7)}`,
                label: `MRR ${monthLabel(m)}`,
                num: true,
              }))
            : []),
        ],
        rows,
        // MRR at each month end (the dashboard's chart), in the report's currency.
        mrrByMonth: months.map((end, i) => ({
          month: end.slice(0, 7),
          end,
          label: monthLabel(end),
          mrr: fromMinor(Math.round(monthTotals[i] / 12)),
        })),
        footnotes: [
          "Annualized revenue is each active profile's invoice amount multiplied by how often it is issued in a year.",
          ...(showMonths
            ? [
                "Monthly columns are MRR at each month end, from when each template started, changed, paused or stopped. Templates from before this history was kept count from their create date at their current amount.",
              ]
            : []),
        ],
      };
    }

    case "bank-reconciliation":
    case "bank-reconciliation-summary": {
      // One section per bank account (QA round 2): each account's transactions under its own
      // name. Bank transactions store money out as positive (as bank feeds send it), so amounts
      // are shown the other way round: deposits positive, withdrawals negative.
      const conns = db.select().from(bankConnections).all();
      const txs = db.select().from(bankTransactions).all();
      const activeTxs = txs.filter(
        (t) =>
          (t.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(t.date, period.start, period.end),
      );
      const shown = (t: (typeof activeTxs)[number]) => -n(t.amount);

      // Matched to an expense, or to a payment / other income / bill payment, or marked as a
      // transfer, owner's equity or loan (bank_transaction_matches).
      const otherMatches = new Map(
        db
          .select({
            bankTransactionSourceId: bankTransactionMatches.bankTransactionSourceId,
            matchType: bankTransactionMatches.matchType,
          })
          .from(bankTransactionMatches)
          .all()
          .map((m) => [m.bankTransactionSourceId, m.matchType]),
      );
      const expenseById = new Map(
        db
          .select({
            sourceId: expenses.sourceId,
            vendor: expenses.vendor,
            date: expenses.date,
            amount: expenses.amount,
          })
          .from(expenses)
          .all()
          .map((e) => [e.sourceId, e]),
      );
      const isMatched = (t: (typeof activeTxs)[number]) =>
        Boolean(t.matchedExpenseSourceId) || otherMatches.has(t.sourceId);
      const matchLabel = (t: (typeof activeTxs)[number]) => {
        if (t.matchedExpenseSourceId) {
          const e = expenseById.get(t.matchedExpenseSourceId);
          const what = e ? [e.vendor, (e.date ?? "").slice(0, 10)].filter(Boolean).join(", ") : "";
          return what ? `Matched (expense: ${what})` : "Matched (expense)";
        }
        if (!otherMatches.has(t.sourceId)) return "Unmatched";
        // The record it matches, by name (QA round 3): "Matched (bill payment: Example Landlord,
        // Bill #RENT-01)", "Matched (payment: Acme Inc., Invoice #12)", "Matched (transfer)".
        const kind = (otherMatches.get(t.sourceId) ?? "").replaceAll("_", " ");
        const label = transactionMatch(db, t, baseCurrency)?.label ?? "";
        if (otherMatches.get(t.sourceId) === MULTIPLE_MATCH) return `Matched (${label})`;
        // A transfer recorded with both sides names the other account: "Transfer to Savings".
        if (/^Transfer (to|from) /.test(label))
          return `Matched (${label.toLowerCase().slice(0, 1)}${label.slice(1)})`;
        const at = label.indexOf(" — ");
        return at > 0 ? `Matched (${kind}: ${label.slice(at + 3)})` : `Matched (${kind})`;
      };
      const connName = (c: (typeof conns)[number]) =>
        [c.institutionName, c.accountName, c.accountMask ? `•••• ${c.accountMask}` : ""]
          .filter(Boolean)
          .join(" · ") || "Bank account";

      // The accounts with transactions in this currency in the range, in the order they were
      // added: an account with no activity (a disconnected or unused one) is left out (QA round 3).
      const connById = new Map(conns.map((c) => [c.sourceId, c]));
      const groups = new Map<string, { label: string; txs: typeof activeTxs }>();
      const active = new Set(activeTxs.map((t) => t.bankConnectionSourceId ?? ""));
      for (const c of conns)
        if (active.has(c.sourceId)) groups.set(c.sourceId, { label: connName(c), txs: [] });
      for (const t of activeTxs) {
        const key = t.bankConnectionSourceId ?? "";
        let g = groups.get(key);
        if (!g) {
          const c = connById.get(key);
          g = { label: c ? connName(c) : "Other bank transactions", txs: [] };
          groups.set(key, g);
        }
        g.txs.push(t);
      }

      const rows: ReportRow[] = [];
      const totals = { matched: 0, unmatched: 0, moneyIn: 0, moneyOut: 0, count: 0 };
      for (const g of groups.values()) {
        const matched = g.txs.filter(isMatched);
        const unmatched = g.txs.filter((t) => !isMatched(t));
        const matchedSum = sumMoney(matched.map(shown));
        const unmatchedSum = sumMoney(unmatched.map(shown));
        totals.matched = addMoney(totals.matched, matchedSum);
        totals.unmatched = addMoney(totals.unmatched, unmatchedSum);
        totals.count += g.txs.length;
        for (const t of g.txs) {
          const v = shown(t);
          if (v >= 0) totals.moneyIn = addMoney(totals.moneyIn, v);
          else totals.moneyOut = addMoney(totals.moneyOut, v);
        }
        rows.push(
          { label: g.label, cells: ["", "", "", ""], kind: "section" },
          {
            label: "Matched in the Books",
            cells: [txCount(matched.length), "Matched", matchedSum, 0],
            kind: "line",
            indent: true,
            indentLevel: 1,
          },
          {
            label: "Unmatched / Needs Review",
            cells: [txCount(unmatched.length), "Unmatched", 0, unmatchedSum],
            kind: "line",
            indent: true,
            indentLevel: 1,
          },
          ...[...g.txs]
            .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
            .slice(0, BANK_REC_ROW_LIMIT)
            .map((t) => ({
              label: t.date ?? "",
              cells: [
                t.merchant || t.description || "Bank Transaction",
                matchLabel(t),
                isMatched(t) ? shown(t) : 0,
                isMatched(t) ? 0 : shown(t),
              ],
              kind: "line" as const,
              indent: true,
              indentLevel: 2 as const,
            })),
          // Say so when an account's list is cut short (#378); the totals cover every transaction.
          ...(g.txs.length > BANK_REC_ROW_LIMIT
            ? [
                {
                  label: `Showing the latest ${BANK_REC_ROW_LIMIT} of ${g.txs.length} transactions`,
                  cells: ["", "", "", ""],
                  kind: "line" as const,
                  indent: true,
                  indentLevel: 2 as const,
                },
              ]
            : []),
          {
            label: `Total ${g.label} (${currency})`,
            cells: [`${g.txs.length} total`, "", matchedSum, unmatchedSum],
            kind: "subtotal",
          },
        );
      }
      rows.push({
        label: `Total Bank Transactions (${currency})`,
        cells: [`${totals.count} total`, "", totals.matched, totals.unmatched],
        kind: "total",
        currencySuffix: true,
      });

      const accountsLabel =
        groups.size === 0
          ? conns.length
            ? "Bank accounts"
            : "No bank accounts connected"
          : groups.size === 1
            ? [...groups.values()][0].label
            : `${groups.size} bank accounts`;

      return {
        ...base,
        title: "Bank Reconciliation Summary",
        subtitle: `${accountsLabel} — ${currency}${activeTxs.length === 0 ? " · No bank transactions in this period" : ""}`,
        columns: [
          { key: "date", label: "Date / Category" },
          { key: "merchant", label: "Merchant / Description" },
          { key: "status", label: "Status" },
          { key: "matched", label: "Matched Amount", num: true },
          { key: "unmatched", label: "Unmatched Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Money In", value: totals.moneyIn, isMoney: true },
          { label: "Money Out", value: totals.moneyOut, isMoney: true },
          { label: "Matched in Books", value: totals.matched, isMoney: true },
          { label: "Unmatched Balance", value: totals.unmatched, isMoney: true },
        ],
        footnotes: [
          "Deposits are positive and withdrawals negative. Each bank account is listed on its own; accounts with no transactions in these dates are left out.",
        ],
      };
    }

    case "audit-log": {
      // Only the period's events (the audit trail is kept for years): a day either side for the
      // timezone, then each one is placed exactly below. "~" sorts after any time on the last day.
      // Read newest first, a page at a time: only the events shown are parsed (years of a busy
      // business's audit trail is tens of thousands of events); the rest are only counted.
      const recordFilterEarly = auditRecordFilter(params.record);
      // A later page (cursor paging): only events older than where the last page ended.
      const cursor = decodeAuditCursor(params.cursor);
      const afterCursor = (at: number, key: string) =>
        !cursor || at < cursor.at || (at === cursor.at && key < cursor.key);
      const cursorDay = cursor ? new Date(cursor.at).toISOString().slice(0, 10) : "";
      const eventsWhere = and(
        sql`${appEvents.receivedAt} >= ${shiftIsoDate(period.start, -1)} and ${appEvents.receivedAt} <= ${`${shiftIsoDate(period.end, 1)}~`}`,
        cursorDay ? sql`${appEvents.receivedAt} <= ${`${shiftIsoDate(cursorDay, 1)}~`}` : undefined,
        // One record: its own changes and actions on it (a superset; matched exactly below).
        recordFilterEarly
          ? sql`(cast(json_extract(${appEvents.payloadJson}, '$.audit.sourceId') as text) = ${recordFilterEarly.sourceId} or cast(json_extract(${appEvents.payloadJson}, '$.sourceId') as text) = ${recordFilterEarly.sourceId})`
          : undefined,
      );
      /** Events from `offset` on in the period (by the business's calendar), without parsing them. */
      const countAuditEventsFrom = (offset: number): number => {
        const from = localMidnightUtc(period.start, auditTimeZone);
        const to = localMidnightUtc(shiftIsoDate(period.end, 1), auditTimeZone);
        let n = 0;
        for (const r of db
          .select({ id: appEvents.id, receivedAt: appEvents.receivedAt })
          .from(appEvents)
          .where(eventsWhere)
          .orderBy(desc(appEvents.receivedAt), desc(appEvents.id))
          .limit(1_000_000_000)
          .offset(offset)
          .all()) {
          const at = utcInstant(r.receivedAt ?? "");
          if (at !== null && at >= from && at < to && afterCursor(at, eventKey(r.id))) n += 1;
        }
        return n;
      };
      const eventPage = (offset: number) =>
        db
          .select()
          .from(appEvents)
          .where(eventsWhere)
          .orderBy(desc(appEvents.receivedAt), desc(appEvents.id))
          .limit(AUDIT_EVENT_PAGE)
          .offset(offset)
          .all();
      const ests = db
        .select({
          sourceId: estimates.sourceId,
          auditLogsJson: estimates.auditLogsJson,
          currencyCode: estimates.currencyCode,
          estimateNumber: estimates.estimateNumber,
          organization: estimates.organization,
          status: estimates.status,
          updatedAt: estimates.updatedAt,
        })
        .from(estimates)
        .all();
      const names = userNames(db);
      const auditTimeZone = loadReportBusinessInfo(db).timezone || "UTC";

      type AuditItem = {
        /** The moment it happened (ms), for sorting: every row's time is shown in one timezone. */
        at: number;
        /** Orders items of the same moment (newest first), and marks where a page ends. */
        key: string;
        action: string;
        entity: string;
        actor: string;
        details: string;
      };
      const items: AuditItem[] = [];
      // In the business's timezone, like the record history (#171), and only the chosen period.
      const inAuditPeriod = (when: string) => {
        const at = utcInstant(when);
        if (at === null) return false;
        const day = localDateTimeISO(new Date(at), auditTimeZone).slice(0, 10);
        return day >= period.start && day <= period.end;
      };
      const push = (when: string, key: string, item: Omit<AuditItem, "at" | "key">) => {
        if (!inAuditPeriod(when)) return;
        const at = utcInstant(when)!;
        if (!afterCursor(at, key)) return;
        items.push({ at, key, ...item });
      };

      // One record only (FreshBooks: an invoice's More Actions → View Audit Log).
      const recordFilter = recordFilterEarly;
      const forRecord = (resource: string, sourceId: unknown) =>
        !recordFilter ||
        (resource === recordFilter.resource && String(sourceId) === recordFilter.sourceId);

      // Newest first, so events in the same second keep their order after the (stable) sort below.
      let eventItems = 0;
      let uncounted = 0;
      for (let offset = 0; ; offset += AUDIT_EVENT_PAGE) {
        const page = eventPage(offset);
        if (page.length === 0) break;
        if (eventItems >= AUDIT_LOG_MAX_ROWS && !recordFilter) {
          // The rest are older than every event shown: only counted, by their time.
          uncounted += countAuditEventsFrom(offset);
          break;
        }
        for (const ev of page) {
          const actor = eventActor(ev.payloadJson, names);
          // A change to a financial record (#171): what kind, and each field's old and new value.
          const audit = readAudit(ev.payloadJson);
          if (recordFilter) {
            // Its own changes, and actions on it (say a reminder sent: "invoices.send_reminder").
            const p = isRecord(ev.payloadJson) ? ev.payloadJson : {};
            const matches = audit
              ? forRecord(audit.resource, audit.sourceId)
              : ev.type.startsWith(`${recordFilter.resource}.`) &&
                forRecord(recordFilter.resource, p.sourceId);
            if (!matches) continue;
          }
          if (audit) {
            const label = AUDIT_RESOURCE_LABELS[audit.resource] ?? audit.resource;
            push(ev.receivedAt ?? "", eventKey(ev.id), {
              action: ev.type,
              entity: `${label} #${audit.sourceId} (${AUDIT_ACTION_LABELS[audit.action]})`,
              actor,
              details: describeAudit(audit),
            });
            continue;
          }
          // Readable "Field: before → after" (or "Label: value") instead of the raw payload.
          const details = describeEventPayload(ev.payloadJson);
          push(ev.receivedAt ?? "", eventKey(ev.id), {
            action: ev.type,
            entity: ev.source,
            actor,
            details,
          });
        }
        eventItems = items.length;
        if (page.length < AUDIT_EVENT_PAGE) break;
      }

      // An estimate's own history, as imported from FreshBooks. Entries Freshbos wrote itself (they
      // carry `createdAt`, or `via` for a client accepting in the portal) are already app events
      // above, so they'd show twice.
      for (const est of ests) {
        if (!forRecord("estimates", est.sourceId)) continue;
        const logs = Array.isArray(est.auditLogsJson)
          ? (est.auditLogsJson as Array<Record<string, unknown>>)
          : [];
        for (const [index, l] of logs.entries()) {
          if (l.createdAt !== undefined || l.via !== undefined) continue;
          const amtObj = (l.amount ?? {}) as Record<string, unknown>;
          const code = String(amtObj.code ?? l.currency_code ?? est.currencyCode ?? baseCurrency);
          const amt = n(amtObj.amount);
          const fbUser = l.acting_userid != null ? String(l.acting_userid) : "";
          push(String(l.created_at ?? est.updatedAt ?? ""), `s:${est.sourceId}:${index}`, {
            action: `Estimate ${String(l.event ?? "Updated")}`,
            entity: `Estimate #${est.estimateNumber ?? est.sourceId} (${est.organization || "Client"})`,
            actor: fbUser ? (names.get(fbUser) ?? `FreshBooks user #${fbUser}`) : "System",
            details: `Status: ${String(l.display_status ?? est.status)} · ${storedMoney(amt, code)} ${code}`,
          });
        }
      }

      items.sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));

      const shown = items.slice(0, AUDIT_LOG_MAX_ROWS);
      const rows: ReportRow[] = shown.map((it) => ({
        label: localDateTimeISO(new Date(it.at), auditTimeZone),
        cells: [it.action, it.entity, it.actor, it.details],
        kind: "line",
      }));
      // Events before this page (earlier pages), on it, and after it.
      const before = cursor?.n ?? 0;
      const total = before + items.length + uncounted;
      const fmt = (v: number) => v.toLocaleString("en-US");
      const last = shown.at(-1);
      const nextCursor =
        last && before + shown.length < total
          ? encodeAuditCursor({ n: before + shown.length, at: last.at, key: last.key })
          : undefined;
      const count =
        shown.length < total
          ? `events ${fmt(shown.length ? before + 1 : before)}–${fmt(before + shown.length)} of ${fmt(total)}, newest first`
          : `${fmt(total)} events recorded`;

      return {
        ...base,
        title: "Audit Log",
        subtitle: `System & Accounting Activity Log (${count}) · Times in ${auditTimeZone}`,
        ...(nextCursor ? { nextCursor } : {}),
        columns: [
          { key: "time", label: "Timestamp" },
          { key: "action", label: "Event / Action" },
          { key: "entity", label: "Document / Resource" },
          { key: "actor", label: "User" },
          { key: "details", label: "Details" },
        ],
        rows,
      };
    }

    default:
      return {
        ...base,
        title: titleFromType(type),
        subtitle: "This report has no data for the selected period.",
        columns: [{ key: "label", label: "" }],
        rows: [],
      };
  }
}

/** Most rows the audit log shows at once; the subtitle says when a period holds more. */
export const AUDIT_LOG_MAX_ROWS = 1000;
/** Audit Log events read per statement. */
const AUDIT_EVENT_PAGE = 1000;
/** An app event's key in the Audit Log's order (by id, newest first, among events of one moment). */
const eventKey = (id: number): string => `e:${String(id).padStart(15, "0")}`;

/**
 * Ledger lines the General Ledger and Journal Entry reports list one by one (a response, and the
 * browser table, of every line of years of busy books is tens of megabytes). Past it the General
 * Ledger shows balances by account and the Journal Entry the latest lines; totals count every line.
 */
export const REPORT_LIMITS = { maxLines: 20_000 };

/**
 * A stored time as an instant. App events use ISO strings; FreshBooks-style "YYYY-MM-DD HH:MM:SS"
 * values (imported estimate history, `updatedAt` columns) have no zone and are UTC.
 */
/** The moment (ms) a calendar date starts in `timeZone`. */
function localMidnightUtc(date: string, timeZone: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  const offsetAt = (t: number) => {
    const local = localDateTimeISO(new Date(t), timeZone);
    return Date.parse(`${local.slice(0, 19).replace(" ", "T")}Z`) - t;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t);
  return t;
}

/** `iso` (YYYY-MM-DD) moved by `days`. */
function shiftIsoDate(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function utcInstant(value: string): number | null {
  const v = value.trim();
  if (!v) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(v);
  const iso = v.includes("T") ? v : v.replace(" ", "T");
  const ms = Date.parse(hasZone || iso.length <= 10 ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function titleFromType(type: string): string {
  return type.replaceAll("-", " ").replaceAll(/\b\w/g, (c) => c.toUpperCase());
}
