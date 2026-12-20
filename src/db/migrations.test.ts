import Database from "better-sqlite3";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  latestSchemaVersion,
  migrateDatabase,
  MIGRATIONS,
  renameCategorizerId,
} from "./migrations";
import * as schema from "./schema";

let sqlite: Database.Database | undefined;

afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

function tableColumns(db: Database.Database): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    out[name] = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>)
      .map((c) => c.name)
      .sort();
  }
  return out;
}

describe("migrateDatabase", () => {
  it("lists migrations in ascending id order (merges of parallel branches must keep it)", () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("creates an empty schema that matches the Drizzle schema exactly", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);

    const actual = tableColumns(sqlite);
    const expected: Record<string, string[]> = {};
    for (const value of Object.values(schema)) {
      if (value instanceof SQLiteTable) {
        const config = getTableConfig(value);
        expected[config.name] = config.columns.map((c) => c.name).sort();
      }
    }
    expect(actual).toEqual(expected);
  });

  it("clears dpop_bound_access_tokens on OAuth clients registered before #511 (migration 47)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      INSERT INTO oauth_client (id, client_id, redirect_uris, dpop_bound_access_tokens, metadata)
        VALUES ('c1', 'client-1', '[]', 1, '{"dpop_bound_access_tokens":true,"note":"kept"}'),
               ('c2', 'client-2', '[]', 0, NULL);
      DELETE FROM schema_migrations WHERE id = 47;
    `);
    expect(migrateDatabase(sqlite)).toEqual(["47_clear_oauth_client_dpop_flags"]);
    const rows = sqlite
      .prepare("SELECT client_id, dpop_bound_access_tokens AS flag, metadata FROM oauth_client")
      .all();
    expect(rows).toEqual([
      { client_id: "client-1", flag: 0, metadata: '{"note":"kept"}' },
      { client_id: "client-2", flag: 0, metadata: null },
    ]);
  });

  it("seeds no data on a fresh install", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    for (const table of Object.keys(tableColumns(sqlite))) {
      if (table === "schema_migrations") continue;
      const { n } = sqlite.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number };
      expect({ table, n }).toEqual({ table, n: 0 });
    }
  });

  it("is idempotent and records the schema version", () => {
    sqlite = new Database(":memory:");
    // Ids may skip numbers (branches reserve them): count the migrations, not the highest id.
    expect(migrateDatabase(sqlite).length).toBe(MIGRATIONS.length);
    expect(migrateDatabase(sqlite)).toEqual([]);
    const { v } = sqlite.prepare("SELECT max(id) AS v FROM schema_migrations").get() as {
      v: number;
    };
    expect(v).toBe(latestSchemaVersion());
  });

  it("upgrades a database created by the old hand-written schema", () => {
    sqlite = new Database(":memory:");
    // An old install: a table missing newer columns and holding bank secrets in raw_json.
    sqlite.exec(`
      CREATE TABLE businesses (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE, name TEXT, raw_json TEXT NOT NULL);
      CREATE TABLE bank_connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE, institution_name TEXT,
        account_name TEXT, account_mask TEXT, account_type TEXT, currency_code TEXT, balance TEXT,
        status TEXT, last_synced_at TEXT, raw_json TEXT NOT NULL
      );
      INSERT INTO businesses (source_id, name, raw_json) VALUES ('b1', 'Acme Inc.', '{}');
      INSERT INTO bank_connections (source_id, raw_json)
        VALUES ('plaid-1', '{"provider":"plaid","accessToken":"tok","secret":"s","clientId":"c","account_name":"Checking"}');
    `);
    migrateDatabase(sqlite);

    const columns = tableColumns(sqlite).businesses;
    expect(columns).toContain("date_format");
    expect(columns).toContain("updated_at");
    expect(sqlite.prepare("SELECT name FROM businesses").get()).toEqual({ name: "Acme Inc." });

    const raw = JSON.parse(
      (sqlite.prepare("SELECT raw_json FROM bank_connections").get() as { raw_json: string })
        .raw_json,
    );
    expect(raw).toEqual({ provider: "plaid", account_name: "Checking" });
    const cred = sqlite
      .prepare("SELECT provider, payload FROM bank_connection_credentials")
      .get() as {
      provider: string;
      payload: string;
    };
    expect(cred.provider).toBe("plaid");
    expect(JSON.parse(cred.payload)).toEqual({ accessToken: "tok" });
  });
  it("adds missing columns before creating indexes on them", () => {
    sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE business_resources (
        id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint_id TEXT NOT NULL, source_id TEXT NOT NULL, raw_json TEXT NOT NULL
      );
    `);
    migrateDatabase(sqlite);
    const indexes = sqlite.prepare("PRAGMA index_list(business_resources)").all() as Array<{
      name: string;
    }>;
    expect(indexes.map((i) => i.name)).toContain("business_resources_project_idx");
  });

  it("finds child rows by parent id without scanning the whole table", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    const lookups = [
      "DELETE FROM invoice_lines WHERE invoice_source_id = ?",
      "DELETE FROM invoice_payment_options WHERE invoice_source_id = ?",
      "DELETE FROM estimate_lines WHERE estimate_source_id = ?",
      "DELETE FROM expense_taxes WHERE expense_source_id = ? AND slot = ?",
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
      "SELECT * FROM file_links WHERE entity_type = ? AND entity_source_id = ?",
      "DELETE FROM project_services WHERE project_source_id = ?",
      "DELETE FROM service_rates WHERE service_source_id = ?",
      "DELETE FROM credit_note_lines WHERE credit_note_source_id = ?",
      "DELETE FROM report_rows WHERE report_run_source_id = ?",
      // Migration 43: lookups that read whole tables in large books.
      "SELECT * FROM invoices WHERE client_source_id = ?",
      "SELECT * FROM payments WHERE invoice_source_id = ?",
      "SELECT * FROM payments WHERE client_source_id = ?",
      "SELECT * FROM estimates WHERE client_source_id = ?",
      "SELECT * FROM estimates WHERE estimate_number = ?",
      "SELECT * FROM invoices WHERE invoice_number = ?",
      "SELECT * FROM expenses WHERE client_source_id = ?",
      "SELECT * FROM expenses WHERE project_source_id = ?",
      "SELECT * FROM expenses WHERE invoice_source_id = ?",
      "SELECT * FROM expenses WHERE transaction_source_id = ?",
      "SELECT * FROM expense_attachments WHERE expense_source_id = ?",
      "SELECT * FROM time_entries WHERE project_source_id = ?",
      "SELECT * FROM time_entries WHERE client_source_id = ?",
      "SELECT * FROM time_entries WHERE invoice_source_id = ?",
      "SELECT * FROM bill_lines WHERE bill_source_id = ?",
      "SELECT * FROM bill_payments WHERE bill_source_id = ?",
      "SELECT * FROM bills WHERE vendor_source_id = ?",
      "SELECT * FROM credit_notes WHERE client_source_id = ?",
      "SELECT * FROM recurring_runs WHERE invoice_source_id = ?",
      "SELECT * FROM bank_transactions WHERE bank_connection_source_id = ?",
      "SELECT * FROM bank_transactions WHERE matched_expense_source_id = ?",
      "SELECT * FROM bank_transaction_match_records WHERE bank_transaction_source_id = ?",
      "SELECT * FROM bank_transaction_match_records WHERE match_type = ? AND match_source_id = ?",
      "SELECT * FROM sent_emails WHERE entity_type = ? AND entity_source_id = ?",
      "SELECT * FROM app_events WHERE received_at >= ?",
    ];
    for (const sql of lookups) {
      const params = (sql.match(/\?/g) ?? []).map(() => null);
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
        detail: string;
      }>;
      expect({ sql, plan: plan.map((p) => p.detail) }).toEqual({
        sql,
        plan: [expect.stringMatching(/^SEARCH .* USING INDEX/)],
      });
    }
  });

  it("renames the legacy expense categorizer app id in stored JSON", () => {
    expect(
      renameCategorizerId({
        settings: {
          apps: { connectedApps: ["author-expense-categorizer", "expense-categorizer", "stripe"] },
        },
        autoCategorizedBy: "author-expense-categorizer",
        note: "author-expense-categorizer ran",
      }),
    ).toEqual({
      settings: { apps: { connectedApps: ["expense-categorizer", "stripe"] } },
      autoCategorizedBy: "expense-categorizer",
      note: "author-expense-categorizer ran",
    });

    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    // An install from before migration 3.
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 3;
      INSERT INTO business_settings (raw_json) VALUES ('{"apps":{"connectedApps":["author-expense-categorizer","stripe"]}}');
      INSERT INTO expenses (source_id, raw_json) VALUES ('e1', '{"autoCategorizedBy":"author-expense-categorizer","amount":"1.00"}');
      INSERT INTO expenses (source_id, raw_json) VALUES ('e2', '{"amount":"2.00"}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["3_rename_expense_categorizer_app_id"]);
    const settings = sqlite.prepare("SELECT raw_json FROM business_settings").get() as {
      raw_json: string;
    };
    expect(JSON.parse(settings.raw_json)).toEqual({
      apps: { connectedApps: ["expense-categorizer", "stripe"] },
    });
    const rows = sqlite
      .prepare("SELECT source_id, raw_json FROM expenses ORDER BY source_id")
      .all() as Array<{ source_id: string; raw_json: string }>;
    expect(rows.map((r) => JSON.parse(r.raw_json))).toEqual([
      { autoCategorizedBy: "expense-categorizer", amount: "1.00" },
      { amount: "2.00" },
    ]);
  });
  it("scrubs passwords and secrets from stored activity events", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`DELETE FROM schema_migrations WHERE id = 4;`);
    const insert = sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, '2020-01-01T00:00:00Z')",
    );
    insert.run(
      "settings.profile.update",
      JSON.stringify({
        userSourceId: "u1",
        body: { firstName: "Jane", newPassword: "hunter2hunter2", currentPassword: "old-pass" },
      }),
    );
    insert.run(
      "settings.emails.update",
      JSON.stringify({
        body: { smtpHost: "smtp.example.com", smtpPass: "p", apiKey: "k", smtpPassSet: true },
      }),
    );
    insert.run("auth.login", JSON.stringify({ userSourceId: "u1" }));
    expect(migrateDatabase(sqlite)).toEqual(["4_scrub_secrets_from_app_events"]);
    const rows = sqlite.prepare("SELECT payload_json FROM app_events ORDER BY id").all() as Array<{
      payload_json: string;
    }>;
    expect(rows.map((r) => JSON.parse(r.payload_json))).toEqual([
      { userSourceId: "u1", body: { firstName: "Jane" } },
      { body: { smtpHost: "smtp.example.com", smtpPassSet: true } },
      { userSourceId: "u1" },
    ]);
  });
  it("copies members' current rates onto the projects they're on (migration 50)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 50;
      DROP TABLE project_member_rates;
      INSERT INTO users (source_id, raw_json) VALUES
        ('u1', '{"billableRate":90,"assignedProjectIds":["p-old"]}'),
        ('u2', '{"billableRate":0,"assignedProjectIds":["p1"]}'),
        ('u3', '{"billableRate":70,"assignedProjectIds":["p9"]}');
      INSERT INTO memberships (user_source_id, business_source_id, raw_json) VALUES
        ('u1', 'b1', '{"billableRate":120,"assignedProjectIds":["p1","p2"]}'),
        ('u2', 'b1', '{"billableRate":0,"assignedProjectIds":["p1"]}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["50_project_member_rates"]);
    expect(
      sqlite
        .prepare(
          "SELECT project_source_id, user_source_id, billable_rate, cost_rate FROM project_member_rates ORDER BY user_source_id, project_source_id",
        )
        .all(),
    ).toEqual([
      // The membership's rate and projects win over the user's, as in the team member record.
      { project_source_id: "p1", user_source_id: "u1", billable_rate: 120, cost_rate: null },
      { project_source_id: "p2", user_source_id: "u1", billable_rate: 120, cost_rate: null },
      // No membership: the user's own record.
      { project_source_id: "p9", user_source_id: "u3", billable_rate: 70, cost_rate: null },
    ]);
  });

  it("links recurring expenses back to the template that created them (migration 34)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 34;
      INSERT INTO recurring_expenses (source_id, frequency, vendor, currency_code, category_source_id, template_json, created_at, updated_at)
        VALUES ('rexp-1', 'm', 'Example Hosting', 'USD', 'c1', '{}', '2026-11-01', '2026-11-01');
      INSERT INTO recurring_expense_runs (profile_source_id, issue_date, expense_source_id, created_at)
        VALUES ('rexp-1', '2026-11-01', '60', '2026-11-01'), ('rexp-1', '2026-12-01', NULL, '2026-12-01');
      INSERT INTO expenses (source_id, vendor, currency_code, category_source_id, date, raw_json) VALUES
        ('60', 'Example Hosting', 'USD', 'c1', '2026-11-01', '{}'),
        ('61', 'Example Hosting', 'USD', 'c1', '2026-12-01', '{}'),
        ('62', 'Example Hosting', 'USD', 'c1', '2026-12-02', '{}'),
        ('63', 'Other Vendor', 'USD', 'c1', '2026-12-01', '{}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["34_backfill_recurring_expense_links"]);
    const linked = sqlite
      .prepare("SELECT source_id, profile_source_id FROM expenses ORDER BY source_id")
      .all();
    expect(linked).toEqual([
      { source_id: "60", profile_source_id: "rexp-1" },
      { source_id: "61", profile_source_id: "rexp-1" },
      { source_id: "62", profile_source_id: null },
      { source_id: "63", profile_source_id: null },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT expense_source_id FROM recurring_expense_runs WHERE issue_date = '2026-12-01'",
        )
        .get(),
    ).toEqual({ expense_source_id: "61" });
  });
  it("links a recategorised recurring expense by vendor, date and amount (migration 37)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 37;
      INSERT INTO recurring_expenses (source_id, frequency, vendor, currency_code, category_source_id, amount, template_json, created_at, updated_at)
        VALUES ('rexp-1', 'm', 'Example Hosting', 'USD', 'c10', '25.00', '{}', '2026-10-01', '2026-10-01'),
               ('rexp-2', 'm', 'Example Storage', 'USD', 'c10', '9.00', '{}', '2026-10-01', '2026-10-01');
      INSERT INTO recurring_expense_runs (profile_source_id, issue_date, expense_source_id, created_at)
        VALUES ('rexp-1', '2026-11-01', NULL, '2026-11-01'), ('rexp-1', '2026-12-01', NULL, '2026-12-01'),
               ('rexp-2', '2026-11-01', NULL, '2026-11-01');
      INSERT INTO expenses (source_id, vendor, currency_code, category_source_id, amount, date, visibility_state, raw_json) VALUES
        ('60', 'Example Hosting', 'USD', 'c14', '25.00', '2026-11-01', 0, '{}'),
        ('61', 'Example Hosting', 'USD', 'c14', '30.00', '2026-12-01', 0, '{}'),
        ('70', 'Example Storage', 'USD', 'c10', '9.00', '2026-11-01', 0, '{}'),
        ('71', 'Example Storage', 'USD', 'c11', '9.00', '2026-11-01', 0, '{}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["37_backfill_recategorised_recurring_expense_links"]);
    const linked = sqlite
      .prepare("SELECT source_id, profile_source_id FROM expenses ORDER BY source_id")
      .all();
    // 60: recategorised, same vendor, date and amount: linked. 61: another amount. 70 and 71: two
    // fit the same run, so neither is guessed.
    expect(linked).toEqual([
      { source_id: "60", profile_source_id: "rexp-1" },
      { source_id: "61", profile_source_id: null },
      { source_id: "70", profile_source_id: null },
      { source_id: "71", profile_source_id: null },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT expense_source_id FROM recurring_expense_runs WHERE profile_source_id = 'rexp-1' AND issue_date = '2026-11-01'",
        )
        .get(),
    ).toEqual({ expense_source_id: "60" });
  });
  it("takes other vendors' payments out of a bill's stored paid amount (migration 35)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 35;
      INSERT INTO bills (source_id, vendor_source_id, amount, paid_amount, outstanding_amount, currency_code, status, issue_date, raw_json) VALUES
        ('1', 'v1', '100.00', '30.00', '70.00', 'CAD', 'partial', '2026-11-20', '{"status":"partial"}'),
        ('2', 'v2', '100.00', '10.00', '90.00', 'CAD', 'partial', '2026-11-20', '{"status":"partial"}'),
        ('3', 'v1', '100.00', '50.00', '50.00', 'CAD', 'partial', '2026-11-20', '{"paid_elsewhere":"40.00"}');
      INSERT INTO bill_payments (source_id, bill_source_id, vendor_source_id, amount, currency_code, date, visibility_state, raw_json) VALUES
        ('1', '1', 'v1', '20.00', 'CAD', '2026-11-20', 0, '{}'),
        ('2', '1', 'v2', '10.00', 'CAD', '2026-11-20', 0, '{}'),
        ('3', '2', 'v2', '10.00', 'CAD', '2026-11-20', 0, '{}'),
        ('4', '3', 'v9', '10.00', 'CAD', '2026-11-20', 0, '{}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["35_bill_paid_without_other_vendor_payments"]);
    const rows = sqlite
      .prepare(
        "SELECT source_id, paid_amount, outstanding_amount, status FROM bills ORDER BY source_id",
      )
      .all();
    expect(rows).toEqual([
      { source_id: "1", paid_amount: "20.00", outstanding_amount: "80.00", status: "partial" },
      { source_id: "2", paid_amount: "10.00", outstanding_amount: "90.00", status: "partial" },
      { source_id: "3", paid_amount: "40.00", outstanding_amount: "60.00", status: "partial" },
    ]);
  });
  it("unlocks API payments with a gateway but no gateway charge (migration 42)", () => {
    sqlite = new Database(":memory:");
    migrateDatabase(sqlite);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE id = 42;
      INSERT INTO payments (source_id, gateway, note, from_credit, transaction_id, order_id, amount, raw_json) VALUES
        ('api-1', 'Stripe', 'Deposit', 0, NULL, NULL, '10.00', '{"gateway":"Stripe","note":"Deposit","recorded_at":"2026-01-01T00:00:00Z"}'),
        ('api-2', 'paypal', NULL, NULL, NULL, NULL, '20.00', '{"gateway":"paypal","note":""}'),
        ('stripe-1', 'Stripe', 'Paid online (Stripe pi_test1)', 0, NULL, NULL, '30.00', '{"gateway":"Stripe"}'),
        ('stripe-2', 'Stripe', 'Saved card charged automatically (Stripe pi_test2)', 0, NULL, NULL, '40.00', '{"gateway":"Stripe"}'),
        ('paypal-1', 'PayPal', 'Paid online (PayPal CAPTURE-1)', 0, NULL, NULL, '50.00', '{"gateway":"PayPal"}'),
        ('fb-1', 'stripe', NULL, 0, 'ch_test3', NULL, '60.00', '{"gateway":"stripe","transactionid":"ch_test3"}'),
        ('fb-2', 'stripe', NULL, 0, NULL, NULL, '70.00', '{"gateway":"stripe","orderid":5001}'),
        ('credit-1', 'Stripe', NULL, 1, NULL, NULL, '80.00', '{"gateway":"Stripe"}'),
        ('manual-1', NULL, 'Cheque', 0, NULL, NULL, '90.00', '{"note":"Cheque"}');
      INSERT INTO online_payment_orders (source_id, payment_source_id, gateway, charge_id, amount, raw_json) VALUES
        ('stripe-cs_test1', 'stripe-1', 'Stripe', 'pi_test1', '30.00', '{}'),
        ('paypal-CAPTURE-1', 'paypal-1', 'PayPal', 'CAPTURE-1', '50.00', '{}');
    `);
    expect(migrateDatabase(sqlite)).toEqual(["42_unlock_api_payments_without_gateway_charge"]);
    const rows = sqlite
      .prepare("SELECT source_id, gateway, note, raw_json FROM payments ORDER BY source_id")
      .all() as Array<{
      source_id: string;
      gateway: string | null;
      note: string | null;
      raw_json: string;
    }>;
    const by = Object.fromEntries(rows.map((r) => [r.source_id, r]));
    // Unlocked: manual payments now, the gateway text kept in the note.
    expect(by["api-1"].gateway).toBeNull();
    expect(by["api-1"].note).toBe(
      'Deposit\nRecorded with gateway "Stripe" through the API, with no online charge: now a manual payment.',
    );
    expect(JSON.parse(by["api-1"].raw_json)).toMatchObject({
      gateway: null,
      note: by["api-1"].note,
      api_gateway: "Stripe",
      recorded_at: "2026-01-01T00:00:00Z",
    });
    expect(by["api-2"].gateway).toBeNull();
    expect(by["api-2"].note).toBe(
      'Recorded with gateway "paypal" through the API, with no online charge: now a manual payment.',
    );
    // Real online payments stay locked, untouched (stripe-2 has no order row, but its note names
    // the charge).
    for (const id of ["stripe-1", "stripe-2", "paypal-1", "fb-1", "fb-2"]) {
      expect(by[id].gateway, id).not.toBeNull();
      expect(JSON.parse(by[id].raw_json).api_gateway, id).toBeUndefined();
    }
    expect(by["stripe-1"].note).toBe("Paid online (Stripe pi_test1)");
    // A credit applied and a manual payment don't change.
    expect(by["credit-1"].gateway).toBe("Stripe");
    expect(by["manual-1"]).toMatchObject({ gateway: null, note: "Cheque" });

    // Safe to re-run: nothing changes the second time.
    sqlite.exec("DELETE FROM schema_migrations WHERE id = 42;");
    migrateDatabase(sqlite);
    expect(
      sqlite
        .prepare("SELECT source_id, gateway, note, raw_json FROM payments ORDER BY source_id")
        .all(),
    ).toEqual(rows);
  });
});
