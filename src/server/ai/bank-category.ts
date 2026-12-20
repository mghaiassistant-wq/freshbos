/**
 * The AI's category for a bank transaction, for the Create expense dialog (#288). The categorizer in
 * ./categorize.ts only looks at expenses that exist; a bank row that wasn't booked yet (held for
 * review, or a charge in the locked period) is asked about here, before its expense is created.
 *
 * - Only when AI categorization is set up (Settings → AI), and only for a charge whose category the
 *   rules didn't find in your own expenses: history is cheaper and usually right.
 * - Cached on the bank transaction (raw_json.aiCategory), so opening the dialog again doesn't call
 *   the model again. A cached category that was since deleted or hidden is asked again.
 * - The reason says which model, how sure it is and the runner-up; the decision model gives
 *   probabilities, not prose, so nothing is made up. Only the merchant, a scrubbed description, the
 *   amount, currency and date are sent (as for expenses).
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankTransactions } from "../../db/schema";
import { currencyDecimals, formatMinor, parseMinor } from "../../shared/money";
import { categorizeTransaction } from "../services/banking-service";
import { getBusinessProfile } from "../settings-store";
import {
  aiConfigProblem,
  businessContext,
  decideCategory,
  loadCategoryOptions,
  resolveAiConfig,
} from "./categorize";
import { createDecider } from "./decider";

export type BankAiCategory = {
  /** False when AI categorization isn't set up (`message` says why) or isn't needed. */
  available: boolean;
  message?: string;
  /** "history": the rules found it in your own expenses, so the model wasn't asked. */
  skipped?: "history" | "money_in";
  categorySourceId: string | null;
  categoryName: string | null;
  probability: number;
  model: string | null;
  /** At or above the owner's auto-apply threshold (Settings → AI). */
  confident: boolean;
  reason: string | null;
  cached: boolean;
};

type Cached = {
  categorySourceId: string | null;
  probability: number;
  model: string;
  runnerUp: { categorySourceId: string; probability: number } | null;
  at: string;
};

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const pct = (p: number) => `${Math.round(p * 100)}%`;

function empty(extra: Partial<BankAiCategory>): BankAiCategory {
  return {
    available: false,
    categorySourceId: null,
    categoryName: null,
    probability: 0,
    model: null,
    confident: false,
    reason: null,
    cached: false,
    ...extra,
  };
}

/** The plaid category the bank sent with a row (helps the rules, as in suggestExpenseForTransaction). */
function plaidCategoryOf(raw: unknown) {
  const r = isRecord(raw) && isRecord(raw.raw) ? raw.raw : null;
  const pfc = r?.personal_finance_category;
  return isRecord(pfc) ? (pfc as { primary?: string; detailed?: string }) : null;
}

export async function aiCategoryForBankTransaction(
  db: DatabaseClient,
  txSourceId: string,
): Promise<BankAiCategory> {
  const tx = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, txSourceId))
    .get();
  if (!tx)
    throw Object.assign(new Error(`Bank transaction '${txSourceId}' not found`), { status: 404 });
  const cfg = resolveAiConfig(db);
  const problem = aiConfigProblem(cfg);
  if (!cfg || problem) return empty({ message: problem ?? "AI categorization is off." });

  const currency = (tx.currencyCode || getBusinessProfile(db).currency).toUpperCase();
  const decimals = currencyDecimals(currency);
  const minor = parseMinor(tx.amount ?? 0, decimals);
  if (minor <= 0) return empty({ available: true, skipped: "money_in" });

  const rules = categorizeTransaction(db, {
    merchant: tx.merchant,
    description: tx.description,
    amount: tx.amount,
    currencyCode: currency,
    plaidCategory: plaidCategoryOf(tx.rawJson),
  });
  if (/^(merchant|historical):/.test(rules.matchedRule ?? ""))
    return empty({ available: true, skipped: "history" });

  const { options, nameById } = loadCategoryOptions(db);
  const active = new Set(options.map((o) => o.sourceId));
  const describe = (c: Cached, cached: boolean): BankAiCategory => {
    const name = c.categorySourceId ? (nameById.get(c.categorySourceId) ?? null) : null;
    const runnerUp =
      c.runnerUp && active.has(c.runnerUp.categorySourceId)
        ? `; next most likely: ${nameById.get(c.runnerUp.categorySourceId)} (${pct(c.runnerUp.probability)})`
        : "";
    return {
      available: true,
      categorySourceId: c.categorySourceId,
      categoryName: name,
      probability: c.probability,
      model: c.model,
      confident: Boolean(c.categorySourceId) && c.probability >= cfg.threshold,
      reason: c.categorySourceId
        ? `${c.model} is ${pct(c.probability)} sure, from the merchant, description and amount${runnerUp}.`
        : `${c.model} found no category that fits (${pct(c.probability)} sure).`,
      cached,
    };
  };

  const raw = isRecord(tx.rawJson) ? tx.rawJson : {};
  const cached = isRecord(raw.aiCategory) ? (raw.aiCategory as Cached) : null;
  if (cached && (cached.categorySourceId === null || active.has(cached.categorySourceId)))
    return describe(cached, true);
  if (!options.length)
    return empty({ message: "Add expense categories first, so the AI has some to choose from." });

  try {
    const adapter = await createDecider(cfg);
    const decided = await decideCategory(
      adapter,
      {
        merchant: tx.merchant,
        description: tx.description,
        amount: formatMinor(minor, decimals),
        currency,
        date: tx.date,
      },
      options,
      businessContext(db),
    );
    const byKey = new Map(options.map((o) => [o.key, o.sourceId] as const));
    const picked = byKey.get(decided.key) ?? null;
    const second = Object.entries(decided.probabilities)
      .filter(([k]) => k !== decided.key && byKey.has(k))
      .sort((a, b) => b[1] - a[1])[0];
    const result: Cached = {
      categorySourceId: picked,
      probability: decided.probability,
      model: decided.model,
      runnerUp:
        second && second[1] >= 0.1
          ? { categorySourceId: byKey.get(second[0])!, probability: second[1] }
          : null,
      at: new Date().toISOString(),
    };
    db.update(bankTransactions)
      .set({ rawJson: { ...raw, aiCategory: result } })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    return describe(result, false);
  } catch (err) {
    // Not cached: the next time the dialog opens it asks again.
    return empty({
      available: true,
      message:
        `The AI couldn't suggest a category: ${err instanceof Error ? err.message : String(err)}`.slice(
          0,
          300,
        ),
    });
  }
}
