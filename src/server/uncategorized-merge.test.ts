// One "Uncategorized Expenses" category (#430): migration 44 merges the "Uncategorized" category
// bank imports made into it, moves everything that pointed at it, and leaves locked periods' numbers
// as they were.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { mergeUncategorizedCategories } from "../db/merge-uncategorized";
import { MIGRATIONS } from "../db/migrations";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Example Store",
      currency: "CAD",
      country: "CA",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

const rows = (sql: string, ...params: unknown[]) =>
  app.sqlite.prepare(sql).all(...params) as Array<Record<string, unknown>>;
const run = (sql: string, ...params: unknown[]) => app.sqlite.prepare(sql).run(...params);

function books(start: string, end: string) {
  const opts = { start, end, asOf: end, currency: "CAD", method: "accrual" as const };
  const pl = runReport(app.db, "profit-loss", opts);
  const card = (label: string) =>
    Number(pl.summaryCards?.find((c) => c.label === label)?.value ?? 0);
  return {
    expenses: card("Total Expenses"),
    cogs: card("Cost of Goods Sold"),
    profit: card("Net Profit (CAD)"),
    uncategorizedRows: pl.rows.filter((r) => /uncategori/i.test(r.label)).map((r) => r.label),
    trialBalance: runReport(app.db, "trial-balance", opts).rows.map((r) => [r.label, ...r.cells]),
  };
}

/**
 * A second Uncategorized category, as old books have them: the API refuses to make one now (#687),
 * so it's created under another name and renamed in the database.
 */
async function legacyCategory(category: string) {
  const made = await api("POST", "resources/expenseCategories", { category: `Legacy ${category}` });
  run(
    "UPDATE expense_categories SET category = ?, raw_json = json_set(raw_json, '$.category', ?) WHERE source_id = ?",
    category,
    category,
    made.sourceId,
  );
  return { ...made, category };
}

const expense = (date: string, amount: number, categorySourceId: string) =>
  api("POST", "resources/expenses", {
    vendor: "Example Supplier",
    currencyCode: "CAD",
    date,
    amount,
    categorySourceId,
  });

it("runs as migration 44", () => {
  expect(MIGRATIONS.find((m) => m.id === 44)?.name).toBe("merge_uncategorized_expense_categories");
});

