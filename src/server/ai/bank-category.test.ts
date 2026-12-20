import { afterEach, describe, expect, it } from "vite-plus/test";
import { bankTransactions, expenseCategories, expenses } from "../../db/schema";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { clearMerchantModelCache } from "../services/banking-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { aiCategoryForBankTransaction } from "./bank-category";
import { configureAiBinding, setWorkersAiLocalOnly } from "./decider";
import type { WorkersAiBinding } from "./decider";

/** A fake Workers AI decision model: Globex Air is Travel (93%), Meals 15%; anything else "none". */
function fakeBinding() {
  const calls: string[] = [];
  const binding: WorkersAiBinding = {
    async run(model, inputs) {
      const criteria = (inputs as any).questions.category.criteria as Record<string, string>;
      const merchant = (inputs as any).state.transaction.merchant as string;
      calls.push(merchant);
      const find = (name: string) => Object.keys(criteria).find((k) => criteria[k] === name)!;
      const travel = find("Travel");
      const meals = find("Meals & Entertainment");
      const known = merchant === "Globex Air";
      const key = known ? travel : "none";
      const probabilities: Record<string, number> = {};
      for (const k of Object.keys(criteria)) probabilities[k] = 0.002;
      probabilities[key] = known ? 0.93 : 0.8;
      if (known) probabilities[meals] = 0.15;
      return {
        model,
        answers: { category: { choice: key, probabilities, confidence: probabilities[key] } },
        usage: { input_tokens: 100, output_tokens: 0 },
      };
    },
  };
  configureAiBinding(binding);
  return calls;
}

function setup(ai: Record<string, unknown> = { provider: "cloudflare" }) {
  const app = createTestApp();
  ensureDefaultExpenseCategories(app.db);
  writeSettingsSection(app.db, "ai", ai);
  const addTx = (sourceId: string, merchant: string, amount = "420.00") =>
    app.db
      .insert(bankTransactions)
      .values({
        sourceId,
        bankConnectionSourceId: "bank-1",
        date: "2026-12-01",
        merchant,
        description: `${merchant} 0042`,
        amount,
        currencyCode: "USD",
        status: "unmatched",
        rawJson: {},
      })
      .run();
  return { ...app, addTx };
}

afterEach(() => {
  configureAiBinding(null);
  setWorkersAiLocalOnly(false);
});

describe("AI category for a bank row (#288)", () => {
  it("asks the model once, caches it, and explains the pick", async () => {
    const calls = fakeBinding();
    const { db, addTx } = setup();
    addTx("tx-1", "Globex Air");
    const first = await aiCategoryForBankTransaction(db, "tx-1");
    expect(first).toMatchObject({
      available: true,
      categoryName: "Travel",
      confident: true,
      cached: false,
    });
    expect(first.reason).toMatch(/93% sure/);
    expect(first.reason).toMatch(/next most likely: Meals & Entertainment \(15%\)/);
    const again = await aiCategoryForBankTransaction(db, "tx-1");
    expect(again).toMatchObject({ categoryName: "Travel", cached: true });
    expect(calls).toEqual(["Globex Air"]);
  });

  it("says when nothing fits, and doesn't ask when the rules know the merchant", async () => {
    const calls = fakeBinding();
    const { db, addTx } = setup();
    addTx("tx-2", "Unknown Vendor");
    expect(await aiCategoryForBankTransaction(db, "tx-2")).toMatchObject({
      available: true,
      categorySourceId: null,
      confident: false,
      reason: expect.stringMatching(/found no category/),
    });
    // Your own history: the rules answer, the model isn't asked.
    const travel = db
      .select()
      .from(expenseCategories)
      .all()
      .find((c) => c.category === "Travel")!.sourceId;
    for (let i = 0; i < 3; i++)
      db.insert(expenses)
        .values({
          sourceId: `e${i}`,
          vendor: "Initech Rail",
          amount: "10.00",
          currencyCode: "USD",
          date: "2026-11-0" + (i + 1),
          categorySourceId: travel,
          rawJson: {},
        })
        .run();
    clearMerchantModelCache(db);
    addTx("tx-3", "Initech Rail");
    expect(await aiCategoryForBankTransaction(db, "tx-3")).toMatchObject({ skipped: "history" });
    // Money in isn't an expense.
    addTx("tx-4", "Globex Air", "-20.00");
    expect(await aiCategoryForBankTransaction(db, "tx-4")).toMatchObject({ skipped: "money_in" });
    expect(calls).toEqual(["Unknown Vendor"]);
  });

  it("is unavailable when AI categorization is off", async () => {
    const { db, addTx } = setup({});
    addTx("tx-5", "Globex Air");
    expect(await aiCategoryForBankTransaction(db, "tx-5")).toMatchObject({
      available: false,
      message: expect.stringMatching(/Settings → AI/),
    });
  });

  it("is served at GET /api/banking/transactions/:id/ai-category", async () => {
    fakeBinding();
    const t = setup();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    t.addTx("tx-6", "Globex Air");
    const res = await t.request("GET", "/api/banking/transactions/tx-6/ai-category");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ data: { categoryName: "Travel", confident: true } });
  });
});
