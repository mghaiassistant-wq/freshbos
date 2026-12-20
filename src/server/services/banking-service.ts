import { and, eq, inArray, sql } from "drizzle-orm";
import { giveNewBankAccountLedgerAccount } from "../banking/ledger-account";
import { nonPrimaryBusinessId } from "../business-context";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnectionCredentials,
  bankConnections,
  bankTransactions,
  businessSettings,
  expenseCategories,
  expenses,
  expenseTaxes,
} from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import {
  currencyMinor,
  formatCurrencyMinor,
  formatMinor,
  inclusiveTaxMinor,
  normalizeMoney,
  parseMinor,
  storedMoney,
} from "../../shared/money";
import { countryToCode } from "../../shared/countries";
import { canonicalUncategorized, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import {
  isBeforeImportFrom,
  normalizeImportFrom,
  plaidDaysRequested,
} from "../../shared/bank-import-from";
import {
  legacySimplefinTransactionId,
  simplefinConnectionId,
  simplefinTransactionId,
} from "../../shared/simplefin-ids";
import {
  forgetBankTransaction,
  isBankTransactionReconciled,
  nonExpenseMatchedTransactionIds,
} from "../repositories/reconciliation-lock";
import {
  assertDateUnlocked,
  bankAccountPosts,
  financialLockDate,
  isDateLocked,
} from "../repositories/lock-date";
import { createTypedResource } from "../repositories/resources";
import { multipleMatchIds } from "../repositories/bank-match-records";
import { lookalikeManualExpense } from "../repositories/expense-duplicates";
import { businessDate, readSettings } from "../settings-store";
import { parseCsvStatement } from "./bank-statement-csv";
import type { AmountSign, CsvStatementParse } from "./bank-statement-csv";

export type MerchantRule = {
  merchantKey: string;
  sampleVendor: string;
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  count: number;
};

export type CategorizationResult = {
  /** Empty string when no category could be determined. */
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  taxAmount1: number;
  confidence: number;
  matchedRule: string;
};

export type ParsedStatementTransaction = {
  fitId: string;
  date: string;
  merchant: string;
  description: string;
  amount: number;
  isCharge: boolean;
  currencyCode: string;
  trnType: string;
  categorySourceId: string;
  categoryName: string;
  taxName1: string;
  taxRate1: number;
  taxAmount1: number;
  confidence: number;
  matchedRule: string;
  isDuplicate?: boolean;
  matchedExpenseSourceId?: string | null;
};

const CATEGORIZER_ID = "expense-categorizer";

// ============================================================================
// Business defaults (currency, tax) come from the user's own settings
// ============================================================================

type BankingDefaults = {
  baseCurrency: string;
  businessName: string;
  businessSourceId: string | null;
  countryCode: string | null;
  /** Only when the user turned it on (settings `banking.extractInclusiveTax`) and set a default tax rate. */
  extractTax: boolean;
  taxName: string;
  taxRate: number;
  taxNumber: string;
  /** Business timezone (IANA). "Today" and bank posting times are dates in this zone, not UTC. */
  timezone: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Worker vars/secrets for the banking integrations (FRESHBOS_ENCRYPTION_KEY, PLAID_*,
 * SIMPLEFIN_ALLOWED_HOSTS). Set from RuntimeEnv.vars by the banking ops; nothing is read from
 * `process.env`.
 */
let envVars: Record<string, string> = {};

export function configureBankingEnv(vars: Record<string, unknown> | undefined): void {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars ?? {})) if (typeof v === "string") out[k] = v;
  envVars = out;
}

function readEnv(name: string): string | undefined {
  const value = envVars[name]?.trim();
  return value ? value : undefined;
}

function businessTimezone(db: DatabaseClient): string {
  const business = readSettings(db).business;
  const tz =
    isRecord(business) && typeof business.timezone === "string" ? business.timezone.trim() : "";
  return tz || "UTC";
}

function getBankingDefaults(db: DatabaseClient): BankingDefaults {
  const row = db.select().from(businessSettings).get();
  // Settings → Banking is stored under raw_json.settings.banking (readSettings also reads older layouts).
  const settings = readSettings(db);
  const banking = isRecord(settings.banking) ? settings.banking : {};
  const taxRate = Number(row?.defaultTaxRate) || 0;
  return {
    baseCurrency: (row?.baseCurrency || EMPTY_BUSINESS_PROFILE.currency).toUpperCase(),
    businessName: row?.companyName ?? "",
    businessSourceId: row?.businessSourceId ?? null,
    countryCode: countryToCode(row?.country),
    extractTax: banking.extractInclusiveTax === true && taxRate > 0,
    taxName: row?.taxName ?? "",
    taxRate,
    taxNumber: row?.taxNumber ?? "",
    timezone: businessTimezone(db),
  };
}

// ============================================================================
// A. Expense categorizer: learns from the user's own categorized expenses
// ============================================================================

/**
 * Region-neutral keyword hints for well-known global vendors. Categories are
 * resolved by NAME against the user's own expense categories; a hint whose
 * categories don't exist is ignored.
 */
const KEYWORD_HINTS: Array<{ keywords: string[]; categoryNames: string[] }> = [
  {
    keywords: [
      "vercel",
      "netlify",
      "cloudflare",
      "digitalocean",
      "heroku",
      "amazon web services",
      "aws",
      "backblaze",
    ],
    categoryNames: ["Hosting", "Software", "Subscriptions"],
  },
  {
    keywords: [
      "github",
      "openai",
      "anthropic",
      "adobe",
      "figma",
      "atlassian",
      "jetbrains",
      "notion",
      "slack",
      "zoom",
    ],
    categoryNames: ["Software", "Subscriptions"],
  },
  {
    keywords: ["dropbox", "google workspace", "microsoft 365", "shopify"],
    categoryNames: ["Subscriptions", "Software"],
  },
  { keywords: ["stripe fee", "paypal fee"], categoryNames: ["Bank Fees", "Merchant Fees"] },
  {
    // The wording banks use for their own charges (QA round 3): "MONTHLY SERVICE FEE", "NSF FEE", …
    keywords: [
      "bank fee",
      "bank charge",
      "service fee",
      "service charge",
      "monthly fee",
      "account fee",
      "maintenance fee",
      "overdraft fee",
      "overdraft charge",
      "overdraft interest",
      "nsf fee",
      "nsf charge",
      "returned item fee",
      "stop payment fee",
      "wire fee",
      "wire transfer fee",
      "atm fee",
      "interac fee",
      "e transfer fee",
      "foreign transaction fee",
      "international transaction fee",
      "cheque fee",
      "check fee",
      "statement fee",
    ],
    categoryNames: ["Bank Fees", "Bank Fees and Charges", "Bank Charges", "Bank Service Charges"],
  },
  {
    keywords: ["uber eats", "doordash", "deliveroo"],
    categoryNames: ["Restaurants/Dining", "Meals", "Meals & Entertainment"],
  },
  { keywords: ["uber", "lyft"], categoryNames: ["Taxi & Parking", "Travel"] },
  { keywords: ["parking"], categoryNames: ["Parking", "Taxi & Parking", "Travel"] },
  {
    keywords: ["hotel", "airbnb", "booking com"],
    categoryNames: ["Hotel/Lodging/Accommodation", "Lodging", "Travel"],
  },
  { keywords: ["airlines", "airways"], categoryNames: ["Airfare", "Travel"] },
  {
    keywords: ["fedex", "ups", "dhl"],
    categoryNames: ["Shipping & Couriers", "Postage", "Shipping"],
  },
];

type CategoryIndex = {
  /** Every category that isn't deleted, hidden ones included (expenses may still use them). */
  nameById: Map<string, string>;
  /** Categories that may be suggested: not hidden (archived) or deleted. */
  idByName: Map<string, string>;
  hiddenIds: Set<string>;
  uncategorizedIds: Set<string>;
  /** The one "Uncategorized Expenses" category (#430), if there is one. */
  uncategorizedId: string | null;
  /** Changes whenever a category is added, renamed, hidden or shown (see buildMerchantModel). */
  fingerprint: string;
};

function loadCategoryIndex(db: DatabaseClient): CategoryIndex {
  const nameById = new Map<string, string>();
  const idByName = new Map<string, string>();
  const hiddenIds = new Set<string>();
  const uncategorizedIds = new Set<string>();
  const parts: string[] = [];
  const all = db.select().from(expenseCategories).all();
  for (const c of all) {
    parts.push(`${c.sourceId}=${c.visibilityState ?? 0}=${c.category ?? ""}`);
    if (!c.sourceId || !c.category || c.visibilityState === 1) continue;
    nameById.set(c.sourceId, c.category);
    if (/^uncategori[sz]ed\b/i.test(c.category.trim())) uncategorizedIds.add(c.sourceId);
    // Hidden categories aren't offered for new expenses, so they're never suggested either.
    if ((c.visibilityState ?? 0) !== 0) {
      hiddenIds.add(c.sourceId);
      continue;
    }
    const key = c.category.trim().toLowerCase();
    if (!idByName.has(key)) idByName.set(key, c.sourceId);
  }
  const uncategorizedId = canonicalUncategorized(all.filter((c) => c.sourceId))?.sourceId ?? null;
  return {
    nameById,
    idByName,
    hiddenIds,
    uncategorizedIds,
    uncategorizedId,
    fingerprint: parts.join("|"),
  };
}

function isUncategorizedId(
  categorySourceId: string | null | undefined,
  index: CategoryIndex,
): boolean {
  return (
    !categorySourceId || !categorySourceId.trim() || index.uncategorizedIds.has(categorySourceId)
  );
}

function uncategorizedResult(index: CategoryIndex): {
  categorySourceId: string;
  categoryName: string;
} {
  const id =
    index.uncategorizedId ?? (index.uncategorizedIds.values().next().value as string | undefined);
  return {
    categorySourceId: id ?? "",
    categoryName: id ? (index.nameById.get(id) ?? UNCATEGORIZED_LABEL) : UNCATEGORIZED_LABEL,
  };
}

type MerchantModelCache = {
  builtAt: number;
  /** The categories the model was built from: hiding or renaming one rebuilds it at once. */
  fingerprint: string;
  rulesMap: Map<string, MerchantRule>;
  sortedRules: MerchantRule[];
  scannedCategorizedExpenses: number;
  categories: CategoryIndex;
};
const modelCache = new WeakMap<object, MerchantModelCache>();

/** Drops the cached merchant model (after a restore replaced the expenses it was built from). */
export function clearMerchantModelCache(db: object): void {
  modelCache.delete(db);
}

