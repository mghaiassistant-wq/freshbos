import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DatabaseClient } from "../../db/client";
import { migrateDatabase } from "../../db/migrations";
import * as schema from "../../db/schema";
import {
  simplefinConnectionId,
  simplefinIdPart,
  simplefinTransactionId,
} from "../../shared/simplefin-ids";
import {
  configureBankingEnv,
  connectSimpleFin,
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
  configureBankingEnv({ SETTINGS_ENCRYPTION_KEY: "test-key" });
});

afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
  configureBankingEnv({});
});

const all = (q: string) => sqlite.prepare(q).all() as Array<Record<string, unknown>>;

function bridge(accounts: Array<{ id: string; txs: Array<{ id: string; amount: string }> }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        accounts: accounts.map((a) => ({
          id: a.id,
          name: a.id,
          currency: "USD",
          balance: "100",
          transactions: a.txs.map((t) => ({
            id: t.id,
            posted: 1764590400,
            amount: t.amount,
            payee: "Corner Cafe",
            description: "Corner Cafe",
          })),
        })),
      }),
    ),
  );
}

describe("SimpleFIN ids (#309)", () => {
  it("keeps URL-safe ids and encodes the rest one-to-one", () => {
    expect(simplefinIdPart("ACT-12ab_x.9")).toBe("ACT-12ab_x.9");
    expect(simplefinIdPart("Demo Checking")).toMatch(/^b64\.[A-Za-z0-9_-]+$/);
    expect(simplefinIdPart("Demo Checking")).not.toBe(simplefinIdPart("Demo Savings"));
    // A safe id that looks like an encoded one is encoded too, so two ids never share a form.
    const encoded = simplefinIdPart("Demo Checking");
    expect(simplefinIdPart(encoded)).not.toBe(encoded);
    expect(simplefinIdPart("")).toBe("b64.");
    expect(simplefinConnectionId("Demo Checking")).toBe(`simplefin-${encoded}`);
    expect(simplefinTransactionId("Demo Checking", "t 1")).toBe(
      `sfin-${encoded}-${simplefinIdPart("t 1")}`,
    );
  });

  it("stores URL-safe ids for a bridge whose ids have spaces", async () => {
    bridge([{ id: "Demo Checking", txs: [{ id: "t 1", amount: "-5.00" }] }]);
    await connectSimpleFin(db, { accessUrl: "https://user:pass@bridge.simplefin.org/simplefin" });
    const conn = simplefinConnectionId("Demo Checking");
    expect(all("SELECT source_id FROM bank_connections")).toEqual([{ source_id: conn }]);
    expect(all("SELECT source_id, bank_connection_source_id AS c FROM bank_transactions")).toEqual([
      { source_id: simplefinTransactionId("Demo Checking", "t 1"), c: conn },
    ]);
    for (const row of all(
      "SELECT source_id FROM bank_connections UNION SELECT source_id FROM bank_transactions",
    ))
      expect(String(row.source_id)).toMatch(/^[A-Za-z0-9._-]+$/);
    // A second sync finds the same account and imports nothing twice.
    await syncBankConnection(db, conn);
    expect(all("SELECT COUNT(*) AS n FROM bank_transactions")).toEqual([{ n: 1 }]);
    expect(all("SELECT COUNT(*) AS n FROM bank_connections")).toEqual([{ n: 1 }]);
  });

  it("migration 38 renames old ids everywhere they are used, and sync carries on", async () => {
    // Ids as an older version stored them.
    bridge([
      {
        id: "Demo Checking",
        txs: [
          { id: "t1", amount: "-5.00" },
          { id: "t2", amount: "-6.00" },
          { id: "t3", amount: "12.00" },
        ],
      },
    ]);
    await connectSimpleFin(db, { accessUrl: "https://user:pass@bridge.simplefin.org/simplefin" });
    const newConn = simplefinConnectionId("Demo Checking");
    const oldConn = "simplefin-Demo Checking";
    const newTx = (id: string) => simplefinTransactionId("Demo Checking", id);
    const oldTx = (id: string) => `sfin-Demo Checking-${id}`;
    sqlite.exec(`
      UPDATE bank_connections SET source_id = '${oldConn}', raw_json = json_set(raw_json, '$.source_id', '${oldConn}');
      UPDATE bank_connection_credentials SET connection_source_id = '${oldConn}';
      UPDATE bank_transactions SET bank_connection_source_id = '${oldConn}';
      UPDATE bank_transactions SET source_id = 'sfin-Demo Checking-' || json_extract(raw_json, '$.raw.id'),
        raw_json = json_set(raw_json, '$.id', 'sfin-Demo Checking-' || json_extract(raw_json, '$.raw.id'));
      UPDATE expenses SET transaction_source_id = 'sfin-Demo Checking-t1',
        raw_json = json_set(raw_json, '$.transactionid', 'sfin-Demo Checking-t1') WHERE transaction_source_id = '${newTx("t1")}';
      UPDATE expenses SET transaction_source_id = 'sfin-Demo Checking-t2',
        raw_json = json_set(raw_json, '$.transactionid', 'sfin-Demo Checking-t2') WHERE transaction_source_id = '${newTx("t2")}';
      INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, match_source_id, created_at)
        VALUES ('${oldTx("t3")}', 'other_income', 'inc-1', '2026-12-01');
      INSERT INTO bank_reconciliations (source_id, bank_connection_source_id, statement_end_date, opening_balance_minor,
        ending_balance_minor, currency_code, status, created_at, updated_at)
        VALUES ('rec-1', '${oldConn}', '2026-12-31', 0, 0, 'USD', 'in_progress', '2026-12-01', '2026-12-01');
      INSERT INTO bank_reconciliation_items (reconciliation_source_id, bank_transaction_source_id, amount_minor)
        VALUES ('rec-1', '${oldTx("t1")}', 500);
      DELETE FROM schema_migrations WHERE id = 38;
    `);
    expect(
      all("SELECT COUNT(*) AS n FROM expenses WHERE transaction_source_id LIKE '% %'"),
    ).toEqual([{ n: 2 }]);

    expect(migrateDatabase(sqlite)).toEqual(["38_url_safe_simplefin_ids"]);

    const refs = [
      "SELECT source_id AS id FROM bank_connections",
      "SELECT json_extract(raw_json, '$.source_id') AS id FROM bank_connections",
      "SELECT connection_source_id AS id FROM bank_connection_credentials",
      "SELECT source_id AS id FROM bank_transactions",
      "SELECT json_extract(raw_json, '$.id') AS id FROM bank_transactions",
      "SELECT bank_connection_source_id AS id FROM bank_transactions",
      "SELECT bank_transaction_source_id AS id FROM bank_transaction_matches",
      "SELECT bank_connection_source_id AS id FROM bank_reconciliations",
      "SELECT bank_transaction_source_id AS id FROM bank_reconciliation_items",
      "SELECT transaction_source_id AS id FROM expenses",
      "SELECT json_extract(raw_json, '$.transactionid') AS id FROM expenses",
    ];
    // Nothing points at an old id any more.
    for (const q of refs) for (const row of all(q)) expect(String(row.id), q).not.toContain(" ");
    expect(all("SELECT source_id FROM bank_connections")).toEqual([{ source_id: newConn }]);
    expect(all("SELECT bank_connection_source_id AS c FROM bank_reconciliations")).toEqual([
      { c: newConn },
    ]);
    expect(all("SELECT bank_transaction_source_id AS t FROM bank_reconciliation_items")).toEqual([
      { t: newTx("t1") },
    ]);
    expect(all("SELECT bank_transaction_source_id AS t FROM bank_transaction_matches")).toEqual([
      { t: newTx("t3") },
    ]);
    expect(
      all(
        "SELECT b.source_id AS tx, e.transaction_source_id AS e FROM bank_transactions b JOIN expenses e ON e.source_id = b.matched_expense_source_id ORDER BY tx",
      ).every((r) => r.tx === r.e),
    ).toBe(true);
    expect(
      all("SELECT COUNT(*) AS n FROM expenses WHERE transaction_source_id IS NOT NULL"),
    ).toEqual([{ n: 2 }]);

    // The renamed connection still syncs with its credentials, and nothing comes in twice.
    await syncBankConnection(db, newConn);
    expect(all("SELECT COUNT(*) AS n FROM bank_transactions")).toEqual([{ n: 3 }]);
    expect(all("SELECT COUNT(*) AS n FROM bank_connections")).toEqual([{ n: 1 }]);
    expect(all("SELECT COUNT(*) AS n FROM expenses")).toEqual([{ n: 2 }]);

    // Running it again changes nothing.
    sqlite.exec("DELETE FROM schema_migrations WHERE id = 38");
    const before = refs.map((q) => all(q));
    migrateDatabase(sqlite);
    expect(refs.map((q) => all(q))).toEqual(before);
  });

  it("migration 38 leaves URL-safe ids alone", () => {
    sqlite.exec(`
      INSERT INTO bank_connections (source_id, status, raw_json)
        VALUES ('simplefin-ACT-1', 'connected', '{"provider":"simplefin","simplefinAccountId":"ACT-1","source_id":"simplefin-ACT-1"}');
      INSERT INTO bank_transactions (source_id, bank_connection_source_id, raw_json)
        VALUES ('sfin-ACT-1-TRN-1', 'simplefin-ACT-1', '{"id":"sfin-ACT-1-TRN-1","provider":"simplefin","raw":{"id":"TRN-1"}}');
      DELETE FROM schema_migrations WHERE id = 38;
    `);
    expect(migrateDatabase(sqlite)).toEqual(["38_url_safe_simplefin_ids"]);
    expect(all("SELECT source_id FROM bank_connections")).toEqual([
      { source_id: "simplefin-ACT-1" },
    ]);
    expect(all("SELECT source_id FROM bank_transactions")).toEqual([
      { source_id: "sfin-ACT-1-TRN-1" },
    ]);
  });
});
