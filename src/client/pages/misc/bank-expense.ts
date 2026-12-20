// "Create expense" from a bank transaction (Banking and Reconcile): what the dialog starts with and
// what it sends. The server fills in the transaction's date and amount and matches the two.

import { isUncategorizedName } from "../../../shared/uncategorized";

/** GET /api/banking/transactions/:id/create-expense: the suggestion the dialog starts from. */
export type BankExpenseSuggestion = {
  transactionSourceId: string;
  date: string;
  amount: string;
  currencyCode: string;
  vendor: string;
  notes: string;
  categorySourceId: string | null;
  categoryName: string | null;
  /** How the category was found: "merchant:…", "historical:…", "plaid:…", "keyword:…" or "none". */
  source: string;
  suggested: boolean;
  taxName1: string | null;
  taxPercent1: string | null;
};

/** GET /api/banking/transactions/:id/ai-category: the AI's pick and why (#288). */
export type BankAiCategory = {
  available: boolean;
  message?: string;
  skipped?: "history" | "money_in";
  categorySourceId: string | null;
  categoryName: string | null;
  probability: number;
  model: string | null;
  confident: boolean;
  reason: string | null;
  cached: boolean;
};

/**
 * Whether the dialog takes the AI's category as its starting value: only when the rules suggested
 * nothing, nothing was chosen yet, and the AI is as sure as the owner's auto-apply threshold.
 */
export function shouldPrefillAiCategory(
  suggestion: Pick<BankExpenseSuggestion, "suggested">,
  ai: BankAiCategory | undefined,
  currentCategory: string,
): boolean {
  return Boolean(
    ai?.available &&
    ai.confident &&
    ai.categorySourceId &&
    !suggestion.suggested &&
    !currentCategory,
  );
}

export type BankExpenseValues = {
  categorySourceId: string;
  vendor: string;
  /** "" for no tax; otherwise "name|percent" of one of the user's taxes. */
  tax: string;
  clientSourceId: string;
  projectSourceId: string;
  billable: boolean;
  markupPercent: string;
  notes: string;
};

export const taxKey = (name: string | null, percent: string | null) =>
  name ? `${name}|${percent ?? ""}` : "";

export function initialBankExpenseValues(s: BankExpenseSuggestion): BankExpenseValues {
  return {
    categorySourceId: s.categorySourceId ?? "",
    vendor: s.vendor,
    tax: taxKey(s.taxName1, s.taxPercent1),
    clientSourceId: "",
    projectSourceId: "",
    billable: false,
    markupPercent: "0",
    notes: s.notes,
  };
}

/** Where a suggested category came from, in words. */
export function suggestionSourceLabel(source: string): string {
  if (source.startsWith("merchant:") || source.startsWith("historical:"))
    return "from your earlier expenses";
  if (source.startsWith("plaid:")) return "from the bank's category";
  if (source.startsWith("keyword:")) return "from the description";
  return "";
}

/** Why the dialog can't be saved yet, or null. */
export function bankExpenseProblem(v: BankExpenseValues): string | null {
  if (!v.categorySourceId) return "Choose a category.";
  if (v.billable && !v.clientSourceId) return "Choose the client to bill.";
  const markup = Number(v.markupPercent || 0);
  if (v.billable && (!Number.isFinite(markup) || markup < 0 || markup > 1000))
    return "Markup must be between 0 and 1000%.";
  return null;
}

/** The POST body: the dialog's choices (tax included in the bank amount). */
export function bankExpensePayload(v: BankExpenseValues): Record<string, unknown> {
  const [taxName, taxPercent] = v.tax ? v.tax.split("|") : ["", ""];
  return {
    categorySourceId: v.categorySourceId,
    vendor: v.vendor.trim(),
    notes: v.notes,
    taxName1: taxName || null,
    taxPercent1: taxName ? taxPercent || null : null,
    clientSourceId: v.clientSourceId || null,
    projectSourceId: v.projectSourceId || null,
    billable: Boolean(v.billable && v.clientSourceId),
    ...(v.billable && v.clientSourceId ? { markupPercent: v.markupPercent || "0" } : {}),
  };
}

/**
 * True when Banking can create the expense in one click: the transaction already has a category
 * suggestion (not Uncategorized Expenses) and nothing flagged it for review (a transfer, a card payment).
 */
export function hasCategorySuggestion(tx: { categoryName: string; reviewReason: string | null }) {
  const name = tx.categoryName.trim();
  return Boolean(name) && !isUncategorizedName(name) && !tx.reviewReason;
}