export function normalizeMerchantKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .toLowerCase()
    .replaceAll(/\d{4}[x*]{4,}\d{4}|[x*]{4,}\d{4}/gi, " ")
    .replaceAll(/\d+\.\d+\s*[a-z]{3}\s*@\s*[\d.x]+/gi, " ")
    .replaceAll(/https?:\/\/\S+|httpswww\.\S+|www\.\S+/gi, " ")
    .replaceAll(/\b(?:inc|llc|ltd|limited|corp|co|com|net|org|io|gmbh|bv|sarl|pty|plc)\b/gi, " ")
    .replaceAll(/[^a-z0-9\s]/g, " ")
    .replaceAll(/\b\d{3,}\b/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function cleanMerchantDisplayName(raw: string | null | undefined): string {
  if (!raw) return "Merchant";
  const cleaned = raw
    .replaceAll(/\d{4}[X*]{4,}\d{4}|[X*]{4,}\d{4}/gi, "")
    .replaceAll(/\d+\.\d+\s*[A-Z]{3}\s*@\s*[\d.X]+/gi, "")
    .replaceAll(/HTTPSWWW\.\S+/gi, "")
    .replaceAll(/\*{2,}[A-Z0-9-]*/gi, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return cleaned || raw.trim() || "Merchant";
}

/**
 * Back-calculate the tax included in a tax-inclusive amount (e.g. 113.00 at 13% → 13.00), in the
 * currency's minor units (fils for KWD, #460).
 */
export function extractInclusiveTax(
  amount: number | string,
  rate: number,
  currency?: string | null,
): number {
  const minor = Math.abs(currencyMinor(amount, currency));
  if (minor <= 0 || !(rate > 0)) return 0;
  return Number(formatCurrencyMinor(inclusiveTaxMinor(minor, rate), currency));
}

export function buildMerchantModel(db: DatabaseClient, forceRebuild = false) {
  const categories = loadCategoryIndex(db);
  const fingerprint = categories.fingerprint;
  const cachedModel = modelCache.get(db);
  if (
    cachedModel &&
    !forceRebuild &&
    cachedModel.fingerprint === fingerprint &&
    Date.now() - cachedModel.builtAt < 30_000
  ) {
    return {
      rulesMap: cachedModel.rulesMap,
      sortedRules: cachedModel.sortedRules,
      totalRules: cachedModel.rulesMap.size,
      scannedCategorizedExpenses: cachedModel.scannedCategorizedExpenses,
      sampleRules: cachedModel.sortedRules.slice(0, 25),
      categories: cachedModel.categories,
    };
  }

  const allExpenses = db
    .select({
      sourceId: expenses.sourceId,
      vendor: expenses.vendor,
      notes: expenses.notes,
      categorySourceId: expenses.categorySourceId,
      visibilityState: expenses.visibilityState,
    })
    .from(expenses)
    .all();

  // Tax learned from the user's own expenses (used only when tax extraction is on).
  const taxByExpenseId = new Map<string, { taxName: string; taxRate: number }>();
  for (const t of db.select().from(expenseTaxes).all()) {
    const rate = Number(t.taxPercent);
    if (t.expenseSourceId && !taxByExpenseId.has(t.expenseSourceId) && rate > 0) {
      taxByExpenseId.set(t.expenseSourceId, { taxName: t.taxName ?? "", taxRate: rate });
    }
  }

  const tally = new Map<
    string,
    {
      sampleVendor: string;
      countsByCat: Map<string, { count: number; taxName1: string; taxRate1: number }>;
      totalCount: number;
    }
  >();

  let scannedCategorizedExpenses = 0;

  for (const exp of allExpenses) {
    if (exp.visibilityState === 1) continue;
    const catId = exp.categorySourceId;
    if (!catId || isUncategorizedId(catId, categories) || !categories.nameById.has(catId)) continue;
    scannedCategorizedExpenses++;
    // Expenses filed under a hidden category keep it, but it isn't learned as a suggestion.
    if (categories.hiddenIds.has(catId)) continue;

    const rawVendor = exp.vendor?.trim() || "";
    const key = normalizeMerchantKey(rawVendor) || normalizeMerchantKey(exp.notes?.slice(0, 40));
    if (!key || key.length < 2) continue;

    let entry = tally.get(key);
    if (!entry) {
      entry = { sampleVendor: rawVendor || key, countsByCat: new Map(), totalCount: 0 };
      tally.set(key, entry);
    }
    entry.totalCount++;

    const taxInfo = taxByExpenseId.get(exp.sourceId) ?? { taxName: "", taxRate: 0 };
    const catStats = entry.countsByCat.get(catId) ?? {
      count: 0,
      taxName1: taxInfo.taxName,
      taxRate1: taxInfo.taxRate,
    };
    catStats.count++;
    entry.countsByCat.set(catId, catStats);
  }

  const rulesMap = new Map<string, MerchantRule>();
  for (const [merchantKey, entry] of tally.entries()) {
    let best: { catId: string; count: number; taxName1: string; taxRate1: number } | null = null;
    for (const [catId, stats] of entry.countsByCat.entries()) {
      if (!best || stats.count > best.count) best = { catId, ...stats };
    }
    if (!best) continue;
    rulesMap.set(merchantKey, {
      merchantKey,
      sampleVendor: entry.sampleVendor,
      categorySourceId: best.catId,
      categoryName: categories.nameById.get(best.catId) ?? "",
      taxName1: best.taxName1,
      taxRate1: best.taxRate1,
      count: entry.totalCount,
    });
  }

  const sortedRules = Array.from(rulesMap.values()).sort((a, b) => b.count - a.count);
  modelCache.set(db, {
    builtAt: Date.now(),
    fingerprint,
    rulesMap,
    sortedRules,
    scannedCategorizedExpenses,
    categories,
  });

  return {
    rulesMap,
    sortedRules,
    totalRules: rulesMap.size,
    scannedCategorizedExpenses,
    sampleRules: sortedRules.slice(0, 25),
    categories,
  };
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Plaid's personal_finance_category (https://plaid.com/docs/api/products/transactions/#transactions-sync-response-added-personal-finance-category). */
export type PlaidCategory = { primary?: string | null; detailed?: string | null };

/** Category names (the user's own, by name) for Plaid's spending categories; most specific first. */
const PLAID_CATEGORY_NAMES: Record<string, string[]> = {
  FOOD_AND_DRINK: ["Restaurants/Dining", "Meals", "Meals & Entertainment"],
  ENTERTAINMENT: ["Meals & Entertainment", "Entertainment"],
  TRAVEL: ["Travel"],
  TRAVEL_FLIGHTS: ["Airfare", "Travel"],
  TRAVEL_LODGING: ["Hotel/Lodging/Accommodation", "Lodging", "Travel"],
  TRANSPORTATION: ["Taxi & Parking", "Car & Truck Expenses", "Travel"],
  BANK_FEES: ["Bank Fees"],
  RENT_AND_UTILITIES: ["Utilities"],
  RENT_AND_UTILITIES_RENT: ["Rent", "Rent or Lease"],
  RENT_AND_UTILITIES_TELEPHONE: ["Telephone & Internet", "Telephone", "Utilities"],
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: ["Telephone & Internet", "Internet", "Utilities"],
  GENERAL_MERCHANDISE_OFFICE_SUPPLIES: ["Office Supplies", "Supplies"],
  GENERAL_MERCHANDISE_ELECTRONICS: ["Equipment", "Office Supplies"],
  GENERAL_SERVICES_INSURANCE: ["Insurance"],
  GENERAL_SERVICES_ACCOUNTING_AND_FINANCIAL_PLANNING: ["Professional Services"],
  GENERAL_SERVICES_CONSULTING_AND_LEGAL: ["Professional Services", "Legal Fees"],
  GENERAL_SERVICES_POSTAGE_AND_SHIPPING: ["Shipping & Couriers", "Postage", "Shipping"],
};

function plaidCategoryNames(category: PlaidCategory | null | undefined): string[] | null {
  if (!category) return null;
  return (
    (category.detailed && PLAID_CATEGORY_NAMES[category.detailed]) ||
    (category.primary && PLAID_CATEGORY_NAMES[category.primary]) ||
    null
  );
}

/** Plaid categories for money that moves between accounts or comes in, not spending. */
const NOT_SPENDING_PLAID_CATEGORIES: Record<string, string> = {
  TRANSFER_IN: "transfer",
  TRANSFER_OUT: "transfer",
  LOAN_PAYMENTS: "loan or card payment",
  LOAN_DISBURSEMENTS: "loan",
  INCOME: "income",
};

/** Bank descriptions of transfers and card payments (when the feed gives no category). */
const TRANSFER_TEXT =
  /\b(?:transfer|xfer|trnsfr)\b|credit card(?: \d+)? payment|card payment|automatic payment|autopay|payment[ -]+thank|paiement merci|loan payment|mortgage payment/i;

/**
 * Why money leaving an account shouldn't become an expense automatically, or null when it looks
 * like spending: transfers between accounts, credit card and loan payments, income, and anything on a
 * loan or investment account. Those stay unmatched in Banking for review (match them as a transfer,
 * or create an expense by hand), so the same money isn't counted twice (FreshBooks: credit card
 * payments "can be deleted, or marked as transfer"; https://support.freshbooks.com/hc/en-us/articles/360033417072).
 */
export function autoExpenseSkipReason(input: {
  description?: string | null;
  merchant?: string | null;
  plaidCategory?: PlaidCategory | null;
  /** Plaid's older category list, e.g. ["Transfer", "Debit"] or ["Payment", "Credit Card"]. */
  legacyCategory?: string[] | null;
  /** Plaid account type of the account ("loan", "investment"...). */
  accountType?: string | null;
}): string | null {
  if (input.accountType === "loan" || input.accountType === "investment")
    return `${input.accountType} account`;
  const primary = input.plaidCategory?.primary;
  if (primary && NOT_SPENDING_PLAID_CATEGORIES[primary])
    return NOT_SPENDING_PLAID_CATEGORIES[primary];
  const [top, sub] = input.legacyCategory ?? [];
  if (top === "Transfer") return "transfer";
  if (top === "Payment" && (sub === "Credit Card" || sub === "Loan")) return "loan or card payment";
  // A spending category from Plaid outranks the wording.
  if (primary) return null;
  const text = `${input.merchant ?? ""} ${input.description ?? ""}`;
  return TRANSFER_TEXT.test(text) ? "transfer" : null;
}

/**
 * Its expense, or the record it was matched to, was deleted: no expense is booked for it behind the
 * user's back. "Create expense" still can, and restoring the record matches it again.
 */
function recordWasDeleted(rawJson: unknown): boolean {
  return isRecord(rawJson) && Boolean(rawJson.deletedExpenseSourceId ?? rawJson.deletedMatch);
}

/** The type of an account whose feed gives only its name (SimpleFIN). */
export function guessAccountType(name: string): "checking" | "savings" | "credit_card" {
  if (/\bsavings?\b/i.test(name)) return "savings";
  if (/\b(checking|chequing|debit|prepaid|check ?card)\b/i.test(name)) return "checking";
  return /\b(credit[ -]?card|visa|master ?card|amex|american express)\b/i.test(name)
    ? "credit_card"
    : "checking";
}

/** The reason stored on a bank transaction that was held back from becoming an expense. */
export function reviewReasonOf(rawJson: unknown): string | null {
  const raw = isRecord(rawJson) ? rawJson : {};
  return typeof raw.reviewReason === "string" && raw.reviewReason ? raw.reviewReason : null;
}

/** The review reason of a charge held back because an expense entered by hand looks like it. */
export const POSSIBLE_DUPLICATE_REASON = "possible duplicate";

/**
 * A bank charge that would become an expense, checked against the expenses entered by hand (#301):
 * when one looks like the same spending, the line is held for review (reviewReason "possible
 * duplicate") with that expense suggested as its match, instead of booking the money twice. Returns
 * the raw JSON fields to store on the transaction, or null when nothing looks like it.
 */
export function duplicateHold(
  db: DatabaseClient,
  tx: { date: string | null; amount: number; currencyCode: string; merchant: string | null },
): Record<string, unknown> | null {
  const match = lookalikeManualExpense(db, tx);
  if (!match) return null;
  return {
    reviewReason: POSSIBLE_DUPLICATE_REASON,
    suggestedExpenseSourceId: match.sourceId,
    suggestedExpense: {
      vendor: match.vendor,
      date: match.date,
      amount: match.amount,
      score: match.score,
      reasons: match.reasons,
    },
  };
}

export function categorizeTransaction(
  db: DatabaseClient,
  input: {
    merchant?: string | null;
    description?: string | null;
    amount?: number | string | null;
    currencyCode?: string | null;
    /** Plaid's personal_finance_category, when the bank feed sent one. */
    plaidCategory?: PlaidCategory | null;
  },
): CategorizationResult {
  const model = buildMerchantModel(db);
  const defaults = getBankingDefaults(db);
  const amount = input.amount ?? 0;

  const withTax = (
    category: { categorySourceId: string; categoryName: string },
    learned: { taxName1: string; taxRate1: number } | null,
    confidence: number,
    matchedRule: string,
  ): CategorizationResult => {
    const rate = defaults.extractTax
      ? learned && learned.taxRate1 > 0
        ? learned.taxRate1
        : defaults.taxRate
      : 0;
    const name =
      rate > 0
        ? learned && learned.taxRate1 > 0 && learned.taxName1
          ? learned.taxName1
          : defaults.taxName
        : "";
    return {
      ...category,
      taxName1: name,
      taxRate1: rate,
      taxAmount1: extractInclusiveTax(amount, rate, input.currencyCode),
      confidence,
      matchedRule,
    };
  };

  const rawMerchant = (input.merchant ?? "").trim();
  const rawDesc = (input.description ?? "").trim();
  const normMerchant = normalizeMerchantKey(rawMerchant);
  const normDesc = normalizeMerchantKey(rawDesc);

  // 1. Exact normalized merchant key learned from the user's history
  if (normMerchant && model.rulesMap.has(normMerchant)) {
    const rule = model.rulesMap.get(normMerchant)!;
    return withTax(
      rule,
      rule,
      Math.min(0.99, 0.88 + Math.min(rule.count, 20) * 0.005),
      `merchant:${rule.merchantKey}`,
    );
  }

  // 2. Substring match against the user's learned merchants (minimum 3 chars)
  const hay = `${normMerchant} ${normDesc}`.trim();
  if (hay.length >= 3) {
    for (const rule of model.sortedRules) {
      if (rule.merchantKey.length >= 3 && hay.includes(rule.merchantKey)) {
        return withTax(
          rule,
          rule,
          Math.min(0.92, 0.78 + Math.min(rule.count, 15) * 0.008),
          `historical:${rule.merchantKey}`,
        );
      }
    }
  }

  // 3. Plaid's own category, resolved against the user's category names
  const fromPlaid = plaidCategoryNames(input.plaidCategory);
  if (fromPlaid) {
    const categoryName = fromPlaid.find((name) =>
      model.categories.idByName.has(name.toLowerCase()),
    );
    if (categoryName) {
      const categorySourceId = model.categories.idByName.get(categoryName.toLowerCase())!;
      return withTax(
        {
          categorySourceId,
          categoryName: model.categories.nameById.get(categorySourceId) ?? categoryName,
        },
        null,
        0.7,
        `plaid:${input.plaidCategory?.detailed || input.plaidCategory?.primary}`,
      );
    }
  }

  // 4. Generic keyword hints, resolved against the user's own category names
  for (const hint of KEYWORD_HINTS) {
    const keyword = hint.keywords.find((k) => new RegExp(`\\b${escapeRegExp(k)}\\b`).test(hay));
    if (!keyword) continue;
    const categoryName = hint.categoryNames.find((name) =>
      model.categories.idByName.has(name.toLowerCase()),
    );
    if (!categoryName) continue;
    const categorySourceId = model.categories.idByName.get(categoryName.toLowerCase())!;
    return withTax(
      {
        categorySourceId,
        categoryName: model.categories.nameById.get(categorySourceId) ?? categoryName,
      },
      null,
      0.8,
      `keyword:${keyword}`,
    );
  }

  // 5. No confident match: leave it uncategorized for the user to review.
  return withTax(uncategorizedResult(model.categories), null, 0, "none");
}

export function getExpenseCategorizerStats(db: DatabaseClient) {
  const model = buildMerchantModel(db);
  const defaults = getBankingDefaults(db);
  const allExpenses = db
    .select({
      sourceId: expenses.sourceId,
      categorySourceId: expenses.categorySourceId,
      visibilityState: expenses.visibilityState,
    })
    .from(expenses)
    .all()
    .filter((e) => e.visibilityState !== 1);

  const uncategorizedExpenses = allExpenses.filter((e) =>
    isUncategorizedId(e.categorySourceId, model.categories),
  ).length;

  const allBankTxs = db.select().from(bankTransactions).all();
  const matchedBankTxs = allBankTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length;
  const taxRowsCount = db.select().from(expenseTaxes).all().length;

  const taxSentence = defaults.extractTax
    ? ` Included ${defaults.taxName || "tax"} is extracted at ${defaults.taxRate}%.`
    : " Tax extraction is off.";

  return {
    connected: true,
    appId: CATEGORIZER_ID,
    name: `${APP_NAME} expense categorizer`,
    description: `Suggests categories for bank transactions based on your ${model.scannedCategorizedExpenses} categorized expenses.${taxSentence}`,
    extractTax: defaults.extractTax,
    taxName: defaults.extractTax ? defaults.taxName : "",
    taxRate: defaults.extractTax ? defaults.taxRate : 0,
    taxNumber: defaults.taxNumber,
    totalExpenses: allExpenses.length,
    categorizedExpenses: allExpenses.length - uncategorizedExpenses,
    uncategorizedExpenses,
    expenseTaxRowsCount: taxRowsCount,
    bankTransactionsCount: allBankTxs.length,
    matchedBankTransactionsCount: matchedBankTxs,
    unmatchedBankTransactionsCount: allBankTxs.length - matchedBankTxs,
    rulesCount: model.totalRules,
    sampleRules: model.sampleRules,
  };
}

export function runExpenseCategorizer(
  db: DatabaseClient,
  opts?: { dryRun?: boolean; backfillTaxes?: boolean },
) {
  const dryRun = Boolean(opts?.dryRun);
  const defaults = getBankingDefaults(db);
  // Tax rows are only ever added when the user explicitly enabled tax extraction.
  const backfillTaxes = opts?.backfillTaxes === true && defaults.extractTax;
  const model = buildMerchantModel(db, true);

  const allExpenses = db.select().from(expenses).all();
  const hasTaxSet = new Set(
    db
      .select()
      .from(expenseTaxes)
      .all()
      .map((t) => t.expenseSourceId),
  );

  let scannedExpenses = 0;
  let categorizedCount = 0;
  let taxBackfilledCount = 0;
  const categorizedItems: Array<{
    sourceId: string;
    vendor: string | null;
    amount: string | null;
    categorySourceId: string;
    categoryName: string;
    taxAmount1: number;
    matchedRule: string;
  }> = [];

  const nowFb = new Date().toISOString().replace("T", " ").slice(0, 19);

  for (const exp of allExpenses) {
    if (exp.visibilityState === 1) continue;
    // Lock Date (#211): a new category or tax changes a closed period's posting; leave it alone.
    if (isDateLocked(db, exp.date)) continue;
    scannedExpenses++;

    const isUncategorized = isUncategorizedId(exp.categorySourceId, model.categories);
    const pred = categorizeTransaction(db, {
      merchant: exp.vendor,
      description: exp.notes,
      amount: exp.amount,
      currencyCode: exp.currencyCode,
    });
    const hasPrediction =
      Boolean(pred.categorySourceId) && !isUncategorizedId(pred.categorySourceId, model.categories);

    if (isUncategorized && hasPrediction) {
      categorizedCount++;
      categorizedItems.push({
        sourceId: exp.sourceId,
        vendor: exp.vendor,
        amount: exp.amount,
        categorySourceId: pred.categorySourceId,
        categoryName: pred.categoryName,
        taxAmount1: pred.taxAmount1,
        matchedRule: pred.matchedRule,
      });

      if (!dryRun) {
        const rawObj = isRecord(exp.rawJson) ? exp.rawJson : {};
        db.update(expenses)
          .set({
            categorySourceId: pred.categorySourceId,
            updatedAt: nowFb,
            rawJson: {
              ...rawObj,
              categoryid: Number(pred.categorySourceId) || pred.categorySourceId,
              category_name: pred.categoryName,
              autoCategorizedBy: CATEGORIZER_ID,
              matchedRule: pred.matchedRule,
              // The categorizer's own change isn't the user's edit (see bank account removal).
              ...(isRecord(rawObj.bankImport) &&
              (rawObj.bankImport.categorySourceId ?? null) === (exp.categorySourceId ?? null)
                ? { bankImport: { ...rawObj.bankImport, categorySourceId: pred.categorySourceId } }
                : {}),
            },
          })
          .where(eq(expenses.sourceId, exp.sourceId))
          .run();
      }
    }

    if (
      backfillTaxes &&
      pred.taxAmount1 > 0 &&
      !hasTaxSet.has(exp.sourceId) &&
      Number(exp.amount) > 0
    ) {
      taxBackfilledCount++;
      if (!dryRun) {
        db.insert(expenseTaxes)
          .values({
            expenseSourceId: exp.sourceId,
            slot: 1,
            taxName: pred.taxName1,
            taxPercent: String(pred.taxRate1),
            taxAmount: storedMoney(pred.taxAmount1, exp.currencyCode || defaults.baseCurrency),
            currencyCode: exp.currencyCode || defaults.baseCurrency,
          })
          .run();
        hasTaxSet.add(exp.sourceId);
      }
    }
  }

  // Also scan bank transactions: record a prediction and create expenses for unmatched charges
  const connectionsById = new Map(
    db
      .select()
      .from(bankConnections)
      .all()
      .map((c) => [c.sourceId, c]),
  );
  let bankTransactionsCategorized = 0;
  // Transactions matched to a payment or marked as a transfer, owner's equity or loan never become expenses.
  const otherwiseMatched = nonExpenseMatchedTransactionIds(db);
  for (const tx of db.select().from(bankTransactions).all()) {
    if (otherwiseMatched.has(tx.sourceId)) continue;
    const rawObj = isRecord(tx.rawJson) ? tx.rawJson : {};
    // Nothing left to do for a transaction that already has a prediction recorded (even "no
    // category") and either has its expense or is a credit (credits never become expenses).
    const predicted =
      rawObj.predictedCategorySourceId !== undefined && rawObj.predictedCategorySourceId !== null;
    if (predicted && (tx.matchedExpenseSourceId || !(Number(tx.amount) > 0))) continue;
    const pred = categorizeTransaction(db, {
      merchant: tx.merchant,
      description: tx.description,
      amount: tx.amount,
      currencyCode: tx.currencyCode,
    });
    bankTransactionsCategorized++;
    if (dryRun) continue;

    let matchedExpId = tx.matchedExpenseSourceId;
    let hold: Record<string, unknown> | null = null;
    // A transfer or card payment held back for review stays unmatched.
    const conn = tx.bankConnectionSourceId
      ? connectionsById.get(tx.bankConnectionSourceId)
      : undefined;
    if (
      !matchedExpId &&
      Number(tx.amount) > 0 &&
      !reviewReasonOf(tx.rawJson) &&
      !recordWasDeleted(tx.rawJson) &&
      canAutoCreateExpense(db, tx.date)
    ) {
      // An expense entered by hand for the same spending: held with a Match suggestion (#301).
      hold = duplicateHold(db, {
        date: tx.date,
        amount: Math.abs(Number(tx.amount)),
        currencyCode: tx.currencyCode || conn?.currencyCode || defaults.baseCurrency,
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
      });
    }
    if (
      !hold &&
      !matchedExpId &&
      Number(tx.amount) > 0 &&
      !reviewReasonOf(tx.rawJson) &&
      !recordWasDeleted(tx.rawJson) &&
      canAutoCreateExpense(db, tx.date)
    ) {
      matchedExpId = createExpenseFromBankTx(db, {
        txSourceId: tx.sourceId,
        date: tx.date || todayISO(defaults.timezone),
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
        description: tx.description || tx.merchant || "",
        amount: Math.abs(Number(tx.amount)),
        currencyCode: tx.currencyCode || conn?.currencyCode || defaults.baseCurrency,
        bankName: conn?.institutionName ?? null,
        accountName: conn?.accountName ?? null,
        categorization: pred,
      });
    }
    db.update(bankTransactions)
      .set({
        status: matchedExpId ? "imported" : tx.status,
        matchedExpenseSourceId: matchedExpId,
        rawJson: {
          ...rawObj,
          predictedCategorySourceId: pred.categorySourceId,
          predictedCategoryName: pred.categoryName,
          taxName1: pred.taxName1,
          taxRate1: pred.taxRate1,
          taxAmount1: pred.taxAmount1,
          matchedRule: pred.matchedRule,
          ...hold,
        },
      })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
  }

  if (!dryRun) buildMerchantModel(db, true);

  return {
    ok: true,
    dryRun,
    scannedExpenses,
    categorizedCount,
    taxBackfilledCount,
    bankTransactionsCategorized,
    rulesCount: model.totalRules,
    sampleRules: model.sampleRules.slice(0, 15),
    categorizedItems: categorizedItems.slice(0, 50),
  };
}

/**
 * The one "Uncategorized Expenses" category (#430), created the first time an imported expense
 * needs it. An existing category named Uncategorized (or FreshBooks' Uncategorized Expenses) is
 * used rather than adding another.
 */
export function uncategorizedCategoryId(db: DatabaseClient): string {
  const existing = canonicalUncategorized(
    db
      .select()
      .from(expenseCategories)
      .all()
      .filter((c) => c.sourceId),
  );
  if (existing) return existing.sourceId;
  const created = createTypedResource(db, "expenseCategories", {
    category: UNCATEGORIZED_LABEL,
  }) as { sourceId?: string } | undefined;
  clearMerchantModelCache(db);
  return String(created?.sourceId ?? "");
}

export function createExpenseFromBankTx(
  db: DatabaseClient,
  opts: {
    txSourceId: string;
    date: string;
    merchant: string;
    description: string;
    amount: number;
    currencyCode: string;
    bankName: string | null;
    accountName: string | null;
    categorization: CategorizationResult;
  },
): string {
  // Lock Date (#211): every expense made from a bank line passes here, so none lands in a closed
  // period. Automatic callers check `canAutoCreateExpense` first and leave such lines unmatched.
  assertDateUnlocked(db, opts.date, "expense");
  // "local-" ids mark records created in Freshbos; FreshBooks imports never touch them.
  const expId = `local-bank-${crypto.randomUUID()}`;
  const nowFb = new Date().toISOString().replace("T", " ").slice(0, 19);
  // In the transaction currency's decimals: a KWD line keeps its fils (#460).
  const amtStr = storedMoney(Math.abs(Number(opts.amount) || 0), opts.currencyCode);
  // An expense always gets a category: without a match, "Uncategorized Expenses" (the categorizer
  // keeps trying to place those).
  const categorySourceId =
    opts.categorization.categorySourceId || uncategorizedCategoryId(db) || null;
  const categoryName = opts.categorization.categorySourceId
    ? opts.categorization.categoryName
    : UNCATEGORIZED_LABEL;
  const hasTax = opts.categorization.taxAmount1 > 0;
  const taxAmtStr = storedMoney(opts.categorization.taxAmount1, opts.currencyCode);

  const rawJson: Record<string, unknown> = {
    id: expId,
    expenseid: expId,
    categoryid: categorySourceId,
    category_name: categoryName,
    vendor: opts.merchant,
    notes: opts.description,
    date: opts.date,
    amount: { amount: amtStr, code: opts.currencyCode },
    currency_code: opts.currencyCode,
    bank_name: opts.bankName,
    account_name: opts.accountName,
    transactionid: opts.txSourceId,
    status: 0,
    vis_state: 0,
    updated: nowFb,
    autoCategorizedBy: CATEGORIZER_ID,
    matchedRule: opts.categorization.matchedRule,
    // What the import wrote: removing the bank account deletes the expense only while it still matches.
    bankImport: {
      vendor: opts.merchant,
      notes: opts.description,
      amount: amtStr,
      date: opts.date,
      currencyCode: opts.currencyCode,
      categorySourceId,
    },
  };
  if (hasTax) {
    rawJson.taxName1 = opts.categorization.taxName1;
    rawJson.taxPercent1 = String(opts.categorization.taxRate1);
    rawJson.taxAmount1 = { amount: taxAmtStr, code: opts.currencyCode };
  }

  db.insert(expenses)
    .values({
      sourceId: expId,
      categorySourceId,
      transactionSourceId: opts.txSourceId,
      vendor: opts.merchant,
      notes: opts.description,
      currencyCode: opts.currencyCode,
      amount: amtStr,
      date: opts.date,
      bankName: opts.bankName,
      accountName: opts.accountName,
      status: 0,
      compoundedTax: false,
      fromBulkImport: true,
      billable: false,
      hasReceipt: false,
      includeReceipt: false,
      isCogs: false,
      isDuplicate: false,
      updatedAt: nowFb,
      visibilityState: 0,
      rawJson,
    })
    .run();

  if (hasTax) {
    db.insert(expenseTaxes)
      .values({
        expenseSourceId: expId,
        slot: 1,
        taxName: opts.categorization.taxName1,
        taxPercent: String(opts.categorization.taxRate1),
        taxAmount: taxAmtStr,
        currencyCode: opts.currencyCode,
      })
      .run();
  }

  return expId;
}

/**
 * Whether an import, sync or the categorizer may turn a bank charge dated `date` into an expense on
 * its own. Not inside the locked period (Settings → Accounting → Lock Date): like FreshBooks, closed
 * books take no new transactions, so the line is kept unmatched for review instead.
 */
export function canAutoCreateExpense(db: DatabaseClient, date: string | null | undefined): boolean {
  return !isDateLocked(db, date);
}

/** Stable de-duplication signature for a statement line (minor units, no float rounding). */
function statementSignature(
  date: string | null | undefined,
  amount: number | string | null | undefined,
  merchant: string | null | undefined,
) {
  return `${date ?? ""}|${Math.abs(parseMinor(amount ?? 0, 3))}|${normalizeMerchantKey(merchant)}`;
}

function slugify(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
}

// ============================================================================
// B. OFX / QFX / QBO & CSV Statement Parser
// ============================================================================

function normalizeDateString(raw: string, timeZone: string): string {
  const s = (raw || "").trim();
  if (!s) return todayISO(timeZone);

  // OFX YYYYMMDD[HHMMSS...]
  const ofxMatch = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (ofxMatch) {
    return `${ofxMatch[1]}-${ofxMatch[2]}-${ofxMatch[3]}`;
  }

  // ISO YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, "0")}-${isoMatch[3].padStart(2, "0")}`;
  }

  // DD.MM.YYYY (dotted dates are day-first)
  const dotMatch = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/);
  if (dotMatch) {
    const year = dotMatch[3].length === 2 ? `20${dotMatch[3]}` : dotMatch[3];
    return `${year}-${dotMatch[2].padStart(2, "0")}-${dotMatch[1].padStart(2, "0")}`;
  }

  // MM/DD/YYYY or DD/MM/YYYY
  const slashMatch = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (slashMatch) {
    let year = slashMatch[3];
    if (year.length === 2) year = `20${year}`;
    const p1 = Number(slashMatch[1]);
    const p2 = Number(slashMatch[2]);
    // If p1 > 12, it's DD/MM/YYYY
    const month = p1 > 12 ? p2 : p1;
    const day = p1 > 12 ? p1 : p2;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return todayISO(timeZone, parsed);
  }
  return todayISO(timeZone);
}

/** OFX transaction types that are money in, used only when a file's amounts carry no sign. */
const OFX_MONEY_IN_TYPES = new Set(["CREDIT", "DEP", "DIRECTDEP", "INT", "DIV"]);

function extractOfxTag(block: string, tag: string): string | null {
  // Closed XML style <TAG>val</TAG> or SGML style <TAG>val\n
  const closedRe = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const closedMatch = block.match(closedRe);
  if (closedMatch) return closedMatch[1].trim();

  const sgmlRe = new RegExp(`<${tag}>([^<\\r\\n]+)`, "i");
  const sgmlMatch = block.match(sgmlRe);
  if (sgmlMatch) return sgmlMatch[1].trim();

  return null;
}

/** The account a statement goes into: the chosen connection, else one named after the bank and account. */
function statementConnectionSourceId(
  payload: { bankConnectionSourceId?: string; institutionName?: string; accountName?: string },
  bankId: string | null,
  accountId: string | null,
): string {
  if (payload.bankConnectionSourceId) return payload.bankConnectionSourceId;
  const instName = payload.institutionName || bankId || "Bank statement";
  return `statement:${slugify(instName) || "bank"}:${slugify(payload.accountName ?? accountId) || "account"}`;
}

/** The statement's own ID of a stored transaction (its FITID), which is unique only within its account. */
function bankTxFitId(tx: { sourceId: string; rawJson: unknown }): string {
  const raw = isRecord(tx.rawJson) ? tx.rawJson : {};
  return typeof raw.fit_id === "string" && raw.fit_id ? raw.fit_id : tx.sourceId;
}

export function parseStatementRaw(
  db: DatabaseClient,
  payload: {
    content: string;
    filename?: string;
    format?: string;
    defaultCurrency?: string;
    bankConnectionSourceId?: string;
    institutionName?: string;
    accountName?: string;
    amountSign?: AmountSign;
  },
): {
  formatDetected: "ofx" | "csv";
  /** The account the statement is (or will be) imported into; duplicates are checked against it. */
  bankConnectionSourceId: string;
  currencyCode: string;
  accountId: string | null;
  bankId: string | null;
  ledgerBalance: number | null;
  /** CSV only: how a single Amount column was read (see parseCsvStatement). */
  amountSign?: CsvStatementParse["amountSign"];
  transactions: ParsedStatementTransaction[];
} {
  const content = (payload.content || "").trim();
  const statementTz = businessTimezone(db);
  const ext = (payload.filename || "").toLowerCase();
  const isOfx =
    payload.format === "ofx" ||
    payload.format === "qfx" ||
    payload.format === "qbo" ||
    ext.endsWith(".ofx") ||
    ext.endsWith(".qfx") ||
    ext.endsWith(".qbo") ||
    /<OFX/i.test(content) ||
    /<STMTTRN>/i.test(content) ||
    /OFXHEADER:/i.test(content);

  const accountId = isOfx ? extractOfxTag(content, "ACCTID") : null;
  const bankId = isOfx ? extractOfxTag(content, "BANKID") || extractOfxTag(content, "ORG") : null;
  const bankConnectionSourceId = statementConnectionSourceId(payload, bankId, accountId);

  // Duplicates are looked up within this account only: OFX FITIDs (and our CSV row IDs) are unique
  // per account, so another account's statement may reuse them for different transactions.
  const existingBankTxs = db.select().from(bankTransactions).all();
  const existingExpenses = db.select().from(expenses).all();
  const txById = new Map(existingBankTxs.map((tx) => [tx.sourceId, tx]));

  const existingByFitId = new Map<string, { txId?: string; expId?: string }>();
  const existingBySig = new Map<string, { txId?: string; expId?: string }>();

  for (const tx of existingBankTxs) {
    if (tx.bankConnectionSourceId !== bankConnectionSourceId) continue;
    const entry = { txId: tx.sourceId, expId: tx.matchedExpenseSourceId ?? undefined };
    existingByFitId.set(bankTxFitId(tx), entry);
    const sig = statementSignature(tx.date, tx.amount, tx.merchant || tx.description);
    existingBySig.set(sig, entry);
  }
  // One of several records of another transaction: it is accounted for already.
  const matchedWithOthers = new Set(multipleMatchIds(db, "expense"));
  for (const exp of existingExpenses) {
    if (exp.visibilityState === 1 || matchedWithOthers.has(exp.sourceId)) continue;
    if (exp.transactionSourceId) {
      const tx = txById.get(exp.transactionSourceId);
      // An expense made from another account's transaction is never a match for this account.
      if (tx && tx.bankConnectionSourceId !== bankConnectionSourceId) continue;
      const key = tx ? bankTxFitId(tx) : exp.transactionSourceId;
      // Keep the transaction ID found above: it is what marks the row as already imported.
      const prev = existingByFitId.get(key);
      existingByFitId.set(key, { txId: prev?.txId, expId: prev?.expId ?? exp.sourceId });
    }
    const sig = statementSignature(exp.date, exp.amount, exp.vendor || exp.notes);
    if (!existingBySig.has(sig)) {
      existingBySig.set(sig, { expId: exp.sourceId });
    }
  }

  if (isOfx) {
    const currencyCode = (
      extractOfxTag(content, "CURDEF") ||
      payload.defaultCurrency ||
      getBankingDefaults(db).baseCurrency
    ).toUpperCase();
    const balStr = extractOfxTag(content, "BALAMT");
    const ledgerBalance = balStr !== null && !Number.isNaN(Number(balStr)) ? Number(balStr) : null;

    const parts = content.split(/<STMTTRN>/i).slice(1);
    const transactions: ParsedStatementTransaction[] = [];
    const ofxSigned = parts.some((part) => /<TRNAMT>\s*-/i.test(part));

    for (let idx = 0; idx < parts.length; idx++) {
      const rawBlock = parts[idx].split(/<\/STMTTRN>|<\/BANKTRANLIST>/i)[0];
      const trnType = (extractOfxTag(rawBlock, "TRNTYPE") || "DEBIT").toUpperCase();
      const dtPosted = normalizeDateString(extractOfxTag(rawBlock, "DTPOSTED") || "", statementTz);
      const trnAmtRaw = Number(
        (extractOfxTag(rawBlock, "TRNAMT") || "0").replaceAll(/[^0-9.-]/g, ""),
      );
      // A made-up id when the bank gives none: the amount in the currency's decimals, so two lines
      // that differ by a fils differ (#601). The id older imports made, at 2 decimals, still
      // matches the line they stored.
      const bankFitId = extractOfxTag(rawBlock, "FITID");
      const fitId =
        bankFitId || `ofx-${dtPosted}-${storedMoney(Math.abs(trnAmtRaw), currencyCode)}-${idx + 1}`;
      const legacyFitId = bankFitId
        ? fitId
        : `ofx-${dtPosted}-${normalizeMoney(Math.abs(trnAmtRaw))}-${idx + 1}`;
      const name = extractOfxTag(rawBlock, "NAME") || "";
      const memo = extractOfxTag(rawBlock, "MEMO") || "";
      const description = [name, memo].filter(Boolean).join(" ").trim() || "Bank Transaction";
      const merchant = cleanMerchantDisplayName(name || memo || description);

      // OFX amounts are signed from the account holder's side: negative is money out, positive is
      // money in, for bank and card statements alike. Only a file whose amounts are all positive
      // (some banks export it that way) falls back to the transaction type.
      const isCharge = ofxSigned
        ? trnAmtRaw < 0
        : !OFX_MONEY_IN_TYPES.has(trnType) &&
          !/payment thank you|paiement merci/i.test(description) &&
          trnAmtRaw !== 0;
      const normalizedAmount = isCharge ? Math.abs(trnAmtRaw) : -Math.abs(trnAmtRaw);

      const cat = categorizeTransaction(db, {
        merchant,
        description,
        amount: Math.abs(trnAmtRaw),
        currencyCode,
      });

      const sig = statementSignature(dtPosted, trnAmtRaw, merchant || description);
      const dupMatch =
        existingByFitId.get(fitId) ?? existingByFitId.get(legacyFitId) ?? existingBySig.get(sig);

      transactions.push({
        fitId,
        date: dtPosted,
        merchant,
        description,
        amount: normalizedAmount,
        isCharge,
        currencyCode,
        trnType,
        ...cat,
        isDuplicate: Boolean(dupMatch?.txId),
        matchedExpenseSourceId: dupMatch?.expId ?? null,
      });
    }

    return {
      formatDetected: "ofx",
      bankConnectionSourceId,
      currencyCode,
      accountId,
      bankId,
      ledgerBalance,
      transactions,
    };
  }

  // CSV: the layout and sign convention are worked out in bank-statement-csv.ts.
  const currencyCode = (
    payload.defaultCurrency || getBankingDefaults(db).baseCurrency
  ).toUpperCase();
  const transactions: ParsedStatementTransaction[] = [];
  const csv = parseCsvStatement(content, payload.amountSign ?? "auto");

  for (const row of csv.rows) {
    const date = normalizeDateString(row.rawDate, statementTz);
    const description = row.description || row.merchant || "Bank Transaction";
    const merchant = cleanMerchantDisplayName(row.merchant || description);
    const rowCurrency = (row.currency || currencyCode).toUpperCase();
    const isCharge = row.direction === "out";
    // Stored amounts are positive for money out and negative for money in.
    const amount = isCharge ? row.amount : -row.amount;

    // The amount in the row currency's decimals, so lines that differ by a fils differ (#601); the
    // 2-decimal id older imports made still matches the line they stored.
    const merchantKey = normalizeMerchantKey(merchant).replaceAll(/\s+/g, "-");
    const fitId = `csv-${date}-${storedMoney(row.amount, rowCurrency)}-${merchantKey}-${row.line - 1}`;
    const legacyFitId = `csv-${date}-${normalizeMoney(row.amount)}-${merchantKey}-${row.line - 1}`;
    const cat = categorizeTransaction(db, {
      merchant,
      description,
      amount: row.amount,
      currencyCode: rowCurrency,
    });

    const sig = statementSignature(date, amount, merchant || description);
    const dupMatch =
      existingByFitId.get(fitId) ?? existingByFitId.get(legacyFitId) ?? existingBySig.get(sig);

    transactions.push({
      fitId,
      date,
      merchant,
      description,
      amount,
      isCharge,
      currencyCode: rowCurrency,
      trnType: isCharge ? "DEBIT" : "CREDIT",
      ...cat,
      isDuplicate: Boolean(dupMatch?.txId),
      matchedExpenseSourceId: dupMatch?.expId ?? null,
    });
  }

  return {
    formatDetected: "csv",
    bankConnectionSourceId,
    currencyCode,
    accountId: null,
    bankId: null,
    ledgerBalance: null,
    amountSign: csv.amountSign,
    transactions,
  };
}

export function parseAndImportBankStatement(
  db: DatabaseClient,
  payload: {
    content: string;
    filename?: string;
    format?: string;
    bankConnectionSourceId?: string;
    institutionName?: string;
    accountName?: string;
    defaultCurrency?: string;
    autoConvertExpenses?: boolean;
    amountSign?: AmountSign;
    /** Skip rows dated before this (YYYY-MM-DD); null imports every row. Default: the account's start date. */
    importFrom?: string | null;
  },
) {
  const parsed = parseStatementRaw(db, payload);
  const autoConvertExpenses = payload.autoConvertExpenses !== false;
  const instName = payload.institutionName || parsed.bankId || "Bank statement";
  const connectionSourceId = parsed.bankConnectionSourceId;

  // Ensure a connection row exists for this statement's account
  let conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();

  const nowIso = new Date().toISOString();
  if (!conn) {
    const mask = parsed.accountId ? parsed.accountId.slice(-4) : null;
    const acctName = payload.accountName || (mask ? `${instName} (…${mask})` : instName);
    db.insert(bankConnections)
      .values({
        sourceId: connectionSourceId,
        institutionName: instName,
        accountName: acctName,
        accountMask: mask,
        accountType: null,
        currencyCode: parsed.currencyCode,
        balance:
          parsed.ledgerBalance !== null
            ? storedMoney(parsed.ledgerBalance, parsed.currencyCode)
            : null,
        // Uploaded statements are not a live bank link.
        status: "imported",
        lastSyncedAt: nowIso,
        rawJson: {
          source_id: connectionSourceId,
          institution_name: instName,
          account_name: acctName,
          account_mask: mask,
          currency_code: parsed.currencyCode,
          provider: "statement",
        },
      })
      .run();
    giveNewBankAccountLedgerAccount(db, connectionSourceId);
    conn = db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .get();
  }

  let importedTransactionsCount = 0;
  let createdExpensesCount = 0;
  let skippedDuplicatesCount = 0;
  // Rows dated before the account's "start importing from" date (#286).
  let skippedBeforeStartCount = 0;
  const importFrom =
    payload.importFrom === undefined ? importFromOf(conn) : normalizeImportFrom(payload.importFrom);
  // Charges dated in the locked period: imported, but left unmatched without an expense.
  let lockedPeriodCount = 0;
  const importedRows: Array<Record<string, unknown>> = [];

  for (const row of parsed.transactions) {
    if (isBeforeImportFrom(row.date, importFrom)) {
      skippedBeforeStartCount++;
      continue;
    }
    if (row.isDuplicate) {
      skippedDuplicatesCount++;
      continue;
    }
    // The FITID is the row's ID unless another account already uses it; then it is scoped to this account.
    let txSourceId = row.fitId;
    if (
      db
        .select({ id: bankTransactions.id })
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, txSourceId))
        .get()
    ) {
      txSourceId = `${connectionSourceId}:${row.fitId}`;
      if (
        db
          .select({ id: bankTransactions.id })
          .from(bankTransactions)
          .where(eq(bankTransactions.sourceId, txSourceId))
          .get()
      ) {
        // Already imported into this account (e.g. the same FITID twice in one file).
        skippedDuplicatesCount++;
        continue;
      }
    }

    let matchedExpenseId = row.matchedExpenseSourceId ?? null;
    // Lock Date (#211): in an account with its own ledger account the match itself posts, so a line
    // in the locked period is left unmatched, like one an expense would be made for.
    const lockedMatch =
      matchedExpenseId !== null &&
      isDateLocked(db, row.date) &&
      bankAccountPosts(db, connectionSourceId, row.date);
    if (lockedMatch) matchedExpenseId = null;
    const skipReason = row.isCharge
      ? autoExpenseSkipReason({ description: row.description, merchant: row.merchant })
      : null;
    // An expense entered by hand for the same spending: held with a Match suggestion (#301).
    const hold =
      !skipReason && !matchedExpenseId && autoConvertExpenses && row.isCharge && row.amount > 0
        ? duplicateHold(db, {
            date: row.date,
            amount: row.amount,
            currencyCode: row.currencyCode,
            merchant: row.merchant,
          })
        : null;
    const reviewReason = skipReason ?? (hold ? POSSIBLE_DUPLICATE_REASON : null);
    const wouldConvert =
      !matchedExpenseId && autoConvertExpenses && row.isCharge && row.amount > 0 && !reviewReason;
    const locked = lockedMatch || (wouldConvert && !canAutoCreateExpense(db, row.date));
    if (wouldConvert && !locked) {
      matchedExpenseId = createExpenseFromBankTx(db, {
        txSourceId,
        date: row.date,
        merchant: row.merchant,
        description: row.description,
        amount: row.amount,
        currencyCode: row.currencyCode,
        bankName: conn?.institutionName ?? null,
        accountName: conn?.accountName ?? null,
        categorization: {
          categorySourceId: row.categorySourceId,
          categoryName: row.categoryName,
          taxName1: row.taxName1,
          taxRate1: row.taxRate1,
          taxAmount1: row.taxAmount1,
          confidence: row.confidence,
          matchedRule: row.matchedRule,
        },
      });
      createdExpensesCount++;
    }

    const txRawJson = {
      id: txSourceId,
      source_id: txSourceId,
      fit_id: row.fitId,
      bank_connection_source_id: connectionSourceId,
      date: row.date,
      merchant: row.merchant,
      description: row.description,
      amount: storedMoney(row.amount, row.currencyCode),
      currency_code: row.currencyCode,
      trn_type: row.trnType,
      status: matchedExpenseId ? "imported" : "unmatched",
      matched_expense_source_id: matchedExpenseId,
      predictedCategorySourceId: row.categorySourceId,
      predictedCategoryName: row.categoryName,
      taxName1: row.taxName1,
      taxRate1: row.taxRate1,
      taxAmount1: row.taxAmount1,
      confidence: row.confidence,
      matchedRule: row.matchedRule,
      ...(reviewReason ? { reviewReason } : {}),
      ...hold,
    };

    db.insert(bankTransactions)
      .values({
        sourceId: txSourceId,
        bankConnectionSourceId: connectionSourceId,
        date: row.date,
        description: row.description,
        merchant: row.merchant,
        amount: storedMoney(row.amount, row.currencyCode),
        currencyCode: row.currencyCode,
        status: matchedExpenseId ? "imported" : "unmatched",
        matchedExpenseSourceId: matchedExpenseId,
        rawJson: txRawJson,
      })
      .onConflictDoNothing()
      .run();
    // Only count what was really stored (the Durable Object's driver reports no change counts, so look).
    const stored = db
      .select({ conn: bankTransactions.bankConnectionSourceId })
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, txSourceId))
      .get();
    if (stored?.conn !== connectionSourceId) {
      skippedDuplicatesCount++;
      continue;
    }

    importedTransactionsCount++;
    if (locked) lockedPeriodCount++;
    importedRows.push(txRawJson);
  }

  if (conn) {
    db.update(bankConnections)
      .set({
        lastSyncedAt: nowIso,
        ...(parsed.ledgerBalance !== null
          ? { balance: storedMoney(parsed.ledgerBalance, parsed.currencyCode) }
          : {}),
      })
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .run();
  }

  return {
    ok: true,
    formatDetected: parsed.formatDetected,
    bankConnectionSourceId: connectionSourceId,
    currencyCode: parsed.currencyCode,
    totalParsed: parsed.transactions.length,
    importedTransactionsCount,
    createdExpensesCount,
    skippedDuplicatesCount,
    skippedBeforeStartCount,
    importFrom,
    lockedPeriodCount,
    ...(lockedPeriodCount > 0
      ? {
          warning: `${lockedPeriodCount} ${lockedPeriodCount === 1 ? "row" : "rows"} inside the lock date ${lockedPeriodCount === 1 ? "was" : "were"} imported without creating expenses, because your books are locked through ${lockedThrough(db)}. ${lockedPeriodCount === 1 ? "It is" : "They are"} left unmatched for review.`,
        }
      : {}),
    transactions: importedRows,
  };
}