it("merges 'Uncategorized' into Uncategorized Expenses and keeps locked numbers", async () => {
  const fb = await api("POST", "resources/expenseCategories", {
    category: "Uncategorized Expenses",
  });
  const bank = await legacyCategory("Uncategorized");
  // Posts to Cost of Goods Sold: merging it would move a locked expense, so it stays.
  const cogs = await legacyCategory("Uncategorised");
  await api("PUT", "resources/expenseCategories/" + cogs.sourceId, { isCogs: true });
  const child = await api("POST", "resources/expenseCategories", {
    category: "Example Card Charges",
    parentSourceId: bank.sourceId,
  });

  const lockedExpense = await expense("2026-11-10", 40, bank.sourceId);
  await expense("2026-11-12", 10, fb.sourceId);
  await expense("2026-11-14", 7, cogs.sourceId);
  const openExpense = await expense("2026-12-10", 25, bank.sourceId);

  // A bill line, a recurring expense, a mileage trip, an emailed-receipt draft, a cached AI pick
  // on a bank line and a Reconcile expense refund that name the bank's category.
  run(
    `INSERT INTO bills (source_id, issue_date, due_date, amount, outstanding_amount, currency_code, status, visibility_state, raw_json)
     VALUES ('bill-1', '2026-11-15', '2026-11-30', '30.00', '30.00', 'CAD', 'unpaid', 0, ?)`,
    JSON.stringify({
      lines: [{ categoryid: bank.sourceId, category: "Uncategorized", amount: "30.00" }],
    }),
  );
  run(
    `INSERT INTO bill_lines (bill_source_id, description, amount, currency_code, raw_json) VALUES ('bill-1', 'Paper', '30.00', 'CAD', ?)`,
    JSON.stringify({ categoryid: bank.sourceId, category: "Uncategorized", amount: "30.00" }),
  );
  run(
    `INSERT INTO recurring_expenses (source_id, frequency, category_source_id, template_json, created_at, updated_at)
     VALUES ('rexp-1', 'monthly', ?, ?, '2026-11-01', '2026-11-01')`,
    bank.sourceId,
    JSON.stringify({ vendor: "Example Host", categorySourceId: bank.sourceId }),
  );
  run(
    `INSERT INTO mileage_trips (source_id, date, distance, unit, rate_id, rate, amount, currency_code, category_source_id, created_at, updated_at)
     VALUES ('trip-1', '2026-12-01', '10', 'km', 'r', '0.70', '7.00', 'CAD', ?, '2026-12-01', '2026-12-01')`,
    bank.sourceId,
  );
  run(
    `INSERT INTO expense_drafts (source_id, staff_source_id, fields_json, review_json, created_at) VALUES ('draft-1', 'u', ?, '{}', '2026-12-01')`,
    JSON.stringify({ vendor: "Example Shop", categorySourceId: bank.sourceId }),
  );
  run(
    `INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')`,
  );
  run(
    `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, status, raw_json)
     VALUES ('tx-1', 'bank-1', '2026-12-02', '-5.00', 'CAD', 'Example Shop', 'unmatched', ?)`,
    JSON.stringify({
      category_id: bank.sourceId,
      aiCategory: { categorySourceId: bank.sourceId, runnerUp: null },
    }),
  );
  run(
    `INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at) VALUES ('tx-1', 'expense_refund', ?, '2026-12-02')`,
    bank.sourceId,
  );

  await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
  const november = books("2026-11-01", "2026-11-30");
  const december = books("2026-12-01", "2026-12-31");
  expect(november.expenses + november.cogs).toBe(87); // 40 + 10 + 7 + the 30 bill

  const result = mergeUncategorizedCategories(app.sqlite);
  expect(result).toEqual({
    keptSourceId: fb.sourceId,
    mergedSourceIds: [bank.sourceId],
    skippedSourceIds: [cogs.sourceId],
  });

  // The locked month, and the open one, report and post exactly as before.
  expect(books("2026-11-01", "2026-11-30")).toEqual(november);
  expect(books("2026-12-01", "2026-12-31")).toEqual(december);

  const categoryOf = (sourceId: string) =>
    rows("SELECT category_source_id AS c FROM expenses WHERE source_id = ?", sourceId)[0]?.c;
  expect(categoryOf(lockedExpense.sourceId)).toBe(fb.sourceId);
  expect(categoryOf(openExpense.sourceId)).toBe(fb.sourceId);
  expect(
    rows("SELECT visibility_state AS v FROM expense_categories WHERE source_id = ?", bank.sourceId),
  ).toEqual([{ v: 1 }]);
  expect(
    rows(
      "SELECT parent_source_id AS p FROM expense_categories WHERE source_id = ?",
      child.sourceId,
    ),
  ).toEqual([{ p: fb.sourceId }]);
  const json = (sql: string) => JSON.parse(String(rows(sql)[0]?.j));
  expect(json("SELECT raw_json AS j FROM bills WHERE source_id = 'bill-1'").lines[0]).toEqual({
    categoryid: fb.sourceId,
    category: "Uncategorized Expenses",
    amount: "30.00",
  });
  expect(json("SELECT raw_json AS j FROM bill_lines").categoryid).toBe(fb.sourceId);
  expect(rows("SELECT category_source_id AS c FROM recurring_expenses")).toEqual([
    { c: fb.sourceId },
  ]);
  expect(json("SELECT template_json AS j FROM recurring_expenses").categorySourceId).toBe(
    fb.sourceId,
  );
  expect(rows("SELECT category_source_id AS c FROM mileage_trips")).toEqual([{ c: fb.sourceId }]);
  expect(json("SELECT fields_json AS j FROM expense_drafts").categorySourceId).toBe(fb.sourceId);
  const tx = json("SELECT raw_json AS j FROM bank_transactions");
  expect(tx.aiCategory.categorySourceId).toBe(fb.sourceId);
  // The bank's own data is left alone.
  expect(tx.category_id).toBe(bank.sourceId);
  expect(rows("SELECT match_source_id AS m FROM bank_transaction_matches")).toEqual([
    { m: fb.sourceId },
  ]);

  // The category list offers Uncategorized Expenses once (and the COGS one it couldn't merge).
  const listed = (await api("GET", "resources/expenseCategories")) as Array<{ category: string }>;
  expect(listed.map((c) => c.category).filter((c) => /uncategor/i.test(c))).toEqual([
    "Uncategorised",
    "Uncategorized Expenses",
  ]);

  // Safe to run again: nothing more to merge.
  expect(mergeUncategorizedCategories(app.sqlite).mergedSourceIds).toEqual([]);
});

it("renames a lone 'Uncategorized' category to Uncategorized Expenses", async () => {
  const bank = await api("POST", "resources/expenseCategories", { category: "Uncategorized" });
  const result = mergeUncategorizedCategories(app.sqlite);
  expect(result.keptSourceId).toBe(bank.sourceId);
  expect(
    rows(
      "SELECT category, visibility_state AS v FROM expense_categories WHERE source_id = ?",
      bank.sourceId,
    ),
  ).toEqual([{ category: "Uncategorized Expenses", v: 0 }]);
});

it("does nothing without an Uncategorized category", async () => {
  await api("POST", "resources/expenseCategories", { category: "Example Widgets" });
  expect(mergeUncategorizedCategories(app.sqlite)).toEqual({
    keptSourceId: null,
    mergedSourceIds: [],
    skippedSourceIds: [],
  });
});
