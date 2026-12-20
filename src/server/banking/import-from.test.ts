import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  importFromForPreset,
  isBeforeImportFrom,
  normalizeImportFrom,
  plaidDaysRequested,
} from "../../shared/bank-import-from";
import {
  configureBankingEnv,
  connectSimpleFin,
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  guessAccountType,
  parseAndImportBankStatement,
  relinkPlaidConnection,
  syncBankConnection,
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
  configureBankingEnv({
    SETTINGS_ENCRYPTION_KEY: "test-key",
    PLAID_CLIENT_ID: "client",
    PLAID_SECRET: "secret",
  });
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  configureBankingEnv({});
});

const all = (q: string) => sqlite.prepare(q).all() as Array<Record<string, unknown>>;
const posted = (date: string) => Date.parse(`${date}T17:00:00Z`) / 1000;

describe("start importing from (#286)", () => {
  it("works out preset dates and Plaid's days of history", () => {
    expect(importFromForPreset("all", "2026-12-18")).toBeNull();
    expect(importFromForPreset("today", "2026-12-18")).toBe("2026-12-18");
    expect(importFromForPreset("month", "2026-12-18")).toBe("2026-12-01");
    expect(importFromForPreset("year", "2026-12-18")).toBe("2026-01-01");
    expect(importFromForPreset("custom", "2026-12-18", "2026-02-30")).toBeNull();
    expect(normalizeImportFrom("2026-11-05")).toBe("2026-11-05");
    expect(isBeforeImportFrom("2026-11-04", "2026-11-05")).toBe(true);
    expect(isBeforeImportFrom("2026-11-05", "2026-11-05")).toBe(false);
    expect(isBeforeImportFrom("2026-01-01", null)).toBe(false);
    expect(plaidDaysRequested("2026-12-01", "2026-12-18")).toBe(18);
    expect(plaidDaysRequested("2020-01-01", "2026-12-18")).toBe(730);
    expect(plaidDaysRequested(null, "2026-12-18")).toBeUndefined();
  });

  it("SimpleFIN: asks the bridge from the start date, skips earlier rows and keeps the date", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Response.json({
        accounts: [
          {
            id: "ACT-1",
            name: "Checking",
            currency: "USD",
            balance: "10",
            transactions: [
              { id: "old", posted: posted("2026-10-30"), amount: "-5.00", payee: "Corner Cafe" },
              { id: "new", posted: posted("2026-11-02"), amount: "-7.00", payee: "Corner Cafe" },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await connectSimpleFin(db, {
      accessUrl: "https://user:pass@bridge.simplefin.org/simplefin",
      importFrom: "2026-11-01",
    });
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(Number(url.searchParams.get("start-date"))).toBeLessThanOrEqual(
      Date.parse("2026-11-01T00:00:00Z") / 1000,
    );
    expect(all("SELECT source_id FROM bank_transactions")).toEqual([
      { source_id: "sfin-ACT-1-new" },
    ]);
    // A later sync keeps the start date, and the opening balance set on the Accounting page.
    sqlite.exec(
      `UPDATE bank_connections SET raw_json = json_set(raw_json, '$.openingBalance', '250.00', '$.openingBalanceDate', '2026-11-01')`,
    );
    await syncBankConnection(db, "simplefin-ACT-1");
    expect(
      all(
        "SELECT json_extract(raw_json, '$.openingBalance') AS b, json_extract(raw_json, '$.openingBalanceDate') AS d FROM bank_connections",
      ),
    ).toEqual([{ b: "250.00", d: "2026-11-01" }]);
    expect(all("SELECT json_extract(raw_json, '$.importFrom') AS d FROM bank_connections")).toEqual(
      [{ d: "2026-11-01" }],
    );
    expect(all("SELECT COUNT(*) AS n FROM bank_transactions")).toEqual([{ n: 1 }]);
  });

  it("SimpleFIN: guesses a new account's type from its name, then keeps the one it has", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          accounts: [
            { id: "ACT-1", name: "Business Platinum Card", currency: "USD", balance: "-120.00" },
            { id: "ACT-2", name: "Visa Signature 1234", currency: "USD", balance: "-45.00" },
          ],
        }),
      ),
    );
    const connect = () =>
      connectSimpleFin(db, { accessUrl: "https://user:pass@bridge.simplefin.org/simplefin" });
    const types = () =>
      all("SELECT source_id AS id, account_type AS type FROM bank_connections ORDER BY source_id");
    await connect();
    expect(types()).toEqual([
      { id: "simplefin-ACT-1", type: "checking" },
      { id: "simplefin-ACT-2", type: "credit_card" },
    ]);
    // The owner corrects the first one in Banking; syncing or connecting again doesn't undo it.
    sqlite.exec(
      "UPDATE bank_connections SET account_type = 'credit_card' WHERE source_id = 'simplefin-ACT-1'",
    );
    await syncBankConnection(db, "simplefin-ACT-1");
    sqlite.exec(
      "UPDATE bank_connections SET status = 'unlinked' WHERE source_id = 'simplefin-ACT-1'",
    );
    await connect();
    expect(types().map((a) => a.type)).toEqual(["credit_card", "credit_card"]);
  });

  it("guesses an account's type from its name", () => {
    expect(guessAccountType("Visa Signature")).toBe("credit_card");
    expect(guessAccountType("Business Credit Card (1234)")).toBe("credit_card");
    expect(guessAccountType("High Yield Savings")).toBe("savings");
    expect(guessAccountType("Credit-Card 1234")).toBe("credit_card");
    expect(guessAccountType("Visa Debit")).toBe("checking");
    expect(guessAccountType("Visa Check Card")).toBe("checking");
    expect(guessAccountType("Prepaid Visa")).toBe("checking");
    expect(guessAccountType("Credit Union Checking")).toBe("checking");
    expect(guessAccountType("Operating")).toBe("checking");
  });

  function fakePlaid(calls: Array<{ path: string; body: Record<string, unknown> }>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        calls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) });
        if (path === "/link/token/create") return Response.json({ link_token: "link-1" });
        if (path === "/item/public_token/exchange")
          return Response.json({ access_token: "access-1", item_id: "item1" });
        if (path === "/item/get") return Response.json({ item: { institution_id: "ins_1" } });
        if (path === "/institutions/get_by_id")
          return Response.json({ institution: { name: "First Platypus Bank" } });
        if (path === "/accounts/get")
          return Response.json({
            accounts: [
              {
                account_id: "acc1",
                name: "Checking",
                mask: "0000",
                type: "depository",
                balances: { current: 1, iso_currency_code: "USD" },
              },
            ],
          });
        if (path === "/transactions/sync")
          return Response.json({
            added: ["2026-10-15", "2026-11-20"].map((date, i) => ({
              transaction_id: `t${i}`,
              account_id: "acc1",
              date,
              name: "Corner Cafe",
              amount: 4.5,
              iso_currency_code: "USD",
              pending: false,
            })),
            removed: [],
            next_cursor: "c1",
            has_more: false,
          });
        return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
      }),
    );
  }

  it("Plaid: requests enough history for a new login and skips earlier transactions", async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
    fakePlaid(calls);
    await createPlaidLinkToken(db, { importFrom: "2026-11-01" });
    const link = calls.find((c) => c.path === "/link/token/create")!;
    expect(link.body.transactions).toEqual({ days_requested: expect.any(Number) });

    await exchangePlaidPublicToken(db, { publicToken: "public-1", importFrom: "2026-11-01" });
    expect(all("SELECT date FROM bank_transactions")).toEqual([{ date: "2026-11-20" }]);

    // Reconnect can move the date: back to everything, and the next sync brings the rest.
    await relinkPlaidConnection(db, "plaid-acc1", { importFrom: null });
    sqlite
      .prepare("UPDATE bank_connections SET raw_json = json_remove(raw_json, '$.plaidCursor')")
      .run();
    await syncBankConnection(db, "plaid-acc1");
    expect(all("SELECT date FROM bank_transactions ORDER BY date")).toEqual([
      { date: "2026-10-15" },
      { date: "2026-11-20" },
    ]);
  });

  it("statement imports skip rows before the account's start date, or a date given", () => {
    const content =
      "Date,Description,Amount\n2026-10-02,Coffee Shop,-4.50\n2026-11-02,Bakery,-6.00\n";
    const first = parseAndImportBankStatement(db, {
      content,
      filename: "statement.csv",
      institutionName: "First Bank",
      importFrom: "2026-11-01",
    });
    expect(first).toMatchObject({ importedTransactionsCount: 1, skippedBeforeStartCount: 1 });
    sqlite
      .prepare(
        "UPDATE bank_connections SET raw_json = json_set(raw_json, '$.importFrom', '2026-11-01')",
      )
      .run();
    // Omitted: the account's own start date applies (the November row is a duplicate now).
    const again = parseAndImportBankStatement(db, {
      content,
      filename: "statement.csv",
      institutionName: "First Bank",
    });
    expect(again).toMatchObject({ importedTransactionsCount: 0, skippedBeforeStartCount: 1 });
    // null imports every row.
    const everything = parseAndImportBankStatement(db, {
      content,
      filename: "statement.csv",
      institutionName: "First Bank",
      importFrom: null,
    });
    expect(everything).toMatchObject({ importedTransactionsCount: 1, skippedBeforeStartCount: 0 });
  });
});