/** A bank account's "start importing from" date (#286), or null to import everything. */
export function importFromOf(
  conn: Pick<typeof bankConnections.$inferSelect, "rawJson"> | null | undefined,
): string | null {
  return normalizeImportFrom(isRecord(conn?.rawJson) ? conn.rawJson.importFrom : null);
}

/** raw_json with the start date set (a date), removed (null) or kept as it was (undefined). */
function withImportFrom(
  raw: Record<string, unknown>,
  importFrom: string | null | undefined,
): Record<string, unknown> {
  if (importFrom === undefined) return raw;
  const { importFrom: _old, ...rest } = raw;
  const date = normalizeImportFrom(importFrom);
  return date ? { ...rest, importFrom: date } : rest;
}

// ============================================================================
// C. Bank credentials: stored encrypted, outside bank_connections.raw_json
// ============================================================================

type BankSecret = { accessToken?: string; accessUrl?: string };

const ENCRYPTION_KEY_HELP =
  "Set the SETTINGS_ENCRYPTION_KEY secret (32+ characters, e.g. `openssl rand -base64 32`) before connecting a live bank account. It encrypts bank credentials at rest.";

/**
 * Bank credentials are encrypted with SETTINGS_ENCRYPTION_KEY, the same secret that protects
 * Settings secrets. FRESHBOS_ENCRYPTION_KEY is an older, separate key: when it is set it still
 * wins, so credentials stored with it keep working.
 */
