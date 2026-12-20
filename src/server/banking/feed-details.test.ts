import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  configureBankingEnv,
  connectSimpleFin,
  exchangePlaidPublicToken,
  joinDistinct,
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

const all = (sql: string) => sqlite.prepare(sql).all() as Array<Record<string, unknown>>;

describe("SimpleFIN details", () => {
  it("joins payee, description and memo without repeating them", () => {
    expect(joinDistinct(["Grocery store", "Grocery store", "LOCAL GROCER STORE #1133"])).toBe(
      "Grocery store LOCAL GROCER STORE #1133",
    );
    expect(joinDistinct(["Acme", "Acme Inc. purchase", null])).toBe("Acme Inc. purchase");
    expect(joinDistinct(["", undefined])).toBe("");
  });

  it("has no made-up mask, and says when a setup token was already claimed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          accounts: [
            {
              id: "Demo Checking",
              name: "Checking",
              currency: "USD",
              balance: "10",
              transactions: [
                {
                  id: "t1",
                  posted: 1764590400,
                  amount: "-5.00",
                  payee: "Corner Cafe",
                  description: "Corner Cafe",
                },
              ],
            },
            {
              id: "Demo Savings",
              name: "Savings",
              currency: "USD",
              balance: "100",
              transactions: [
                {
                  id: "t2",
                  posted: 1764590400,
                  amount: "-7.00",
                  payee: "Grocery store",
                  description: "LOCAL GROCER STORE #1133",
                },
              ],
            },
          ],
        }),
      ),
    );
    await connectSimpleFin(db, { accessUrl: "https://user:pass@bridge.simplefin.org/simplefin" });
    expect(
      all("SELECT account_mask, account_type FROM bank_connections ORDER BY account_name"),
    ).toEqual([
      { account_mask: null, account_type: "checking" },
      { account_mask: null, account_type: "savings" },
    ]);
    // The payee is the merchant; the description is the bank's text, without the payee in front.
    expect(all("SELECT merchant, description FROM bank_transactions ORDER BY description")).toEqual(
      [
        { merchant: "Corner Cafe", description: "Corner Cafe" },
        { merchant: "Grocery store", description: "LOCAL GROCER STORE #1133" },
      ],
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("forbidden", { status: 403 })),
    );
    const token = Buffer.from("https://bridge.simplefin.org/simplefin/claim/abc").toString(
      "base64",
    );
    await expect(connectSimpleFin(db, { setupToken: token })).rejects.toThrow(/already used/);
    errorSpy.mockRestore();
  });
});

describe("Plaid details", () => {
  function fakePlaid() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/item/public_token/exchange")
          return Response.json({ access_token: "access-1", item_id: "item1" });
        if (path === "/item/get") return Response.json({ item: { institution_id: "ins_109508" } });
        if (path === "/institutions/get_by_id")
          return Response.json({ institution: { name: "First Platypus Bank" } });
        if (path === "/accounts/get")
          return Response.json({
            accounts: ["acc1", "acc2"].map((id) => ({
              account_id: id,
              name: `Account ${id}`,
              mask: "0000",
              type: "depository",
              balances: { current: 1, iso_currency_code: "USD" },
            })),
          });
        if (path === "/transactions/sync")
          return Response.json({
            added: [
              {
                transaction_id: "t1",
                account_id: "acc1",
                date: "2026-12-01",
                name: "SparkFun",
                merchant_name: "FUN",
                counterparties: [{ name: "FUN", type: "merchant", confidence_level: "LOW" }],
                amount: 89.4,
                iso_currency_code: "USD",
                pending: false,
              },
              {
                transaction_id: "t2",
                account_id: "acc2",
                date: "2026-12-01",
                name: "UBER 063015 SF**POOL**",
                merchant_name: "Uber",
                counterparties: [{ name: "Uber", type: "merchant", confidence_level: "VERY_HIGH" }],
                amount: 6.33,
                iso_currency_code: "USD",
                pending: false,
              },
            ],
            removed: [],
            next_cursor: "c1",
            has_more: false,
          });
        return Response.json({ error_code: "NOT_FOUND" }, { status: 404 });
      }),
    );
  }

  it("names the connection after the bank and keeps Plaid's real mask", async () => {
    fakePlaid();
    const result = await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    expect(result.institutionName).toBe("First Platypus Bank");
    expect(all("SELECT institution_name, account_mask FROM bank_connections")).toEqual([
      { institution_name: "First Platypus Bank", account_mask: "0000" },
      { institution_name: "First Platypus Bank", account_mask: "0000" },
    ]);
  });

  it("uses the bank's description when Plaid isn't sure of the merchant", async () => {
    fakePlaid();
    await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    expect(all("SELECT merchant FROM bank_transactions ORDER BY source_id")).toEqual([
      { merchant: "SparkFun" },
      { merchant: "Uber" },
    ]);
  });

  it("reports new transactions for the account synced and for the whole login", async () => {
    fakePlaid();
    const connected = await exchangePlaidPublicToken(db, { publicToken: "public-1" });
    expect(connected.newTransactions).toBe(2);
    sqlite.prepare("DELETE FROM bank_transactions WHERE source_id = 'plaid-tx-t2'").run();
    sqlite
      .prepare("UPDATE bank_connections SET raw_json = json_remove(raw_json, '$.plaidCursor')")
      .run();
    const synced = await syncBankConnection(db, "plaid-acc1");
    expect(synced).toMatchObject({ newTransactions: 0, newTransactionsAllAccounts: 1 });
  });
});
