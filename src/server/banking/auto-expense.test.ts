import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  autoExpenseSkipReason,
  configureBankingEnv,
  exchangePlaidPublicToken,
  parseAndImportBankStatement,
  runExpenseCategorizer,
} from "../services/banking-service";

let sqlite: Database.Database;
let db: DatabaseClient;

beforeEach(() => {
  sqlite = new Database(":memory:");
  migrateDatabase(sqlite);
  db = drizzle(sqlite, { schema }) as unknown as DatabaseClient;
  sqlite
    .prepare(
      "INSERT INTO business_settings (business_source_id, company_name, base_currency, country, raw_json) VALUES ('b1', 'Acme Inc.', 'USD', 'US', '{}')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO expense_categories (source_id, category, visibility_state, raw_json) VALUES ('cat-meals', 'Meals & Entertainment', 0, '{}')",
    )
    .run();
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  configureBankingEnv({});
});

const all = (sql: string) => sqlite.prepare(sql).all() as Array<Record<string, unknown>>;

describe("autoExpenseSkipReason", () => {
  it("holds back transfers, card and loan payments and income, and lets spending through", () => {
    expect(autoExpenseSkipReason({ plaidCategory: { primary: "TRANSFER_OUT" } })).toBe("transfer");
    expect(autoExpenseSkipReason({ plaidCategory: { primary: "LOAN_PAYMENTS" } })).toBe(
      "loan or card payment",
    );
    expect(autoExpenseSkipReason({ plaidCategory: { primary: "INCOME" } })).toBe("income");
    expect(autoExpenseSkipReason({ legacyCategory: ["Payment", "Credit Card"] })).toBe(
      "loan or card payment",
    );
    expect(autoExpenseSkipReason({ description: "CREDIT CARD 3333 PAYMENT *//" })).toBe("transfer");
    expect(autoExpenseSkipReason({ description: "Online Transfer to Savings" })).toBe("transfer");
    expect(autoExpenseSkipReason({ description: "Office Store", accountType: "loan" })).toBe(
      "loan account",
    );
    expect(autoExpenseSkipReason({ description: "Office Store" })).toBeNull();
    // Plaid says it is spending: the wording doesn't overrule it.
    expect(
      autoExpenseSkipReason({
        description: "Transfer Coffee Co",
        plaidCategory: { primary: "FOOD_AND_DRINK" },
      }),
    ).toBeNull();
  });
});

describe("Plaid sync", () => {
  it("books only spending as expenses, with a category, and leaves the rest for review", async () => {
    configureBankingEnv({
      SETTINGS_ENCRYPTION_KEY: "test-key",
      PLAID_CLIENT_ID: "client",
      PLAID_SECRET: "secret",
    });
    const tx = (id: string, name: string, amount: number, primary: string, detailed = "") => ({
      transaction_id: id,
      account_id: "acc1",
      date: "2026-12-01",
      name,
      amount,
      iso_currency_code: "USD",
      pending: false,
      personal_finance_category: { primary, detailed },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/item/public_token/exchange")
          return Response.json({ access_token: "access-1", item_id: "item1" });
        if (path === "/accounts/get")
          return Response.json({
            accounts: [
              {
                account_id: "acc1",
                name: "Checking",
                type: "depository",
                balances: { current: 1, iso_currency_code: "USD" },
              },
            ],
          });
        if (path === "/transactions/sync")
          return Response.json({
            added: [
              tx("t1", "Corner Cafe", 12, "FOOD_AND_DRINK", "FOOD_AND_DRINK_COFFEE"),
              tx("t2", "CREDIT CARD 3333 PAYMENT", 25, "LOAN_PAYMENTS"),
              tx("t3", "Transfer to savings", 500, "TRANSFER_OUT"),
              tx("t4", "Hardware Store", 30, "GENERAL_MERCHANDISE"),
            ],
            removed: [],
            next_cursor: "c1",
            has_more: false,
          });
        return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
      }),
    );
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });

    const rows = all(
      `SELECT t.source_id AS id, t.status, json_extract(t.raw_json, '$.reviewReason') AS reason, c.category
       FROM bank_transactions t
       LEFT JOIN expenses e ON e.source_id = t.matched_expense_source_id
       LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
       ORDER BY t.source_id`,
    );
    expect(rows).toEqual([
      { id: "plaid-tx-t1", status: "imported", reason: null, category: "Meals & Entertainment" },
      { id: "plaid-tx-t2", status: "unmatched", reason: "loan or card payment", category: null },
      { id: "plaid-tx-t3", status: "unmatched", reason: "transfer", category: null },
      {
        id: "plaid-tx-t4",
        status: "imported",
        reason: null,
        category: "Uncategorized Expenses",
      },
    ]);

    // The categorizer doesn't turn the held-back ones into expenses later.
    runExpenseCategorizer(db);
    expect(all("SELECT COUNT(*) AS n FROM expenses")).toEqual([{ n: 2 }]);
  });
});

describe("statement import", () => {
  it("doesn't create an expense for a card payment line", () => {
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')`,
      )
      .run();
    const result = parseAndImportBankStatement(db, {
      content: [
        "Date,Description,Amount",
        "2026-12-02,CREDIT CARD 3333 PAYMENT,-250.00",
        "2026-12-03,Paper Store,-19.00",
      ].join("\n"),
      filename: "s.csv",
      bankConnectionSourceId: "bank-1",
      autoConvertExpenses: true,
    });
    expect(result.importedTransactionsCount).toBe(2);
    expect(result.createdExpensesCount).toBe(1);
  });
});

describe("Uncategorized Expenses (#430)", () => {
  const importLine = (description: string) =>
    parseAndImportBankStatement(db, {
      content: ["Date,Description,Amount", `2026-12-03,${description},-19.00`].join("\n"),
      filename: "s.csv",
      bankConnectionSourceId: "bank-1",
      autoConvertExpenses: true,
    });
  beforeEach(() => {
    sqlite
      .prepare(
        `INSERT INTO bank_connections (source_id, institution_name, account_name, status, raw_json) VALUES ('bank-1', 'First Bank', 'Checking', 'manual', '{}')`,
      )
      .run();
  });
  const uncategorized = () =>
    all(
      `SELECT c.source_id AS id, c.category FROM expenses e JOIN expense_categories c ON c.source_id = e.category_source_id`,
    );

  it("files an unmatched line under a new Uncategorized Expenses category, not 'Uncategorized'", () => {
    expect(importLine("Paper Store").createdExpensesCount).toBe(1);
    expect(uncategorized()).toEqual([
      { id: expect.any(String), category: "Uncategorized Expenses" },
    ]);
    importLine("Another Shop");
    expect(
      all("SELECT category FROM expense_categories WHERE category LIKE 'Uncategori%'"),
    ).toEqual([{ category: "Uncategorized Expenses" }]);
  });

  it("uses the Uncategorized Expenses category a FreshBooks import brought in", () => {
    sqlite
      .prepare(
        "INSERT INTO expense_categories (source_id, category, visibility_state, raw_json) VALUES ('3001', 'Uncategorized Expenses', 0, '{}')",
      )
      .run();
    importLine("Paper Store");
    expect(uncategorized()).toEqual([{ id: "3001", category: "Uncategorized Expenses" }]);
    expect(all("SELECT COUNT(*) AS n FROM expense_categories")).toEqual([{ n: 2 }]);
  });
});