async function getEncryptionKey(): Promise<CryptoKey | null> {
  const secret = readEnv("FRESHBOS_ENCRYPTION_KEY") ?? readEnv("SETTINGS_ENCRYPTION_KEY");
  if (!secret) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function requireEncryptionKey(): Promise<CryptoKey> {
  const key = await getEncryptionKey();
  if (!key) throw new Error(ENCRYPTION_KEY_HELP);
  return key;
}

async function storeBankCredentials(
  db: DatabaseClient,
  connectionSourceId: string,
  provider: string,
  secret: BankSecret,
) {
  const key = await requireEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(secret)),
  );
  const payload = JSON.stringify({
    iv: Buffer.from(iv).toString("base64"),
    data: Buffer.from(new Uint8Array(data)).toString("base64"),
  });
  const now = new Date().toISOString();
  db.insert(bankConnectionCredentials)
    .values({
      connectionSourceId,
      provider,
      encryption: "aes-256-gcm",
      payload,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: bankConnectionCredentials.connectionSourceId,
      set: { provider, encryption: "aes-256-gcm", payload, updatedAt: now },
    })
    .run();
}

async function readBankCredentials(
  db: DatabaseClient,
  connectionSourceId: string,
): Promise<BankSecret | null> {
  const row = db
    .select()
    .from(bankConnectionCredentials)
    .where(eq(bankConnectionCredentials.connectionSourceId, connectionSourceId))
    .get();
  if (!row) return null;

  if (row.encryption === "legacy-plaintext") {
    // Moved out of raw_json by migration 2; encrypt it now if a key is configured.
    const secret = JSON.parse(row.payload) as BankSecret;
    if (await getEncryptionKey())
      await storeBankCredentials(db, connectionSourceId, row.provider, secret);
    return secret;
  }

  const key = await requireEncryptionKey();
  const { iv, data } = JSON.parse(row.payload) as { iv: string; data: string };
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(Buffer.from(iv, "base64")) },
      key,
      new Uint8Array(Buffer.from(data, "base64")),
    );
    return JSON.parse(new TextDecoder().decode(plain)) as BankSecret;
  } catch {
    throw new Error(
      "Could not decrypt the stored bank credentials. FRESHBOS_ENCRYPTION_KEY may have changed; reconnect this bank account.",
    );
  }
}

/**
 * How many other accounts still hold credentials for the same Plaid login (item), i.e. keep syncing
 * on it. While any do, disconnecting or removing this account doesn't revoke the login at Plaid.
 */
export function plaidLoginSiblingCount(
  db: DatabaseClient,
  conn: Pick<typeof bankConnections.$inferSelect, "sourceId" | "rawJson">,
): number {
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  if (raw.provider !== "plaid" || !raw.itemId) return 0;
  const withCredentials = new Set(
    db
      .select({ id: bankConnectionCredentials.connectionSourceId })
      .from(bankConnectionCredentials)
      .all()
      .map((r) => r.id),
  );
  return db
    .select()
    .from(bankConnections)
    .all()
    .filter((other) => {
      if (other.sourceId === conn.sourceId || !withCredentials.has(other.sourceId)) return false;
      const o = isRecord(other.rawJson) ? other.rawJson : {};
      return o.provider === "plaid" && o.itemId === raw.itemId;
    }).length;
}

/** True when another live connection still holds credentials for the same Plaid login (item). */
function plaidItemStillUsed(db: DatabaseClient, conn: typeof bankConnections.$inferSelect) {
  return plaidLoginSiblingCount(db, conn) > 0;
}

/**
 * The Plaid login (item) this account belongs to that still has an access token: its own, or a
 * sibling account's on the same login (Disconnect deletes only this account's copy while the
 * other accounts on the login keep syncing). Null when the login was revoked at Plaid.
 */
async function plaidItemCredentials(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
): Promise<{ fromSourceId: string; accessToken: string } | null> {
  const own = await readBankCredentials(db, conn.sourceId).catch(() => null);
  if (own?.accessToken) return { fromSourceId: conn.sourceId, accessToken: own.accessToken };
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  if (!raw.itemId) return null;
  const withCredentials = db
    .select({ id: bankConnectionCredentials.connectionSourceId })
    .from(bankConnectionCredentials)
    .where(eq(bankConnectionCredentials.provider, "plaid"))
    .all()
    .map((r) => r.id);
  for (const id of withCredentials) {
    if (id === conn.sourceId) continue;
    const other = db.select().from(bankConnections).where(eq(bankConnections.sourceId, id)).get();
    const o = isRecord(other?.rawJson) ? other.rawJson : {};
    if (o.provider !== "plaid" || o.itemId !== raw.itemId) continue;
    const secret = await readBankCredentials(db, id).catch(() => null);
    if (secret?.accessToken) return { fromSourceId: id, accessToken: secret.accessToken };
  }
  return null;
}

/**
 * After Plaid Link update mode succeeds for a Disconnected (or sign-in-needed) account, it syncs again
 * on the same login: it gets the login's access token back (from a sibling account when Disconnect
 * deleted its own copy) and is marked connected. Nothing changes when the login is gone at Plaid;
 * that account reconnects through a new Link instead (see createPlaidLinkToken).
 */
export async function relinkPlaidConnection(
  db: DatabaseClient,
  connectionSourceId: string,
  opts: { importFrom?: string | null } = {},
) {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  const raw = isRecord(conn?.rawJson) ? conn.rawJson : {};
  if (!conn || raw.provider !== "plaid") return false;
  const creds = await plaidItemCredentials(db, conn);
  if (!creds) return false;
  if (creds.fromSourceId !== conn.sourceId)
    await storeBankCredentials(db, conn.sourceId, "plaid", { accessToken: creds.accessToken });
  // Every account on the login: the start date chosen on Reconnect (#286) applies to all of them, and
  // signing in again through update mode renews consent, so a Plaid expiry warning (webhook) is done.
  for (const row of db.select().from(bankConnections).all()) {
    const r = isRecord(row.rawJson) ? row.rawJson : {};
    const sameLogin = r.provider === "plaid" && Boolean(raw.itemId) && r.itemId === raw.itemId;
    if (row.sourceId !== conn.sourceId && !sameLogin) continue;
    if (opts.importFrom === undefined && !("connection_warning" in r)) continue;
    const { connection_warning: _w, ...rest } = r;
    db.update(bankConnections)
      .set({ rawJson: withImportFrom(rest, opts.importFrom) })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }
  if (conn.status === UNLINKED_STATUS) {
    const fresh = db
      .select({ rawJson: bankConnections.rawJson })
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, conn.sourceId))
      .get();
    const next = { ...(isRecord(fresh?.rawJson) ? fresh.rawJson : {}) };
    delete next.disconnected_at;
    delete next.connection_error;
    db.update(bankConnections)
      .set({ status: "connected", rawJson: next })
      .where(eq(bankConnections.sourceId, conn.sourceId))
      .run();
  }
  return true;
}

/** A live feed the user disconnected: it keeps its history but no longer syncs. */
export const UNLINKED_STATUS = "unlinked";

export type CredentialRevocation = {
  /** Stored credentials (Plaid access token, SimpleFIN access URL) were deleted. */
  credentialsDeleted: boolean;
  /** Plaid's /item/remove was called and succeeded (the login is revoked and no longer billed). */
  providerRevoked: boolean;
  /** Something the user should know (e.g. Plaid couldn't be reached; the token is deleted anyway). */
  warning: string | null;
};

/**
 * Deletes a live connection's stored credentials. For Plaid, when no other account still uses the same
 * login, the login is revoked with /item/remove too, so it stops syncing and stops being billed. A
 * SimpleFIN access URL has no revoke call: the user revokes it on the SimpleFIN Bridge site. Never
 * throws: the credentials are deleted even when Plaid can't be reached.
 */
export async function revokeBankCredentials(
  db: DatabaseClient,
  connectionSourceId: string,
): Promise<CredentialRevocation> {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  const stored = db
    .select({ provider: bankConnectionCredentials.provider })
    .from(bankConnectionCredentials)
    .where(eq(bankConnectionCredentials.connectionSourceId, connectionSourceId))
    .get();
  let providerRevoked = false;
  let warning: string | null = null;
  if (stored && conn && stored.provider === "plaid" && !plaidItemStillUsed(db, conn)) {
    try {
      const secret = await readBankCredentials(db, connectionSourceId);
      if (secret?.accessToken) {
        const { clientId, secret: plaidSecret, baseUrl } = resolvePlaidCreds(db);
        await plaidPost(baseUrl, "/item/remove", {
          client_id: clientId,
          secret: plaidSecret,
          access_token: secret.accessToken,
        });
        providerRevoked = true;
      }
    } catch (err) {
      const code = (err as { plaidErrorCode?: string | null }).plaidErrorCode;
      // Already gone at Plaid: nothing left to revoke.
      if (code === "ITEM_NOT_FOUND" || code === "INVALID_ACCESS_TOKEN") providerRevoked = true;
      else {
        console.error(`Plaid /item/remove failed for ${connectionSourceId}`, err);
        warning =
          "Plaid couldn't be reached to revoke the bank login. Its access token was deleted here, so it won't sync again; you can also remove the connection in Plaid's dashboard.";
      }
    }
  }
  if (stored) {
    db.delete(bankConnectionCredentials)
      .where(eq(bankConnectionCredentials.connectionSourceId, connectionSourceId))
      .run();
  }
  if (stored?.provider === "simplefin" && !warning) {
    warning =
      "SimpleFIN access for this account was deleted here. If no other account uses the same SimpleFIN connection, you can also revoke it on the SimpleFIN Bridge site.";
  }
  return { credentialsDeleted: Boolean(stored), providerRevoked, warning };
}

// ============================================================================
// D. Bank sync (statement reconcile, SimpleFIN Bridge, Plaid)
// ============================================================================

export async function syncBankConnection(db: DatabaseClient, connectionSourceId: string) {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  if (!conn) {
    throw new Error(`Bank connection '${connectionSourceId}' not found`);
  }

  const rawObj = isRecord(conn.rawJson) ? conn.rawJson : {};
  const provider = String(rawObj.provider ?? "statement").toLowerCase();

  if ((provider === "simplefin" || provider === "plaid") && conn.status === UNLINKED_STATUS) {
    throw new Error("This bank feed was disconnected. Connect the bank again to sync it.");
  }
  if (provider === "simplefin" || provider === "plaid") {
    const secret = await readBankCredentials(db, conn.sourceId);
    if (provider === "simplefin" && secret?.accessUrl) {
      return syncSimpleFinConnection(db, conn, secret.accessUrl);
    }
    if (provider === "plaid" && rawObj.removedAtBank) {
      throw Object.assign(new Error(REMOVED_AT_BANK_MESSAGE), { removedAtBank: true, status: 409 });
    }
    if (provider === "plaid" && secret?.accessToken) {
      return syncPlaidConnection(db, conn, { accessToken: secret.accessToken });
    }
    throw new Error(
      "This bank connection has no stored credentials. Reconnect it to resume syncing.",
    );
  }

  // Statement / imported connections: reconcile this connection's own transactions
  const defaults = getBankingDefaults(db);
  const txs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();

  let matchedExpenses = 0;
  let newExpenses = 0;
  const otherwiseMatched = nonExpenseMatchedTransactionIds(db);
  for (const tx of txs) {
    if (otherwiseMatched.has(tx.sourceId)) continue;
    if (tx.matchedExpenseSourceId) {
      matchedExpenses++;
      continue;
    }
    if (
      Number(tx.amount) > 0 &&
      !recordWasDeleted(tx.rawJson) &&
      !reviewReasonOf(tx.rawJson) &&
      canAutoCreateExpense(db, tx.date)
    ) {
      const currencyCode = tx.currencyCode || conn.currencyCode || defaults.baseCurrency;
      // An expense entered by hand for the same spending: held with a Match suggestion (#301).
      const hold = duplicateHold(db, {
        date: tx.date,
        amount: Math.abs(Number(tx.amount)),
        currencyCode,
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
      });
      if (hold) {
        db.update(bankTransactions)
          .set({ rawJson: { ...(isRecord(tx.rawJson) ? tx.rawJson : {}), ...hold } })
          .where(eq(bankTransactions.sourceId, tx.sourceId))
          .run();
        continue;
      }
      const cat = categorizeTransaction(db, {
        merchant: tx.merchant,
        description: tx.description,
        amount: tx.amount,
        currencyCode: tx.currencyCode,
      });
      const expId = createExpenseFromBankTx(db, {
        txSourceId: tx.sourceId,
        date: tx.date || todayISO(defaults.timezone),
        merchant: tx.merchant || cleanMerchantDisplayName(tx.description),
        description: tx.description || tx.merchant || "",
        amount: Math.abs(Number(tx.amount)),
        currencyCode: tx.currencyCode || conn.currencyCode || defaults.baseCurrency,
        bankName: conn.institutionName ?? null,
        accountName: conn.accountName ?? null,
        categorization: cat,
      });
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: expId, status: "imported" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
      matchedExpenses++;
      newExpenses++;
    }
  }

  const lastSyncedAt = new Date().toISOString();
  db.update(bankConnections)
    .set({ lastSyncedAt })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();

  return {
    ok: true,
    provider: "statement_reconcile",
    connectionSourceId: conn.sourceId,
    syncedTransactions: txs.length,
    newTransactions: newExpenses,
    matchedExpenses,
    lastSyncedAt,
  };
}

// ============================================================================
// SimpleFIN Bridge
// ============================================================================

/**
 * Only https URLs on SimpleFIN hosts may be fetched (prevents the server being
 * used to reach internal addresses). Override the allow-list with
 * SIMPLEFIN_ALLOWED_HOSTS, e.g. "bridge.example.com,*.simplefin.org".
 */
function assertAllowedSimpleFinUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("The SimpleFIN URL is not valid.");
  }
  if (url.protocol !== "https:") {
    throw new Error("SimpleFIN URLs must use https.");
  }
  const host = url.hostname.toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(":") || host === "localhost") {
    throw new Error("SimpleFIN URLs must use a SimpleFIN host name, not an IP address.");
  }
  const allowed = (readEnv("SIMPLEFIN_ALLOWED_HOSTS") ?? "simplefin.org,*.simplefin.org")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const ok = allowed.some((pattern) =>
    pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern,
  );
  if (!ok) {
    throw new Error(`SimpleFIN host ${host} is not allowed. Allowed hosts: ${allowed.join(", ")}.`);
  }
  return url;
}

/**
 * Joins the payee, description and memo of a SimpleFIN transaction, leaving out a part another part
 * already says ("Grocery store" + "Grocery store LOCAL GROCER" reads "Grocery store LOCAL GROCER").
 */
export function joinDistinct(parts: Array<string | null | undefined>): string {
  const kept: string[] = [];
  const norm = (v: string) => v.toLowerCase().replaceAll(/\s+/g, " ").trim();
  for (const raw of parts) {
    const part = (raw ?? "").trim();
    if (!part) continue;
    const p = norm(part);
    if (kept.some((k) => norm(k).includes(p))) continue;
    // A later, longer part that contains an earlier one replaces it.
    for (let i = kept.length - 1; i >= 0; i--) if (p.includes(norm(kept[i]!))) kept.splice(i, 1);
    kept.push(part);
  }
  return kept.join(" ");
}

async function simpleFinFetch(url: URL, init: RequestInit, label: string): Promise<Response> {
  const resp = await fetch(url.toString(), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(12000),
  });
  if (!resp.ok) {
    // Upstream bodies are logged on the server only, never returned to the client.
    const body = await resp.text().catch(() => "");
    console.error(`SimpleFIN ${label} failed (${resp.status}): ${body.slice(0, 500)}`);
    throw Object.assign(new Error(`SimpleFIN ${label} failed (HTTP ${resp.status}).`), {
      httpStatus: resp.status,
    });
  }
  return resp;
}

export async function connectSimpleFin(
  db: DatabaseClient,
  input: { setupToken?: string; accessUrl?: string; importFrom?: string | null },
) {
  // Fail before claiming the (single-use) setup token if credentials can't be stored.
  await requireEncryptionKey();

  let accessUrl = (input.accessUrl || "").trim();

  if (!accessUrl && input.setupToken) {
    const tokenTrimmed = input.setupToken.trim();
    if (/^https?:\/\//i.test(tokenTrimmed)) {
      accessUrl = tokenTrimmed;
    } else {
      const claimUrl = assertAllowedSimpleFinUrl(
        Buffer.from(tokenTrimmed, "base64").toString("utf-8").trim(),
      );
      const claimResp = await simpleFinFetch(
        claimUrl,
        { method: "POST", headers: { "Content-Length": "0" } },
        "claim",
      ).catch((err: { httpStatus?: number }) => {
        // SimpleFIN answers 403 to a setup token that was already claimed (they work once).
        if (err?.httpStatus === 403)
          throw new Error(
            "This SimpleFIN setup token was already used (each one works once). Create a new setup token on the SimpleFIN Bridge site and paste it here.",
          );
        throw err;
      });
      accessUrl = (await claimResp.text()).trim();
    }
  }

  if (!accessUrl) {
    throw new Error("Provide a SimpleFIN setupToken or accessUrl");
  }

  assertAllowedSimpleFinUrl(accessUrl);
  return fetchAndImportSimpleFinAccounts(db, accessUrl, "connect", input.importFrom);
}

/**
 * The bank connection of a SimpleFIN account: the one that already holds its SimpleFIN account id
 * (raw_json.simplefinAccountId, whatever id it was stored under), or its URL-safe id (#309).
 */
function simplefinConnectionSourceId(db: DatabaseClient, accountId: string): string {
  const row = db
    .select({ sourceId: bankConnections.sourceId })
    .from(bankConnections)
    .where(
      and(
        sql`CASE WHEN json_valid(${bankConnections.rawJson}) THEN json_extract(${bankConnections.rawJson}, '$.provider') END = 'simplefin'`,
        sql`CASE WHEN json_valid(${bankConnections.rawJson}) THEN json_extract(${bankConnections.rawJson}, '$.simplefinAccountId') END = ${accountId}`,
      ),
    )
    .get();
  return row?.sourceId ?? simplefinConnectionId(accountId);
}

/**
 * Connecting adds (or relinks) every account the access URL covers. A sync only updates the accounts
 * still connected: one that was disconnected or removed doesn't come back through a sibling's sync.
 */
async function fetchAndImportSimpleFinAccounts(
  db: DatabaseClient,
  accessUrl: string,
  mode: "connect" | "sync",
  /** Connect: the start date chosen (undefined keeps an account's own). */
  importFrom?: string | null,
) {
  const defaults = getBankingDefaults(db);
  const parsedUrl = assertAllowedSimpleFinUrl(`${accessUrl.replace(/\/$/, "")}/accounts`);
  const startDate = normalizeImportFrom(importFrom);
  if (mode === "connect" && startDate) {
    // SimpleFIN's start-date is a Unix time; a day early covers any time zone, and the rows before the
    // start date are skipped below.
    parsedUrl.searchParams.set(
      "start-date",
      String(Math.floor(Date.parse(`${startDate}T00:00:00Z`) / 1000) - 86_400),
    );
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (parsedUrl.username || parsedUrl.password) {
    const auth = Buffer.from(
      `${decodeURIComponent(parsedUrl.username)}:${decodeURIComponent(parsedUrl.password)}`,
      "utf-8",
    ).toString("base64");
    headers.Authorization = `Basic ${auth}`;
    parsedUrl.username = "";
    parsedUrl.password = "";
  }

  const resp = await simpleFinFetch(parsedUrl, { headers }, "/accounts request");

  const data = (await resp.json()) as {
    accounts?: Array<{
      id: string;
      name: string;
      currency?: string;
      balance?: string | number;
      org?: { name?: string; domain?: string };
      transactions?: Array<{
        id: string;
        posted?: number;
        amount?: string | number;
        description?: string;
        payee?: string;
        memo?: string;
      }>;
    }>;
  };

  const accountsList = data.accounts ?? [];
  const nowIso = new Date().toISOString();
  const syncedConnections: Array<Record<string, unknown>> = [];
  let totalImportedTxs = 0;
  const newByAccount: Record<string, number> = {};
  let totalCreatedExpenses = 0;

  for (const acct of accountsList) {
    const connId = simplefinConnectionSourceId(db, acct.id);
    const current = db
      .select({
        status: bankConnections.status,
        accountType: bankConnections.accountType,
        rawJson: bankConnections.rawJson,
      })
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connId))
      .get();
    if (mode === "sync" && (!current || current.status === UNLINKED_STATUS)) continue;
    const accountImportFrom =
      mode === "connect" && importFrom !== undefined
        ? normalizeImportFrom(importFrom)
        : importFromOf(current);
    const instName = acct.org?.name || acct.org?.domain || "SimpleFIN";
    const acctName = acct.name || "SimpleFIN account";
    const currency = (
      acct.currency && /^[A-Za-z]{3}$/.test(acct.currency) ? acct.currency : defaults.baseCurrency
    ).toUpperCase();
    const balance = storedMoney(acct.balance ?? 0, currency);
    // SimpleFIN doesn't give the account's last digits (its id is not an account number).
    const mask = null;
    // Nor its type: it is guessed from the name once, and then kept, so that a type changed in
    // Banking isn't undone by the next sync.
    const accountType = current?.accountType || guessAccountType(acctName);

    // No credentials in raw_json: it is returned by the API. The opening balance set on the
    // Accounting page is kept.
    const before = isRecord(current?.rawJson) ? current.rawJson : {};
    const connRaw = {
      openingBalance: before.openingBalance,
      openingBalanceDate: before.openingBalanceDate,
      source_id: connId,
      provider: "simplefin",
      simplefinAccountId: acct.id,
      institution_name: instName,
      account_name: acctName,
      currency_code: currency,
      balance,
      org: acct.org,
      ...(accountImportFrom ? { importFrom: accountImportFrom } : {}),
    };

    db.insert(bankConnections)
      .values({
        sourceId: connId,
        institutionName: instName,
        accountName: acctName,
        accountMask: mask,
        accountType,
        currencyCode: currency,
        balance,
        status: "connected",
        lastSyncedAt: nowIso,
        rawJson: connRaw,
      })
      .onConflictDoUpdate({
        target: bankConnections.sourceId,
        set: {
          institutionName: instName,
          accountName: acctName,
          accountMask: mask,
          accountType,
          balance,
          currencyCode: currency,
          status: "connected",
          lastSyncedAt: nowIso,
          rawJson: connRaw,
        },
      })
      .run();
    if (!current) giveNewBankAccountLedgerAccount(db, connId);
    await storeBankCredentials(db, connId, "simplefin", { accessUrl });

    for (const tx of acct.transactions ?? []) {
      // `posted` is a Unix time: take the date where the business is, not in UTC.
      const date = tx.posted
        ? todayISO(defaults.timezone, new Date(tx.posted * 1000))
        : todayISO(defaults.timezone);
      if (isBeforeImportFrom(date, accountImportFrom)) continue;
      const txId = simplefinTransactionId(acct.id, tx.id);
      // Also under the id an older version gave it (before #309), so nothing is imported twice.
      const existing = db
        .select({ sourceId: bankTransactions.sourceId })
        .from(bankTransactions)
        .where(
          inArray(bankTransactions.sourceId, [txId, legacySimplefinTransactionId(acct.id, tx.id)]),
        )
        .get();
      if (existing) continue;

      const rawAmt = Number(tx.amount ?? 0);
      // SimpleFIN amounts are negative for money leaving the account.
      const isCharge = rawAmt < 0;
      const chargeAmt = Math.abs(rawAmt);
      // The payee is the merchant (shown on its own line); the description is the bank's text, so the
      // payee isn't repeated in front of it.
      const description =
        joinDistinct([tx.description, tx.memo]) || tx.payee || "SimpleFIN transaction";
      const merchant = cleanMerchantDisplayName(tx.payee || tx.description || description);

      const cat = categorizeTransaction(db, {
        merchant,
        description,
        amount: chargeAmt,
        currencyCode: currency,
      });

      const skipReason = isCharge
        ? autoExpenseSkipReason({ description, merchant, accountType: null })
        : null;
      // An expense entered by hand for the same spending: held with a Match suggestion (#301).
      const hold =
        isCharge && chargeAmt > 0 && !skipReason
          ? duplicateHold(db, { date, amount: chargeAmt, currencyCode: currency, merchant })
          : null;
      const reviewReason = skipReason ?? (hold ? POSSIBLE_DUPLICATE_REASON : null);
      let matchedExpId: string | null = null;
      if (isCharge && chargeAmt > 0 && !reviewReason && canAutoCreateExpense(db, date)) {
        matchedExpId = createExpenseFromBankTx(db, {
          txSourceId: txId,
          date,
          merchant,
          description,
          amount: chargeAmt,
          currencyCode: currency,
          bankName: instName,
          accountName: acctName,
          categorization: cat,
        });
        totalCreatedExpenses++;
      }

      db.insert(bankTransactions)
        .values({
          sourceId: txId,
          bankConnectionSourceId: connId,
          date,
          description,
          merchant,
          amount: storedMoney(isCharge ? chargeAmt : -chargeAmt, currency),
          currencyCode: currency,
          status: matchedExpId ? "imported" : "unmatched",
          matchedExpenseSourceId: matchedExpId,
          rawJson: {
            id: txId,
            provider: "simplefin",
            raw: tx,
            predictedCategorySourceId: cat.categorySourceId,
            predictedCategoryName: cat.categoryName,
            taxName1: cat.taxName1,
            taxRate1: cat.taxRate1,
            taxAmount1: cat.taxAmount1,
            ...(reviewReason ? { reviewReason } : {}),
            ...hold,
          },
        })
        .run();
      totalImportedTxs++;
      newByAccount[connId] = (newByAccount[connId] ?? 0) + 1;
    }

    syncedConnections.push(connRaw);
  }

  return {
    ok: true,
    provider: "simplefin",
    connectionsCount: syncedConnections.length,
    connections: syncedConnections,
    newTransactions: totalImportedTxs,
    newTransactionsByAccount: newByAccount,
    createdExpensesCount: totalCreatedExpenses,
    lastSyncedAt: nowIso,
  };
}

async function syncSimpleFinConnection(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  accessUrl: string,
) {
  const res = await fetchAndImportSimpleFinAccounts(db, accessUrl, "sync");
  const allConnTxs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();
  return {
    ...res,
    connectionSourceId: conn.sourceId,
    // This account's figures; the access URL brings every account on it (newTransactionsAllAccounts).
    newTransactions: res.newTransactionsByAccount[conn.sourceId] ?? 0,
    newTransactionsAllAccounts: res.newTransactions,
    syncedTransactions: allConnTxs.length,
    matchedExpenses: allConnTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length,
  };
}

// ============================================================================
// Plaid
// ============================================================================

/**
 * Plaid API credentials come only from the server: the PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV
 * vars, or else the write-only Plaid fields in Settings (payments or banking section; the secret is
 * encrypted at rest). They are never accepted from requests and never returned.
 */
function resolvePlaidCreds(db: DatabaseClient) {
  const settings = readSettings(db);
  const fromSettings = (key: string): string | undefined => {
    for (const section of ["payments", "banking"]) {
      const s = settings[section];
      const v = isRecord(s) && typeof s[key] === "string" ? (s[key] as string).trim() : "";
      if (v) return v;
    }
    return undefined;
  };
  const envClientId = readEnv("PLAID_CLIENT_ID");
  const useEnv = Boolean(envClientId && readEnv("PLAID_SECRET"));
  const clientId = (useEnv ? envClientId : fromSettings("plaidClientId")) ?? "";
  const secret = (useEnv ? readEnv("PLAID_SECRET") : fromSettings("plaidSecret")) ?? "";
  const env = (
    (useEnv ? readEnv("PLAID_ENV") : fromSettings("plaidEnv")) ?? "sandbox"
  ).toLowerCase();
  // Plaid retired its "development" environment; anything but production uses the sandbox.
  const baseUrl =
    env === "production" ? "https://production.plaid.com" : "https://sandbox.plaid.com";
  if (!clientId || !secret) {
    throw new Error(
      "Plaid is not configured. Add your Plaid client ID and secret in Settings, or set PLAID_CLIENT_ID and PLAID_SECRET on the server.",
    );
  }
  return { clientId, secret, env, baseUrl };
}

/** Whether Plaid credentials exist (PLAID_CLIENT_ID/PLAID_SECRET Worker vars, or Settings → Payments), and which environment. */
export function plaidStatus(
  db: DatabaseClient,
  vars: Record<string, unknown> | undefined,
): { configured: boolean; environment: "sandbox" | "production" } {
  const previous = envVars;
  configureBankingEnv(vars);
  try {
    const { env } = resolvePlaidCreds(db);
    return { configured: true, environment: env === "production" ? "production" : "sandbox" };
  } catch {
    return { configured: false, environment: "sandbox" };
  } finally {
    envVars = previous;
  }
}

/** Plaid country codes: PLAID_COUNTRY_CODES (comma separated) or the business's country. */
function plaidCountryCodes(defaults: BankingDefaults): string[] {
  const fromEnv = (readEnv("PLAID_COUNTRY_CODES") ?? "")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  if (fromEnv.length > 0) return fromEnv;
  if (defaults.countryCode) return [defaults.countryCode];
  throw new Error(
    "Set your business country in Settings (or PLAID_COUNTRY_CODES) before connecting with Plaid.",
  );
}

async function plaidPost<T extends Record<string, unknown>>(
  baseUrl: string,
  pathName: string,
  body: Record<string, unknown>,
) {
  const resp = await fetch(`${baseUrl}${pathName}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  const data = (await resp.json().catch(() => ({}))) as T & {
    error_message?: string;
    error_code?: string;
  };
  if (!resp.ok) {
    throw Object.assign(
      new Error(
        String(
          data.error_message || data.error_code || `Plaid ${pathName} failed (HTTP ${resp.status})`,
        ),
      ),
      { plaidErrorCode: data.error_code ?? null, httpStatus: resp.status },
    );
  }
  return data;
}

/**
 * Where Plaid sends webhooks (src/server/banking/plaid-webhook.ts): APP_URL + /api/webhooks/plaid,
 * when APP_URL is a public https address. Null otherwise (syncs then run daily and by hand only).
 */
export function plaidWebhookUrl(db?: object): string | null {
  const appUrl = readEnv("APP_URL");
  if (!appUrl) return null;
  try {
    const url = new URL(appUrl);
    if (url.protocol !== "https:" || /^(localhost|127\.|\[::1\])/.test(url.hostname)) return null;
    // A business other than #1 has its own webhook URL (#290); business #1 keeps the bare one.
    const business = db ? nonPrimaryBusinessId(db) : null;
    return `${url.origin}${url.pathname.replace(/\/$/, "")}/api/webhooks/plaid${business ? `/${business}` : ""}`;
  } catch {
    return null;
  }
}

/** Plaid's public key for webhook JWTs (a JWK), by key id; cached while it is current. */
export type PlaidWebhookKey = {
  alg?: string;
  crv: string;
  kid: string;
  kty: string;
  x: string;
  y: string;
  created_at?: number;
  expired_at?: number | null;
};
const webhookKeyCache = new Map<string, { key: PlaidWebhookKey; fetchedAt: number }>();

export async function getPlaidWebhookKey(
  db: DatabaseClient,
  keyId: string,
): Promise<PlaidWebhookKey | null> {
  const cached = webhookKeyCache.get(keyId);
  // Re-read now and then, so a key Plaid has since expired isn't trusted for long.
  if (cached && Date.now() - cached.fetchedAt < 60 * 60 * 1000) return cached.key;
  const { clientId, secret, baseUrl } = resolvePlaidCreds(db);
  const data = await plaidPost<{ key?: PlaidWebhookKey }>(
    baseUrl,
    "/webhook_verification_key/get",
    { client_id: clientId, secret, key_id: keyId },
  );
  if (!data.key) return null;
  webhookKeyCache.set(keyId, { key: data.key, fetchedAt: Date.now() });
  return data.key;
}

/**
 * Points an existing Plaid login at this install's webhook URL once (logins connected before #285,
 * or after APP_URL changed), with /item/webhook/update. Remembered as raw_json.webhookUrl on every
 * account of the login. Never throws: webhooks are a bonus on top of the daily refresh.
 */
async function ensurePlaidWebhook(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  accessToken: string,
) {
  const url = plaidWebhookUrl(db);
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  if (!url || raw.webhookUrl === url || !raw.itemId) return;
  try {
    const { clientId, secret, baseUrl } = resolvePlaidCreds(db);
    await plaidPost(baseUrl, "/item/webhook/update", {
      client_id: clientId,
      secret,
      access_token: accessToken,
      webhook: url,
    });
    for (const row of db.select().from(bankConnections).all()) {
      const r = isRecord(row.rawJson) ? row.rawJson : {};
      if (r.provider !== "plaid" || r.itemId !== raw.itemId) continue;
      db.update(bankConnections)
        .set({ rawJson: { ...r, webhookUrl: url } })
        .where(eq(bankConnections.sourceId, row.sourceId))
        .run();
    }
  } catch (err) {
    console.warn(`Plaid /item/webhook/update failed for ${conn.sourceId}`, err);
  }
}

/**
 * A Plaid Link token. With `connectionSourceId` of an account whose login still has its access token
 * (its own or another account's on the same login), Link opens in update mode, created with that
 * access token and no products (https://plaid.com/docs/link/update-mode/): the user signs in again (after ITEM_LOGIN_REQUIRED and the like) and the
 * same login, accounts and history carry on, with nothing to exchange. Otherwise Link connects a new
 * login; exchangePlaidPublicToken then reuses accounts that are already in the books.
 */
export async function createPlaidLinkToken(
  db: DatabaseClient,
  input?: {
    connectionSourceId?: string | null;
    importFrom?: string | null;
    /**
     * Update mode with account selection (#340), after Plaid's NEW_ACCOUNTS_AVAILABLE: the user
     * shares accounts the login didn't (https://plaid.com/docs/link/update-mode/).
     */
    accountSelection?: boolean;
  },
) {
  const { clientId, secret, env, baseUrl } = resolvePlaidCreds(db);
  const defaults = getBankingDefaults(db);
  let accessToken: string | undefined;
  if (input?.connectionSourceId) {
    const conn = db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, input.connectionSourceId))
      .get();
    const raw = isRecord(conn?.rawJson) ? conn.rawJson : {};
    if (!conn || raw.provider !== "plaid")
      throw new Error("That account isn't a Plaid connection.");
    // Update mode needs the login's access token: this account's, or a sibling's on the same login.
    // Once the login was revoked (the last account on it disconnected), Link connects it anew.
    accessToken = (await plaidItemCredentials(db, conn))?.accessToken;
  }
  if (input?.accountSelection && !accessToken)
    throw new Error("This bank login is no longer connected. Reconnect it first.");
  // A new login asks Plaid for enough history to reach the chosen start date (#286; up to 730 days).
  const daysRequested = accessToken
    ? undefined
    : plaidDaysRequested(input?.importFrom, todayISO(defaults.timezone));
  const data = await plaidPost(baseUrl, "/link/token/create", {
    client_id: clientId,
    secret,
    user: { client_user_id: `${slugify(APP_NAME)}-${defaults.businessSourceId ?? "business"}` },
    client_name: defaults.businessName || APP_NAME,
    // Update mode takes the existing login's access token instead of products.
    ...(accessToken ? { access_token: accessToken } : { products: ["transactions"] }),
    ...(accessToken && input?.accountSelection
      ? { update: { account_selection_enabled: true } }
      : {}),
    ...(daysRequested ? { transactions: { days_requested: daysRequested } } : {}),
    country_codes: plaidCountryCodes(defaults),
    language: "en",
    // Plaid tells Freshbos about new transactions and sign-in problems (#285). Ignored in update mode.
    ...(plaidWebhookUrl(db) ? { webhook: plaidWebhookUrl(db) } : {}),
  });
  return { ok: true, env, updateMode: Boolean(accessToken), ...data };
}

export async function connectPlaidSandbox(
  db: DatabaseClient,
  input: { institutionId?: string; institutionName?: string; importFrom?: string | null },
) {
  const { clientId, secret, env, baseUrl } = resolvePlaidCreds(db);
  if (env !== "sandbox") {
    throw new Error("Plaid sandbox connections are only available when PLAID_ENV=sandbox.");
  }

  const sbData = await plaidPost<{ public_token?: string }>(
    baseUrl,
    "/sandbox/public_token/create",
    {
      client_id: clientId,
      secret,
      // Plaid's documented sandbox test institution
      institution_id: input.institutionId || "ins_109508",
      initial_products: ["transactions"],
    },
  );
  if (typeof sbData.public_token !== "string") {
    throw new Error("Plaid sandbox did not return a public token");
  }

  return exchangePlaidPublicToken(db, {
    publicToken: sbData.public_token,
    // Named after the test bank (e.g. First Platypus Bank), as Plaid reports it.
    institutionName: input.institutionName || undefined,
    importFrom: input.importFrom,
  });
}

type PlaidAccount = {
  account_id: string;
  persistent_account_id?: string | null;
  name: string;
  official_name?: string | null;
  mask?: string | null;
  type?: string;
  subtype?: string | null;
  balances?: { current?: number | null; iso_currency_code?: string | null };
};

/** An account on a Plaid login, as the account picker shows it. */
export type PlaidItemAccount = {
  accountId: string;
  name: string;
  mask: string | null;
  type: string | null;
  subtype: string | null;
  /** The bank account in Freshbos it is imported into, or null when it isn't. */
  connectionSourceId: string | null;
  /** Already in the books before this connect (a reconnect): it keeps its history. */
  reused?: boolean;
};

/**
 * Accounts imported by default, as in FreshBooks ("Crypto, investment, loan, and line of credit
 * accounts aren't imported"): bank and credit card accounts. The others can be chosen afterwards.
 */
export function isDefaultImportedPlaidAccount(acct: { type?: string | null }) {
  return acct.type === "depository" || acct.type === "credit";
}

function plaidAccountName(acct: PlaidAccount) {
  return acct.official_name || acct.name || "Bank account";
}

const sameText = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The bank account already in the books that a Plaid account is (reconnecting the same bank must not
 * add it twice): the same Plaid account id, the same persistent account id, or, at the same
 * institution, the same last digits and name.
 */
function findExistingPlaidConnection(
  db: DatabaseClient,
  acct: PlaidAccount,
  institution: { id: string | null; name: string },
  taken: Set<string>,
) {
  const rows = db
    .select()
    .from(bankConnections)
    .all()
    .filter((row) => !taken.has(row.sourceId))
    .map((row) => ({ row, raw: isRecord(row.rawJson) ? row.rawJson : {} }))
    .filter(({ raw }) => raw.provider === "plaid");
  const byId = rows.find(
    ({ row, raw }) =>
      row.sourceId === `plaid-${acct.account_id}` || raw.plaidAccountId === acct.account_id,
  );
  if (byId) return byId.row;
  if (acct.persistent_account_id) {
    const byPersistent = rows.find(
      ({ raw }) => raw.persistentAccountId === acct.persistent_account_id,
    );
    if (byPersistent) return byPersistent.row;
  }
  if (!acct.mask) return undefined;
  const sameInstitution = ({ row, raw }: (typeof rows)[number]) =>
    institution.id && raw.institutionId
      ? raw.institutionId === institution.id
      : sameText(row.institutionName, institution.name);
  return rows.find(
    (r) =>
      sameInstitution(r) &&
      r.row.accountMask === acct.mask &&
      (sameText(r.row.accountName, plaidAccountName(acct)) ||
        sameText(r.raw.plaidAccountName, acct.name)),
  )?.row;
}

/** The institution of a Plaid login (its id, and its name when Plaid knows it). */
async function plaidInstitution(
  creds: { clientId: string; secret: string; baseUrl: string },
  accessToken: string,
  countryCodes: string[],
): Promise<{ id: string | null; name: string | null }> {
  let id: string | null = null;
  try {
    const item = await plaidPost<{
      item?: { institution_id?: string | null; institution_name?: string | null };
    }>(creds.baseUrl, "/item/get", {
      client_id: creds.clientId,
      secret: creds.secret,
      access_token: accessToken,
    });
    id = item.item?.institution_id ?? null;
    if (item.item?.institution_name) return { id, name: item.item.institution_name };
    if (!id) return { id, name: null };
    const inst = await plaidPost<{ institution?: { name?: string } }>(
      creds.baseUrl,
      "/institutions/get_by_id",
      {
        client_id: creds.clientId,
        secret: creds.secret,
        institution_id: id,
        country_codes: countryCodes.length ? countryCodes : ["US"],
      },
    );
    return { id, name: inst.institution?.name || null };
  } catch {
    return { id, name: null };
  }
}

export async function exchangePlaidPublicToken(
  db: DatabaseClient,
  input: {
    publicToken: string;
    institutionName?: string;
    /** Plaid account ids to import; by default bank and credit card accounts (see above). */
    accountIds?: string[];
    /** Start importing from (YYYY-MM-DD); null for everything; undefined keeps a reused account's. */
    importFrom?: string | null;
  },
) {
  const creds = resolvePlaidCreds(db);
  const { clientId, secret, env, baseUrl } = creds;
  await requireEncryptionKey();
  const defaults = getBankingDefaults(db);

  const exData = await plaidPost<{ access_token?: string; item_id?: string }>(
    baseUrl,
    "/item/public_token/exchange",
    {
      client_id: clientId,
      secret,
      public_token: input.publicToken,
    },
  );
  if (typeof exData.access_token !== "string") {
    throw new Error("Plaid did not return an access token");
  }

  const accessToken = exData.access_token;
  const itemId = String(exData.item_id || `item-${Date.now()}`);

  const acctData = await plaidPost<{ accounts?: PlaidAccount[] }>(baseUrl, "/accounts/get", {
    client_id: clientId,
    secret,
    access_token: accessToken,
  });
  const accounts = acctData.accounts ?? [];
  let countryCodes: string[] = [];
  try {
    countryCodes = plaidCountryCodes(defaults);
  } catch {
    // No business country: /institutions/get_by_id falls back to US.
  }
  const found = await plaidInstitution(creds, accessToken, countryCodes);
  const institution = { id: found.id, name: input.institutionName || found.name || "Plaid" };

  const nowIso = new Date().toISOString();
  const createdConns: Array<typeof bankConnections.$inferSelect> = [];
  const itemAccounts: PlaidItemAccount[] = [];
  const taken = new Set<string>();
  // Without a choice, bank and card accounts; a login with only other kinds imports them all.
  const wanted = new Set(
    input.accountIds ??
      (accounts.some(isDefaultImportedPlaidAccount)
        ? accounts.filter(isDefaultImportedPlaidAccount)
        : accounts
      ).map((a) => a.account_id),
  );

  for (const acct of accounts) {
    const existing = findExistingPlaidConnection(db, acct, institution, taken);
    const info: PlaidItemAccount = {
      accountId: acct.account_id,
      name: plaidAccountName(acct),
      mask: acct.mask ?? null,
      type: acct.type ?? null,
      subtype: acct.subtype ?? null,
      connectionSourceId: null,
    };
    itemAccounts.push(info);
    // An account already in the books is always relinked (it keeps its history); others only when wanted.
    if (!existing && !wanted.has(acct.account_id)) continue;

    const connId = existing?.sourceId ?? `plaid-${acct.account_id}`;
    taken.add(connId);
    const acctName = plaidAccountName(acct);
    const currency = (acct.balances?.iso_currency_code || defaults.baseCurrency).toUpperCase();
    const balance = storedMoney(acct.balances?.current ?? 0, currency);
    const prevRaw = isRecord(existing?.rawJson) ? existing.rawJson : {};
    const relinked = Boolean(existing && prevRaw.itemId && prevRaw.itemId !== itemId);

    if (relinked) {
      // The old login's token goes (and is revoked once no other account uses it).
      await revokeBankCredentials(db, connId);
    }

    // No credentials in raw_json: it is returned by the API.
    const {
      plaidCursor: _cursor,
      connection_error: _error,
      connection_warning: _warning,
      disconnected_at: _disconnected,
      ...keptRaw
    } = prevRaw;
    const previousIds = Array.isArray(prevRaw.previousPlaidAccountIds)
      ? (prevRaw.previousPlaidAccountIds as string[])
      : [];
    const connRaw = {
      ...withImportFrom(keptRaw, input.importFrom),
      source_id: connId,
      provider: "plaid",
      env,
      itemId,
      institutionId: institution.id,
      plaidAccountId: acct.account_id,
      plaidAccountName: acct.name,
      plaidType: acct.type ?? null,
      persistentAccountId: acct.persistent_account_id ?? null,
      institution_name: existing?.institutionName || institution.name,
      account_name: existing?.accountName || acctName,
      currency_code: currency,
      ...(relinked
        ? {
            previousPlaidAccountIds: [
              ...new Set([...previousIds, String(prevRaw.plaidAccountId ?? "")]),
            ].filter(Boolean),
            relinkedAt: nowIso,
          }
        : {}),
    };

    if (existing) {
      db.update(bankConnections)
        .set({
          balance,
          status: "connected",
          lastSyncedAt: nowIso,
          accountMask: existing.accountMask || acct.mask || null,
          rawJson: connRaw,
        })
        .where(eq(bankConnections.sourceId, connId))
        .run();
    } else {
      db.insert(bankConnections)
        .values({
          sourceId: connId,
          institutionName: institution.name,
          accountName: acctName,
          accountMask: acct.mask || null,
          accountType: acct.subtype || acct.type || null,
          currencyCode: currency,
          balance,
          status: "connected",
          lastSyncedAt: nowIso,
          rawJson: connRaw,
        })
        .run();
      giveNewBankAccountLedgerAccount(db, connId);
    }
    await storeBankCredentials(db, connId, "plaid", { accessToken });

    info.connectionSourceId = connId;
    if (existing) info.reused = true;
    const row = db.select().from(bankConnections).where(eq(bankConnections.sourceId, connId)).get();
    if (row) createdConns.push(row);
  }

  rememberItemAccounts(db, itemId, itemAccounts);

  let syncResult = { newTransactions: 0, syncedTransactions: 0, matchedExpenses: 0 };
  if (createdConns.length > 0) {
    const synced = await syncPlaidConnection(db, createdConns[0]!, { accessToken });
    // Connecting reports the whole login.
    syncResult = {
      newTransactions: synced.newTransactionsAllAccounts,
      syncedTransactions: db
        .select({ conn: bankTransactions.bankConnectionSourceId })
        .from(bankTransactions)
        .all()
        .filter((t) => createdConns.some((c) => c.sourceId === t.conn)).length,
      matchedExpenses: synced.matchedExpenses,
    };
  }

  return {
    ok: true,
    provider: "plaid",
    itemId,
    institutionName: institution.name,
    connections: createdConns,
    accounts: itemAccounts,
    ...syncResult,
  };
}

/** Keeps the login's account list on each of its connections (for "Choose accounts" later). */
function rememberItemAccounts(db: DatabaseClient, itemId: string, accounts: PlaidItemAccount[]) {
  const list = accounts.map(({ reused: _reused, connectionSourceId: _c, ...a }) => a);
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (raw.provider !== "plaid" || raw.itemId !== itemId) continue;
    db.update(bankConnections)
      .set({ rawJson: { ...raw, itemAccounts: list } })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }
}

/** Clears "New accounts available" (#340) on every account of a Plaid login. */
function clearNewAccountsFlag(db: DatabaseClient, itemId: unknown) {
  if (!itemId) return;
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (raw.provider !== "plaid" || raw.itemId !== itemId || !("newAccountsAvailable" in raw))
      continue;
    const { newAccountsAvailable: _n, ...rest } = raw;
    db.update(bankConnections)
      .set({ rawJson: rest })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }
}

function plaidConnection(db: DatabaseClient, connectionSourceId: string) {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  const raw = isRecord(conn?.rawJson) ? conn.rawJson : {};
  if (!conn || raw.provider !== "plaid") throw new Error("That account isn't a Plaid connection.");
  return { conn, raw };
}

/**
 * After Plaid's NEW_ACCOUNTS_AVAILABLE (#340) and Link update mode with account selection: fetches
 * the login's accounts again (/accounts/get), so "Choose accounts" lists the new ones, and clears
 * the "New accounts available" notice. With `dismiss`, only clears the notice.
 */
export async function refreshPlaidItemAccounts(
  db: DatabaseClient,
  connectionSourceId: string,
  opts: { dismiss?: boolean } = {},
) {
  const { conn, raw } = plaidConnection(db, connectionSourceId);
  if (!opts.dismiss) {
    const creds = await plaidItemCredentials(db, conn);
    if (!creds) throw new Error("This bank login is no longer connected. Reconnect it first.");
    const { clientId, secret, baseUrl } = resolvePlaidCreds(db);
    const data = await plaidPost<{ accounts?: PlaidAccount[] }>(baseUrl, "/accounts/get", {
      client_id: clientId,
      secret,
      access_token: creds.accessToken,
    });
    const fresh: PlaidItemAccount[] = (data.accounts ?? []).map((acct) => ({
      accountId: acct.account_id,
      name: plaidAccountName(acct),
      mask: acct.mask ?? null,
      type: acct.type ?? null,
      subtype: acct.subtype ?? null,
      connectionSourceId: null,
    }));
    // Accounts listed before but not returned now (no longer shared) stay listed, so imported ones
    // still show as imported.
    const known = Array.isArray(raw.itemAccounts) ? (raw.itemAccounts as PlaidItemAccount[]) : [];
    const ids = new Set(fresh.map((a) => a.accountId));
    rememberItemAccounts(db, String(raw.itemId ?? ""), [
      ...fresh,
      ...known.filter((a) => !ids.has(a.accountId)),
    ]);
    markRemovedAtBankLogin(db, raw.itemId, data.accounts ?? []);
  }
  clearNewAccountsFlag(db, raw.itemId);
  return {
    ...listPlaidItemAccounts(db, connectionSourceId),
    removedAtBank: removedAtBankLogin(db, raw.itemId),
  };
}

/**
 * Plaid Link update mode with account selection (#340) lets the user untick an account Freshbos
 * already imports, which takes Freshbos's access to it away (#351). After Link, each imported
 * account on the login that Plaid no longer returns is marked `removedAtBank`; one that is shared
 * again is cleared. Banking then offers Disconnect (keep history) or Add it back.
 */
function markRemovedAtBankLogin(db: DatabaseClient, itemId: unknown, shared: PlaidAccount[]) {
  if (!itemId) return;
  const ids = new Set(shared.map((a) => a.account_id));
  const persistent = new Set(
    shared.flatMap((a) => (a.persistent_account_id ? [a.persistent_account_id] : [])),
  );
  const now = new Date().toISOString();
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (raw.provider !== "plaid" || raw.itemId !== itemId || row.status === UNLINKED_STATUS)
      continue;
    const accountId =
      typeof raw.plaidAccountId === "string" ? raw.plaidAccountId : row.sourceId.slice(6);
    const stillShared =
      ids.has(accountId) ||
      (typeof raw.persistentAccountId === "string" && persistent.has(raw.persistentAccountId));
    if (stillShared === !raw.removedAtBank) continue;
    const { removedAtBank: _r, ...rest } = raw;
    db.update(bankConnections)
      .set({ rawJson: stillShared ? rest : { ...rest, removedAtBank: now } })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }
}

/** The imported accounts on a Plaid login that were unticked in Plaid Link (#351). */
function removedAtBankLogin(db: DatabaseClient, itemId: unknown) {
  if (!itemId) return [];
  return db
    .select()
    .from(bankConnections)
    .all()
    .filter((row) => {
      const raw = isRecord(row.rawJson) ? row.rawJson : {};
      return (
        raw.provider === "plaid" &&
        raw.itemId === itemId &&
        row.status !== UNLINKED_STATUS &&
        Boolean(raw.removedAtBank)
      );
    })
    .map((row) => ({
      sourceId: row.sourceId,
      institutionName: row.institutionName,
      accountName: row.accountName,
      accountMask: row.accountMask,
    }));
}

/** Thrown when syncing an account that was unticked in Plaid Link (#351). */
export const REMOVED_AT_BANK_MESSAGE =
  "This account was removed from the bank login in Plaid, so it no longer syncs. Add it back, or disconnect it to keep its history.";

/** The accounts on the Plaid login of a connection, and which are imported. */
export function listPlaidItemAccounts(db: DatabaseClient, connectionSourceId: string) {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get();
  const raw = isRecord(conn?.rawJson) ? conn.rawJson : {};
  if (!conn || raw.provider !== "plaid") throw new Error("That account isn't a Plaid connection.");
  const active = activePlaidConnections(db);
  const listed = Array.isArray(raw.itemAccounts) ? (raw.itemAccounts as PlaidItemAccount[]) : [];
  return {
    itemId: String(raw.itemId ?? ""),
    institutionName: conn.institutionName,
    accounts: listed.map((a) => {
      const linked = active.get(a.accountId);
      return {
        ...a,
        connectionSourceId:
          linked && (linked.rawJson as any)?.itemId === raw.itemId ? linked.sourceId : null,
      };
    }),
  };
}

/**
 * Imports more accounts of a connection's Plaid login (ones skipped when it was connected, such as a
 * loan). They share the login's access token; the whole history is fetched again for them, and the
 * transactions already imported are skipped.
 */
export async function addPlaidItemAccounts(
  db: DatabaseClient,
  connectionSourceId: string,
  accountIds: string[],
) {
  const { accounts } = listPlaidItemAccounts(db, connectionSourceId);
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, connectionSourceId))
    .get()!;
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  const secret = await readBankCredentials(db, connectionSourceId);
  if (!secret?.accessToken)
    throw new Error("This login has no stored credentials. Reconnect it first.");
  const defaults = getBankingDefaults(db);
  const nowIso = new Date().toISOString();
  const added: string[] = [];
  for (const id of accountIds) {
    const acct = accounts.find((a) => a.accountId === id);
    if (!acct || acct.connectionSourceId) continue;
    const connId = `plaid-${acct.accountId}`;
    const existing = db
      .select()
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connId))
      .get();
    const connRaw = {
      ...(isRecord(existing?.rawJson) ? existing.rawJson : {}),
      source_id: connId,
      provider: "plaid",
      env: raw.env,
      itemId: raw.itemId,
      institutionId: raw.institutionId ?? null,
      plaidAccountId: acct.accountId,
      plaidAccountName: acct.name,
      plaidType: acct.type,
      institution_name: conn.institutionName,
      account_name: acct.name,
      itemAccounts: raw.itemAccounts,
    };
    if (existing) {
      db.update(bankConnections)
        .set({ status: "connected", rawJson: connRaw })
        .where(eq(bankConnections.sourceId, connId))
        .run();
    } else {
      db.insert(bankConnections)
        .values({
          sourceId: connId,
          institutionName: conn.institutionName,
          accountName: acct.name,
          accountMask: acct.mask,
          accountType: acct.subtype || acct.type,
          currencyCode: conn.currencyCode || defaults.baseCurrency,
          balance: null,
          status: "connected",
          lastSyncedAt: nowIso,
          rawJson: connRaw,
        })
        .run();
      giveNewBankAccountLedgerAccount(db, connId);
    }
    await storeBankCredentials(db, connId, "plaid", { accessToken: secret.accessToken });
    added.push(connId);
  }
  // Accounts were chosen: the "New accounts available" notice (#340) is done.
  clearNewAccountsFlag(db, raw.itemId);
  if (added.length === 0) return { ok: true, added, newTransactions: 0 };
  // Start the login's history over so the new accounts get theirs.
  for (const row of db.select().from(bankConnections).all()) {
    const r = isRecord(row.rawJson) ? row.rawJson : {};
    if (r.provider !== "plaid" || r.itemId !== raw.itemId || !("plaidCursor" in r)) continue;
    const { plaidCursor: _c, ...rest } = r;
    db.update(bankConnections)
      .set({ rawJson: rest })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }
  const fresh = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, added[0]!))
    .get()!;
  const result = await syncPlaidConnection(db, fresh, { accessToken: secret.accessToken });
  return { ok: true, added, newTransactions: result.newTransactionsAllAccounts };
}

/**
 * True when a Plaid transaction is one the account already has from the login it was connected with
 * before (see exchangePlaidPublicToken): the same date, amount and description, imported under one of
 * the account's earlier Plaid account ids. Each stored transaction stands for one new one.
 */
function takeRelinkedDuplicate(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  ptx: { transaction_id: string; account_id: string; date: string; name: string; amount: number },
  consumed: Set<string>,
): boolean {
  const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
  const previous = Array.isArray(raw.previousPlaidAccountIds)
    ? new Set(raw.previousPlaidAccountIds as string[])
    : null;
  if (!previous?.size) return false;
  const amount = parseMinor(ptx.amount, 3);
  const name = normalizeMerchantKey(ptx.name);
  const match = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all()
    .find((tx) => {
      if (consumed.has(tx.sourceId) || tx.date !== ptx.date) return false;
      const txRaw = isRecord(tx.rawJson) ? tx.rawJson : {};
      if (txRaw.plaidAliasId) return false;
      const plaid = isRecord(txRaw.raw) ? txRaw.raw : {};
      return (
        typeof plaid.account_id === "string" &&
        previous.has(plaid.account_id) &&
        parseMinor(tx.amount ?? 0, 3) === amount &&
        normalizeMerchantKey(String(plaid.name ?? tx.description ?? "")) === name
      );
    });
  if (!match) return false;
  consumed.add(match.sourceId);
  // Remember the new id, so this row isn't matched again.
  const matchRaw = isRecord(match.rawJson) ? match.rawJson : {};
  db.update(bankTransactions)
    .set({ rawJson: { ...matchRaw, plaidAliasId: ptx.transaction_id } })
    .where(eq(bankTransactions.sourceId, match.sourceId))
    .run();
  return true;
}

/**
 * Plaid's merchant name, unless Plaid itself isn't sure of it (a LOW or UNKNOWN confidence
 * counterparty, e.g. "FUN" for "SparkFun"); then the bank's own description is used.
 */
function plaidMerchantName(ptx: {
  merchant_name?: string;
  counterparties?: Array<{ name?: string; confidence_level?: string }> | null;
}): string | null {
  if (!ptx.merchant_name) return null;
  const party = (ptx.counterparties ?? []).find((c) => sameText(c.name, ptx.merchant_name));
  if (party && /^(LOW|UNKNOWN)$/i.test(party.confidence_level ?? "")) return null;
  return ptx.merchant_name;
}

/** Connected Plaid accounts by Plaid account id. */
function activePlaidConnections(db: DatabaseClient) {
  const byAccount = new Map<string, typeof bankConnections.$inferSelect>();
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (raw.provider !== "plaid" || row.status === UNLINKED_STATUS) continue;
    const accountId =
      typeof raw.plaidAccountId === "string" ? raw.plaidAccountId : row.sourceId.slice(6);
    byAccount.set(accountId, row);
  }
  return byAccount;
}

async function syncPlaidConnection(
  db: DatabaseClient,
  conn: typeof bankConnections.$inferSelect,
  opts: { accessToken: string },
) {
  const { clientId, secret, baseUrl } = resolvePlaidCreds(db);
  const defaults = getBankingDefaults(db);

  type PlaidTx = {
    transaction_id: string;
    account_id: string;
    date: string;
    name: string;
    merchant_name?: string;
    amount: number;
    iso_currency_code?: string;
    pending?: boolean;
    pending_transaction_id?: string | null;
    personal_finance_category?: PlaidCategory | null;
    category?: string[] | null;
    counterparties?: Array<{ name?: string; type?: string; confidence_level?: string }> | null;
  };

  // Plaid sends what changed since the saved cursor (the whole history without one), a page at a time.
  // Nothing is applied until every page is in: when a page fails (Plaid's
  // TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION included), the cursor stays and the next sync starts over.
  const connRaw = isRecord(conn.rawJson) ? conn.rawJson : {};
  let cursor = typeof connRaw.plaidCursor === "string" ? connRaw.plaidCursor : undefined;
  const added: PlaidTx[] = [];
  const removed = new Set<string>();
  for (;;) {
    const page = await plaidPost<{
      added?: PlaidTx[];
      removed?: Array<{ transaction_id: string }>;
      next_cursor?: string;
      has_more?: boolean;
    }>(baseUrl, "/transactions/sync", {
      client_id: clientId,
      secret,
      access_token: opts.accessToken,
      count: 500,
      ...(cursor ? { cursor } : {}),
    });
    added.push(...(page.added ?? []));
    for (const r of page.removed ?? []) removed.add(r.transaction_id);
    if (!page.has_more) {
      cursor = page.next_cursor ?? cursor;
      break;
    }
    // Without a new cursor the loop would ask for the same page until the Worker runs out of requests.
    if (!page.next_cursor || page.next_cursor === cursor)
      throw new Error("Plaid returned more transactions without a new cursor");
    cursor = page.next_cursor;
  }

  // shortcut: `modified` (a posted charge's name or amount changed by the bank) is not applied, so the
  // transaction and its expense keep the first values; apply it if banks turn out to change them often.
  const becamePosted = new Set(
    added.flatMap((t) => (t.pending_transaction_id ? [t.pending_transaction_id] : [])),
  );
  for (const id of removed) {
    if (becamePosted.has(id)) continue; // it posted: an imported pending row stays and stands in for the posted one, below
    const row = db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, `plaid-tx-${id}`))
      .get();
    // A removed transaction with an expense or another match, or one in a completed reconciliation,
    // stays: the books may already rely on it.
    if (
      row &&
      !row.matchedExpenseSourceId &&
      !nonExpenseMatchedTransactionIds(db).has(row.sourceId) &&
      !isBankTransactionReconciled(db, row.sourceId)
    ) {
      forgetBankTransaction(db, row.sourceId);
      db.delete(bankTransactions).where(eq(bankTransactions.sourceId, row.sourceId)).run();
    }
  }

  let newTransactions = 0;
  const newByAccount = new Map<string, number>();
  const activeByPlaidAccount = activePlaidConnections(db);
  const consumedDuplicates = new Set<string>();

  for (const ptx of added) {
    // A pending charge can still change or vanish: it is imported once it posts.
    if (ptx.pending) continue;
    const txId = `plaid-tx-${ptx.transaction_id}`;
    const existing = db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, txId))
      .get();
    if (existing) continue;
    // Its pending version, imported by an earlier version of this sync, already stands for it.
    if (
      ptx.pending_transaction_id &&
      db
        .select()
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, `plaid-tx-${ptx.pending_transaction_id}`))
        .get()
    ) {
      continue;
    }

    // Only accounts still connected get transactions: one that was disconnected or removed (or never
    // chosen) is skipped, never filed under the account being synced.
    const targetConn = activeByPlaidAccount.get(ptx.account_id);
    if (!targetConn) continue;
    // Before the account's "start importing from" date (#286): already in the books.
    if (isBeforeImportFrom(ptx.date, importFromOf(targetConn))) continue;
    // Reconnected through a new Plaid login: its transactions come again with new ids. One already
    // imported through the old login (same day, amount and description) stands for it.
    if (takeRelinkedDuplicate(db, targetConn, ptx, consumedDuplicates)) continue;

    const currency = (
      ptx.iso_currency_code ||
      targetConn.currencyCode ||
      defaults.baseCurrency
    ).toUpperCase();
    const merchant = cleanMerchantDisplayName(plaidMerchantName(ptx) || ptx.name);
    const description = ptx.name || merchant;
    // Plaid amounts are positive for money leaving the account.
    const isCharge = ptx.amount > 0;
    const chargeAmt = Math.abs(ptx.amount);

    const cat = categorizeTransaction(db, {
      merchant,
      description,
      amount: chargeAmt,
      currencyCode: currency,
      plaidCategory: ptx.personal_finance_category ?? null,
    });
    const targetRaw = isRecord(targetConn.rawJson) ? targetConn.rawJson : {};
    const skipReason = isCharge
      ? autoExpenseSkipReason({
          description,
          merchant,
          plaidCategory: ptx.personal_finance_category ?? null,
          legacyCategory: ptx.category ?? null,
          accountType: typeof targetRaw.plaidType === "string" ? targetRaw.plaidType : null,
        })
      : null;
    // An expense entered by hand for the same spending: held with a Match suggestion (#301).
    const hold =
      isCharge && chargeAmt > 0 && !skipReason
        ? duplicateHold(db, { date: ptx.date, amount: chargeAmt, currencyCode: currency, merchant })
        : null;
    const reviewReason = skipReason ?? (hold ? POSSIBLE_DUPLICATE_REASON : null);

    let matchedExpId: string | null = null;
    if (isCharge && chargeAmt > 0 && !reviewReason && canAutoCreateExpense(db, ptx.date)) {
      matchedExpId = createExpenseFromBankTx(db, {
        txSourceId: txId,
        date: ptx.date,
        merchant,
        description,
        amount: chargeAmt,
        currencyCode: currency,
        bankName: targetConn.institutionName ?? null,
        accountName: targetConn.accountName ?? null,
        categorization: cat,
      });
    }

    db.insert(bankTransactions)
      .values({
        sourceId: txId,
        bankConnectionSourceId: targetConn.sourceId,
        date: ptx.date,
        description,
        merchant,
        amount: storedMoney(ptx.amount, currency),
        currencyCode: currency,
        status: matchedExpId ? "imported" : "unmatched",
        matchedExpenseSourceId: matchedExpId,
        rawJson: {
          id: txId,
          provider: "plaid",
          raw: ptx,
          predictedCategorySourceId: cat.categorySourceId,
          predictedCategoryName: cat.categoryName,
          taxName1: cat.taxName1,
          taxRate1: cat.taxRate1,
          taxAmount1: cat.taxAmount1,
          ...(reviewReason ? { reviewReason } : {}),
          ...hold,
        },
      })
      .run();

    newTransactions++;
    newByAccount.set(targetConn.sourceId, (newByAccount.get(targetConn.sourceId) ?? 0) + 1);
  }

  const lastSyncedAt = new Date().toISOString();
  db.update(bankConnections)
    .set({ lastSyncedAt, status: "connected" })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();
  // The cursor belongs to the Plaid login, which every account connected with it shares; the sync above
  // brought in their transactions too.
  for (const row of db.select().from(bankConnections).all()) {
    const raw = isRecord(row.rawJson) ? row.rawJson : {};
    if (
      row.sourceId !== conn.sourceId &&
      (raw.provider !== "plaid" || !connRaw.itemId || raw.itemId !== connRaw.itemId)
    )
      continue;
    db.update(bankConnections)
      .set({ lastSyncedAt, rawJson: { ...raw, plaidCursor: cursor } })
      .where(eq(bankConnections.sourceId, row.sourceId))
      .run();
  }

  const synced = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .get();
  if (synced) await ensurePlaidWebhook(db, synced, opts.accessToken);

  const allConnTxs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();

  return {
    ok: true,
    provider: "plaid",
    connectionSourceId: conn.sourceId,
    // This account's figures; one sync brings every account on the login (newTransactionsAllAccounts).
    syncedTransactions: allConnTxs.length,
    newTransactions: newByAccount.get(conn.sourceId) ?? 0,
    newTransactionsAllAccounts: newTransactions,
    matchedExpenses: allConnTxs.filter((t) => Boolean(t.matchedExpenseSourceId)).length,
    lastSyncedAt,
  };
}

/** The lock date for a message, in the business's date format (#770). */
function lockedThrough(db: DatabaseClient): string {
  const lock = financialLockDate(db);
  return lock ? businessDate(db, lock) : "the lock date";
}
