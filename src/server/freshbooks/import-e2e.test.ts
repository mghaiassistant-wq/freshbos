/**
 * The FreshBooks import end to end against a rich fake of the real API (fake-freshbooks.ts): every
 * entity the importer handles, paged lists, 429s, a 5xx streak that fails the job, an access token
 * that expires mid-import, a record that can't be saved, then a resume and re-runs. Afterwards the
 * books must reconcile: the trial balance balances, receivables and payables agree with their aging
 * reports, profit equals retained earnings, and the sales tax summary adds up. All data is fictional.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { runReport } from "../repositories/reports";
import type { Report } from "../repositories/reports";
import { createFakeFreshBooks } from "./fake-freshbooks";
import type { FakeFreshBooksOptions } from "./fake-freshbooks";
import { refreshAfterFreshBooksDeletions } from "./deleted-records";
import { MAX_ATTEMPTS, runImportStep } from "./import-job";
import { runProfile } from "../recurring/recurring";
import { runRecurringExpense } from "../recurring/recurring-expenses";
import * as schema from "../../db/schema";
import { eq } from "drizzle-orm";
import type { ImportJobView } from "./import-job";

const CLIENT_ID = "fb-client-id-e2e";
const CLIENT_SECRET = "fb-client-secret-e2e";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup(options: FakeFreshBooksOptions = {}) {
  const fb = createFakeFreshBooks({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...options });
  t = createTestApp(
    { production: true, vars: { SETTINGS_ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef" } },
    { fetch: fb.fetch, scheduleAlarm: () => {} },
  );
  const app = t;
  expect(
    (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const connect = await app.request("POST", "/api/import/freshbooks/connect", {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  const state = new URL(connect.json.authorizeUrl).searchParams.get("state")!;
  fb.state.codes.add("good-code");
  const cb = await app.request(
    "GET",
    `/api/import/freshbooks/callback?code=good-code&state=${encodeURIComponent(state)}`,
  );
  expect(cb.headers.get("location")).toBe("/settings/import?connected=1");

  const clock = { now: Date.now() };
  const drive = async () => {
    for (let i = 0; i < 2000; i += 1) {
      const { nextRunAt } = await runImportStep({
        sqlite: app.sqlite,
        storage: app.storage,
        fetch: fb.fetch,
        now: () => clock.now,
        // What the Durable Object runs (database-do.ts).
        onRecordsDeleted: (endpointId, records) =>
          refreshAfterFreshBooksDeletions(app.db, endpointId, records),
        db: app.db,
      });
      if (nextRunAt === null) return;
      clock.now = Math.max(clock.now, nextRunAt);
    }
    throw new Error("the import did not stop");
  };
  const job = async () =>
    (await app.request("GET", "/api/import/freshbooks")).json.job as ImportJobView;
  const run = async (mode: "merge" | "refresh" = "merge") => {
    const res = await app.request("POST", "/api/import/freshbooks/start", { mode });
    expect(res.status, JSON.stringify(res.json)).toBe(202);
    await drive();
    return job();
  };
  const count = (table: string, where = "1 = 1") =>
    (app.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number })
      .n;
  return { app, fb, drive, job, run, count, clock };
}

type App = ReturnType<typeof createTestApp>;
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const card = (r: Report, label: string) =>
  cents(r.summaryCards?.find((c) => c.label.startsWith(label))?.value);
const row = (r: Report, prefix: string, cell = 0) =>
  r.rows.filter((x) => x.label.startsWith(prefix)).reduce((n, x) => n + cents(x.cells[cell]), 0);

/** Every figure the reconciliation compares, per currency (cents). */
function books(app: App, currency: string, asOf = "2026-12-31") {
  const tb = runReport(app.db, "trial-balance", { asOf, currency });
  const bs = runReport(app.db, "balance-sheet", { asOf, currency });
  const aging = runReport(app.db, "accounts-aging", { asOf, currency });
  const apAging = runReport(app.db, "accounts-payable-aging", { asOf, currency });
  const pl = runReport(app.db, "profit-loss", { start: "2025-01-01", end: "2025-12-31", currency });
  const tax = runReport(app.db, "tax-summary", {
    start: "2025-01-01",
    end: "2025-12-31",
    currency,
  });
  const taxColumn = (cell: number) =>
    Object.fromEntries(
      tax.rows
        .filter((r) => /^(GST|PST|QST)/.test(r.label))
        .map((r) => [r.label.split(/[ :]/)[0]!, cents(r.cells[cell])]),
    );
  return {
    debits: card(tb, "Total Debits"),
    credits: card(tb, "Total Credits"),
    assets: row(bs, "Total Assets"),
    liabilitiesAndEquity: row(bs, "Total Liabilities & Equity"),
    ar: row(bs, "Accounts Receivable"),
    arAging: card(aging, "Total Outstanding"),
    ap: row(bs, "Accounts Payable"),
    apAging: row(apAging, "Total Accounts Payable", 5),
    cash: row(bs, "Cash"),
    clientCredits: row(bs, "Client Credits"),
    retained: row(bs, "Retained Earnings"),
    profit2025: card(pl, "Net Profit"),
    taxCollected: taxColumn(2),
    taxPaid: taxColumn(3),
  };
}

/** The checks every imported business must pass, whatever its data. */
function expectReconciled(app: App, currency: string) {
  const b = books(app, currency);
  expect(b.debits, `${currency} trial balance`).toBe(b.credits);
  expect(b.assets, `${currency} balance sheet`).toBe(b.liabilitiesAndEquity);
  expect(b.ar, `${currency} AR = aging`).toBe(b.arAging);
  expect(b.ap, `${currency} AP = AP aging`).toBe(b.apAging);
  // All activity is in 2025, so 2025's profit is what the balance sheet carries as retained.
  expect(b.profit2025, `${currency} profit = retained earnings`).toBe(b.retained);
  // Receivables also equal the open invoices the import brought in.
  const open = app.sqlite
    .prepare(
      `SELECT COALESCE(SUM(CAST(outstanding AS REAL)), 0) AS n FROM invoices
       WHERE currency_code = ? AND status != 'draft' AND COALESCE(visibility_state, 0) != 1`,
    )
    .get(currency) as { n: number };
  expect(cents(open.n), `${currency} AR = open invoices`).toBe(b.ar);
  return b;
}

describe("FreshBooks import end to end", () => {
  it("imports every entity through pages, rate limits, a token expiry, a failed run and a bad record; the books reconcile", async () => {
    const { app, fb, drive, job, run, count, clock } = await setup({
      perPage: 3,
      rateLimitOnce: ["invoices:2", "time_entries:1", "bill_payments:1"],
      // Payments page 2 is down long enough to fail the job; Retry resumes there.
      failTimes: { "payments:2": MAX_ATTEMPTS },
      expireTokenOn: "expenses",
      includeDeleted: true,
    });
    // A record that can't be saved: the rest of its page still imports, and it is reported.
    app.sqlite
      .prepare(
        `CREATE TRIGGER fail_one BEFORE INSERT ON invoices WHEN NEW.source_id = '73011'
         BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`,
      )
      .run();

    const failed = await run();
    expect(failed.status).toBe("failed");
    expect(failed.step.id).toBe("payments");
    expect(failed.step.page).toBe(2);
    expect(failed.lastError).toMatch(/503/);
    const paymentsBefore = count("payments");

    // Retry resumes from payments page 2: page 1 isn't fetched again.
    const pageOneCalls = () =>
      fb.calls.filter(
        (c) =>
          c.url.pathname.endsWith("/payments/payments") && c.url.searchParams.get("page") === "1",
      ).length;
    const page1 = pageOneCalls();
    expect((await app.request("POST", "/api/import/freshbooks/retry")).status).toBe(202);
    await drive();
    const done = await job();
    expect(done.status, JSON.stringify(done.errors)).toBe("completed");
    expect(pageOneCalls()).toBe(page1);
    expect(count("payments")).toBeGreaterThan(paymentsBefore);

    // 429s were waited out, the expired token refreshed once and the new one used.
    expect(done.errors.filter((e) => e.message.includes("429")).length).toBe(3);
    expect(fb.state.refreshed).toBe(1);

    // Every list paged through to its end.
    const resource = (id: string) => done.progress.resources.find((r) => r.id === id)!;
    const expected: Record<string, number> = {
      clients: 12,
      invoices: 17,
      estimates: 7,
      payments: 11,
      expenses: 9,
      expenseCategories: 6,
      items: 3,
      taxes: 3,
      projects: 3,
      services: 3,
      serviceRates: 2,
      tasks: 2,
      timeEntries: 5,
      bills: 4,
      billPayments: 3,
      billVendors: 3,
      creditNotes: 4,
      otherIncomes: 3,
      invoiceProfiles: 3,
      expenseProfiles: 1,
    };
    for (const [id, fetched] of Object.entries(expected)) {
      expect(resource(id).fetched, id).toBe(fetched);
      expect(resource(id).status, id).toBe("done");
    }
    expect(resource("invoices")).toMatchObject({ pages: 6, totalPages: 6, failed: 1 });
    expect(resource("invoices").notImported).toEqual([
      {
        reason: "failed",
        message: "Could not be saved: simulated storage failure",
        count: 1,
        ids: ["73011"],
      },
    ]);
    // The chart of accounts, manual journal entries (with x-api-version, paged by page_number) and
    // team members (no page count) come from the current API.
    expect(resource("ledgerAccounts")).toMatchObject({ status: "done", fetched: 4 });
    expect(resource("manualJournalEntries")).toMatchObject({
      status: "done",
      fetched: 2,
      imported: 2,
    });
    expect(resource("teamMembers")).toMatchObject({ status: "done", fetched: 3, pages: 1 });
    // The legacy journal entry paths are no longer called.
    expect(resource("journalEntryAccounts")).toBeUndefined();

    // The bad record imports once it can be saved: a re-run adds only what is missing.
    app.sqlite.prepare("DROP TRIGGER fail_one").run();
    const resumed = await run();
    expect(resumed.status).toBe("completed");
    expect(resumed.progress.resources.find((r) => r.id === "invoices")).toMatchObject({
      fetched: 17,
      imported: 1,
      skipped: 16,
    });

    // Rows, with nothing doubled.
    expect(count("clients")).toBe(12);
    expect(count("invoices")).toBe(17);
    expect(count("payments")).toBe(11);
    expect(count("bills")).toBe(4);
    expect(count("bill_payments")).toBe(3);
    expect(count("bill_vendors")).toBe(3);
    expect(count("other_incomes")).toBe(3);
    expect(count("credit_notes")).toBe(4);
    expect(count("time_entries")).toBe(5);
    expect(count("recurring_profiles")).toBe(3);

    // Statuses as FreshBooks shows them, in Freshbos' words.
    const statuses = Object.fromEntries(
      (
        app.sqlite.prepare("SELECT source_id AS id, status FROM invoices").all() as Array<{
          id: string;
          status: string;
        }>
      ).map((r) => [r.id, r.status]),
    );
    expect(statuses).toMatchObject({
      "73001": "paid",
      "73002": "sent",
      "73003": "draft",
      "73004": "partial",
      "73005": "paid", // autopaid
      "73006": "overdue",
      "73007": "partial", // deposit-paid
      "73012": "viewed",
      "73016": "partial", // deposit-partial
    });
    expect(
      app.sqlite
        .prepare("SELECT source_id AS id, status FROM estimates ORDER BY source_id")
        .all()
        .map((r) => (r as { status: string }).status),
    ).toEqual(["draft", "sent", "accepted", "invoiced", "viewed", "accepted", "sent"]);
    // Recurring templates import paused (or disabled), archived ones too; FreshBooks' count kept.
    expect(
      app.sqlite
        .prepare(
          "SELECT source_id, status, total_occurrences, visibility_state FROM recurring_profiles ORDER BY source_id",
        )
        .all(),
    ).toEqual([
      { source_id: "41001", status: "paused", total_occurrences: 0, visibility_state: 0 },
      { source_id: "41002", status: "disabled", total_occurrences: 12, visibility_state: 0 },
      { source_id: "41003", status: "paused", total_occurrences: 0, visibility_state: 2 },
    ]);
    // Their history (MRR by month, #635): each billed in FreshBooks from its create date, and
    // stopped counting when it imported paused (or when it was disabled in FreshBooks).
    expect(
      app.sqlite
        .prepare(
          "SELECT profile_source_id AS id, kind, active FROM recurring_profile_events ORDER BY profile_source_id, id",
        )
        .all(),
    ).toEqual([
      { id: "41001", kind: "started", active: 1 },
      { id: "41001", kind: "paused", active: 0 },
      { id: "41002", kind: "started", active: 1 },
      { id: "41002", kind: "stopped", active: 0 },
      { id: "41003", kind: "started", active: 1 },
      { id: "41003", kind: "paused", active: 0 },
    ]);
    // Other income keeps its own ids (its userid is the person who entered it).
    expect(
      app.sqlite.prepare("SELECT source_id FROM other_incomes ORDER BY source_id").all(),
    ).toEqual([{ source_id: "1501" }, { source_id: "1502" }, { source_id: "1503" }]);
    // FreshBooks' 0 means "no client": not a link to client "0".
    expect(count("expenses", "client_source_id = '0' OR project_source_id = '0'")).toBe(0);
    // Only the entry with a running timer is one.
    expect(
      app.sqlite.prepare("SELECT source_id FROM time_entries WHERE active_timer = 1").all(),
    ).toEqual([{ source_id: "7005" }]);
    expect(
      app.sqlite
        .prepare("SELECT invoice_source_id FROM time_entries WHERE source_id IN ('7001', '7002')")
        .all(),
    ).toEqual([{ invoice_source_id: "73012" }, { invoice_source_id: "73012" }]);
    // The starter categories a fresh install seeds are folded into FreshBooks' own: no doubles.
    const names = (
      app.sqlite.prepare("SELECT category FROM expense_categories").all() as Array<{
        category: string;
      }>
    ).map((r) => r.category.toLowerCase().replace("&", "and"));
    expect(names.length).toBe(new Set(names).size);
    expect(
      app.sqlite
        .prepare(
          "SELECT category_source_id AS c FROM expenses WHERE source_id IN ('91001', '91007') ORDER BY source_id",
        )
        .all(),
    ).toEqual([{ c: "5001" }, { c: "5006" }]);
    // Receipts and the logo were downloaded.
    expect(count("files", "storage_status = 'downloaded'")).toBe(3);

    // The books.
    const usd = expectReconciled(app, "USD");
    const eur = expectReconciled(app, "EUR");
    // Open invoices: 472.50 + 620 + 472.50 + 200 + 250 (archived) + 149.99 + 450 + 105 + 950.
    expect(usd.ar).toBe(366999);
    expect(usd.ap).toBe(20000); // 2102's 300 less 100 paid; 2101 paid in full
    expect(eur.ar).toBe(60000);
    expect(eur.ap).toBe(40000);
    // Overpayment 50 + prepayment 75 still unused.
    expect(usd.clientCredits).toBe(12500);
    // Tax on the discounted lines, compound QST on GST, and the other income's GST.
    expect(usd.taxCollected).toEqual({ GST: 18600, PST: 7840, QST: 2095 });
    expect(usd.taxPaid).toEqual({ GST: 4028, PST: 0, QST: 5638 });

    // A merge re-run changes nothing, and neither does a refresh.
    const tables = [
      "clients",
      "client_contacts",
      "invoices",
      "invoice_lines",
      "estimates",
      "payments",
      "online_payment_orders",
      "expenses",
      "expense_categories",
      "credit_notes",
      "bills",
      "bill_payments",
      "bill_vendors",
      "other_incomes",
      "projects",
      "time_entries",
      "recurring_profiles",
      "files",
      "source_records",
    ];
    const snapshot = () => tables.map((table) => `${table}:${count(table)}`);
    const before = { rows: snapshot(), usd: books(app, "USD"), eur: books(app, "EUR") };
    clock.now += 60_000;
    expect((await run("merge")).status).toBe("completed");
    expect({ rows: snapshot(), usd: books(app, "USD"), eur: books(app, "EUR") }).toEqual(before);
    clock.now += 60_000;
    const refreshed = await run("refresh");
    expect(refreshed.status).toBe("completed");
    expect(refreshed.progress.resources.find((r) => r.id === "invoices")?.imported).toBe(17);
    expect({ rows: snapshot(), usd: books(app, "USD"), eur: books(app, "EUR") }).toEqual(before);
  });

  it("imports amounts and rates with more decimals than a typed one may have, as stored, and runs their templates (#717)", async () => {
    const { app, fb, run } = await setup({ perPage: 50 });
    const data = fb.state.data;
    // FreshBooks keeps more precision than Freshbos lets anyone type: these must import as they are.
    data.items[0]!.unit_cost = { ...data.items[0]!.unit_cost, amount: "12.34567" };
    data.expenses[0]!.amount = { ...data.expenses[0]!.amount, amount: "77.777" };
    const profileLine = data.invoiceProfiles[0]!.lines[0]!;
    profileLine.unit_cost = { ...(profileLine.unit_cost as object), amount: "10.12345" };
    data.expenseProfiles[0]!.amount = { ...data.expenseProfiles[0]!.amount, amount: "25.005" };

    const done = await run();
    expect(done.status, JSON.stringify(done.errors)).toBe("completed");
    // Only the fake's missing journal entry report is skipped; no record is refused.
    expect(done.errors.filter((e) => !/manual_journal_entry_report/.test(e.message))).toEqual([]);
    const get = (sql: string) => app.sqlite.prepare(sql).get() as Record<string, unknown>;
    expect(
      get(`SELECT unit_cost_amount AS v FROM items WHERE source_id = '${data.items[0]!.id}'`).v,
    ).toBe("12.34567");
    expect(
      get(`SELECT amount AS v FROM expenses WHERE source_id = '${data.expenses[0]!.id}'`).v,
    ).toBe("77.777");
    expect(
      String(get(`SELECT lines_json AS v FROM recurring_profiles WHERE source_id = '41001'`).v),
    ).toContain("10.12345");
    expect(
      String(get(`SELECT template_json AS v FROM recurring_expenses WHERE source_id = '92001'`).v),
    ).toContain("25.005");
    const q = (sql: string) => app.sqlite.prepare(sql).get() as Record<string, unknown> | undefined;
    expect(
      q(`SELECT unit_cost_amount AS v FROM items WHERE source_id = '${data.items[0]!.id}'`),
    ).toBeTruthy();
    expect(
      q(`SELECT amount AS v FROM expenses WHERE source_id = '${data.expenses[0]!.id}'`),
    ).toBeTruthy();

    // The imported templates still issue: what they copy is stored, not typed.
    const deps = { db: app.db, sqlite: app.sqlite };
    const profile = app.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, "41001"))
      .get()!;
    const issued = await runProfile(deps, profile, { today: "2027-01-01" });
    expect(issued.length).toBeGreaterThan(0);
    expect(
      issued.every((r) => !("error" in r) || !r.error),
      JSON.stringify(issued),
    ).toBe(true);
    const expenseTemplate = app.db
      .select()
      .from(schema.recurringExpenses)
      .where(eq(schema.recurringExpenses.sourceId, "92001"))
      .get()!;
    const runs = runRecurringExpense(deps, expenseTemplate, { today: "2027-01-01" });
    expect(runs.length).toBeGreaterThan(0);
    expect(
      runs.every((r) => r.expenseSourceId),
      JSON.stringify(runs),
    ).toBe(true);
  });

  it("never changes the books on or before the lock date, and says what it left out", async () => {
    const { app, fb, run } = await setup({ perPage: 50 });
    expect((await run()).status).toBe("completed");

    const lock = "2025-03-31";
    const locked = await app.request("PUT", "/api/settings/accounting", {
      financialLockDate: lock,
    });
    expect(locked.status, JSON.stringify(locked.json)).toBe(200);
    const closed = books(app, "USD", lock);

    // In FreshBooks: a locked invoice is changed, a payment is back-dated into the locked
    // period, a locked expense only changes its notes, and an open-period invoice changes.
    const data = fb.state.data;
    const inv = (id: number) => data.invoices.find((i) => i.id === id)!;
    inv(73002).amount = { amount: "999.00", code: "USD" };
    inv(73002).lines = [{ ...inv(73002).lines[0]!, amount: { amount: "999.00", code: "USD" } }];
    // Paid in the open period (FreshBooks updates the invoice's balance with it).
    Object.assign(inv(73013), {
      notes: "Updated in FreshBooks",
      paid: { amount: "105.00", code: "USD" },
      outstanding: { amount: "0.00", code: "USD" },
      v3_status: "paid",
      status: 4,
    });
    data.payments.push({
      ...data.payments[0]!,
      id: 81099,
      logid: 81099,
      invoiceid: 73002,
      clientid: 6102,
      amount: { amount: "50.00", code: "USD" },
      date: "2025-02-20",
    });
    data.expenses[0]!.notes = "Renamed receipt note";
    data.payments.push({
      ...data.payments[0]!,
      id: 81100,
      logid: 81100,
      invoiceid: 73013,
      clientid: 6102,
      amount: { amount: "105.00", code: "USD" },
      date: "2025-06-01",
    });

    const rerun = await run("refresh");
    expect(rerun.status).toBe("completed");
    const res = (id: string) => rerun.progress.resources.find((r) => r.id === id)!;
    expect(res("invoices").locked).toBe(1);
    expect(res("invoices").notImported?.[0]).toMatchObject({ reason: "locked", ids: ["73002"] });
    expect(res("payments").locked).toBe(1);
    expect(res("payments").notImported?.[0]?.ids).toEqual(["81099"]);
    expect(res("expenses").locked ?? 0).toBe(0);

    // The closed period reads exactly as before; the open period took the changes.
    expect(books(app, "USD", lock)).toEqual(closed);
    expect(
      app.sqlite.prepare("SELECT amount FROM invoices WHERE source_id = '73002'").get(),
    ).toEqual({ amount: "472.50" });
    expect(
      app.sqlite.prepare("SELECT notes FROM expenses WHERE source_id = '91001'").get(),
    ).toEqual({ notes: "Renamed receipt note" });
    expect(app.sqlite.prepare("SELECT 1 AS n FROM payments WHERE source_id = '81099'").get()).toBe(
      undefined,
    );
    expect(
      app.sqlite.prepare("SELECT 1 AS n FROM payments WHERE source_id = '81100'").get(),
    ).toEqual({ n: 1 });
    expectReconciled(app, "USD");
  });

  it("an overwrite never undoes a correction made here in the closed period (R5 bug 1)", async () => {
    const { app, fb, run } = await setup({ perPage: 50 });
    expect((await run()).status).toBe("completed");
    const edit = async (id: string, body: Record<string, unknown>) => {
      const res = await app.request("PUT", `/api/resources/expenses/${id}`, body);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    };
    const expense = (id: string) =>
      app.sqlite.prepare("SELECT amount, date FROM expenses WHERE source_id = ?").get(id);
    // Corrected in Freshbos before closing the books: one expense in what becomes the closed
    // period, one after it, and one moved into the closed period that FreshBooks later deletes.
    await edit("91001", { amount: "50.00" });
    await edit("91007", { amount: "30.00" });
    await edit("91008", { date: "2025-03-15" });

    const lock = "2025-03-31";
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: lock })).status,
    ).toBe(200);
    const asOfLock = () => {
      const { profit2025: _p, taxCollected: _c, taxPaid: _t, ...rest } = books(app, "USD", lock);
      return rest;
    };
    const closed = asOfLock();
    fb.deleteRecord("expenses", 91008);

    const rerun = await run("refresh");
    expect(rerun.status).toBe("completed");
    const expenses = rerun.progress.resources.find((r) => r.id === "expenses")!;
    expect(expenses.notImported).toEqual([
      expect.objectContaining({ reason: "locked", ids: ["91001"] }),
      expect.objectContaining({ reason: "locked", ids: ["91008"] }),
    ]);
    expect(expenses.deleted).toBeUndefined();
    // The closed period reads exactly as before; the open period took FreshBooks' copy.
    expect(asOfLock()).toEqual(closed);
    expect(expense("91001")).toMatchObject({ amount: "50.00" });
    expect(expense("91007")).toMatchObject({ amount: "25.00" });
    expect(expense("91008")).toMatchObject({ date: "2025-03-15" });
    expect(
      app.sqlite
        .prepare("SELECT visibility_state AS v FROM expenses WHERE source_id = '91008'")
        .get(),
    ).toEqual({ v: 0 });
    expectReconciled(app, "USD");
  });

  it("leaves an expense with the bank transaction it was matched to here with others", async () => {
    const { app, run } = await setup({ perPage: 50 });
    expect((await run()).status).toBe("completed");
    const bankLine = () =>
      app.sqlite
        .prepare(
          "SELECT status, matched_expense_source_id AS expense FROM bank_transactions WHERE source_id = '88001'",
        )
        .get();
    expect(bankLine()).toEqual({ status: "imported", expense: "91008" });

    // 91008 is now one of several records of another transaction, and 88001 another expense's.
    app.sqlite.exec("UPDATE bank_transactions SET matched_expense_source_id = '91007'");
    app.sqlite.exec(
      "INSERT INTO bank_transactions (source_id, amount, raw_json) VALUES ('tx-1', '100.00', '{}')",
    );
    app.sqlite.exec(
      "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, created_at) VALUES ('tx-1', 'multiple', '2025-06-01')",
    );
    app.sqlite.exec(
      "INSERT INTO bank_transaction_match_records (match_type, match_source_id, bank_transaction_source_id) VALUES ('expense', '91008', 'tx-1')",
    );
    expect((await run("refresh")).status).toBe("completed");
    expect(bankLine()).toEqual({ status: "imported", expense: "91007" });

    // A transaction imported for the first time isn't matched to it either.
    app.sqlite.exec("DELETE FROM bank_transactions WHERE source_id = '88001'");
    expect((await run("refresh")).status).toBe("completed");
    expect(bankLine()).toEqual({ status: "unmatched", expense: null });
  });

  it("marks records deleted in FreshBooks as deleted on a re-run, unless locked or used here", async () => {
    const { app, fb, run } = await setup({ perPage: 50 });
    const first = await run();
    expect(first.status).toBe("completed");
    const vis = (table: string, id: string) =>
      (
        app.sqlite
          .prepare(`SELECT COALESCE(visibility_state, 0) AS v FROM ${table} WHERE source_id = ?`)
          .get(id) as { v: number }
      ).v;
    expect(vis("payments", "81008")).toBe(0);

    const lock = "2025-03-31";
    expect(
      (await app.request("PUT", "/api/settings/accounting", { financialLockDate: lock })).status,
    ).toBe(200);
    // The balance-sheet figures as of the lock date (the P&L and tax columns cover all of 2025).
    const asOfLock = () => {
      const { profit2025: _p, taxCollected: _c, taxPaid: _t, ...rest } = books(app, "USD", lock);
      return rest;
    };
    const closed = asOfLock();
    // A payment recorded in Freshbos on an imported invoice.
    const local = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: "73012",
      amount: 50,
      date: "2025-06-01",
      type: "Check",
    });
    expect(local.status, JSON.stringify(local.json)).toBeLessThan(300);

    // Deleted in FreshBooks since the first import.
    fb.deleteRecord("payments", 81008); // open period, on 73016 (1050, 100 paid)
    fb.deleteRecord("expenses", 91008); // open period
    fb.deleteRecord("otherIncomes", 1502); // open period
    fb.deleteRecord("invoices", 73013); // open period, unpaid
    fb.deleteRecord("payments", 81006); // 2025-03-20: in the closed period
    fb.deleteRecord("invoices", 73012); // has the payment recorded in Freshbos
    fb.deleteRecord("otherIncomes", 1501); // one of several records of a bank transaction
    app.sqlite.exec(
      "INSERT INTO bank_transaction_matches (bank_transaction_source_id, match_type, created_at) VALUES ('tx-1', 'multiple', '2025-06-01')",
    );
    app.sqlite.exec(
      "INSERT INTO bank_transaction_match_records (match_type, match_source_id, bank_transaction_source_id) VALUES ('other_income', '1501', 'tx-1')",
    );

    // A merge re-run (keep existing records) still picks up the deletions.
    const rerun = await run("merge");
    expect(rerun.status).toBe("completed");
    const res = (id: string) => rerun.progress.resources.find((r) => r.id === id)!;
    expect(res("payments").deleted).toEqual({ count: 1, ids: ["81008"] });
    expect(res("expenses").deleted).toEqual({ count: 1, ids: ["91008"] });
    expect(res("otherIncomes").deleted).toEqual({ count: 1, ids: ["1502"] });
    expect(res("invoices").deleted).toEqual({ count: 1, ids: ["73013"] });
    expect(res("payments").notImported).toEqual([
      expect.objectContaining({ reason: "locked", ids: ["81006"] }),
    ]);
    expect(res("invoices").inUse).toBe(1);
    expect(res("otherIncomes").inUse).toBe(1);
    expect(res("invoices").notImported).toEqual([
      expect.objectContaining({ reason: "in_use", ids: ["73012"] }),
    ]);
    // Deletions already applied, and records never imported, are not listed again.
    expect(res("bills").deleted).toBeUndefined();

    expect(vis("payments", "81008")).toBe(1);
    expect(vis("expenses", "91008")).toBe(1);
    expect(vis("other_incomes", "1502")).toBe(1);
    expect(vis("invoices", "73013")).toBe(1);
    expect(vis("payments", "81006")).toBe(0);
    expect(vis("invoices", "73012")).toBe(0);
    // The invoice whose payment went owes it again.
    expect(
      app.sqlite.prepare("SELECT outstanding FROM invoices WHERE source_id = '73016'").get(),
    ).toEqual({ outstanding: "1050.00" });

    // The closed period is unchanged and the books still reconcile.
    expect(asOfLock()).toEqual(closed);
    expectReconciled(app, "USD");

    // Running again finds nothing new to delete.
    const again = await run("merge");
    expect(again.progress.resources.find((r) => r.id === "payments")?.deleted).toBeUndefined();
  });

  it("imports manual journal entries onto matching accounts, and team members without access", async () => {
    const { app, run, count } = await setup({ perPage: 50 });
    expect((await run()).status).toBe("completed");

    // Lines land on the Freshbos account with the same number (Cash 1000), else the same name
    // (Equipment); a missing account (Depreciation Expense) or sub-account is added to the chart.
    const lines = app.sqlite
      .prepare(
        `SELECT entry_id AS entry, account_source_id AS account, account_name AS name,
                sub_account_name AS sub, debit_amount AS dr, credit_amount AS cr
           FROM journal_entry_details WHERE detail_type = 'manual' ORDER BY source_id`,
      )
      .all();
    expect(lines).toEqual([
      {
        entry: "je-uuid-0001",
        account: "acct-uuid-depreciation",
        name: "Depreciation Expense",
        sub: null,
        dr: "120.00",
        cr: null,
      },
      {
        entry: "je-uuid-0001",
        account: "default-1500",
        name: "Equipment",
        sub: null,
        dr: null,
        cr: "120.00",
      },
      {
        entry: "je-uuid-0002",
        account: "default-1000",
        name: "Cash",
        sub: null,
        dr: "500.00",
        cr: null,
      },
      {
        entry: "je-uuid-0002",
        account: "default-3000",
        name: "Owner's Equity",
        sub: "Capital Contributions",
        dr: null,
        cr: "500.00",
      },
    ]);
    expect(
      app.sqlite
        .prepare(
          "SELECT name, user_entered_date AS date FROM manual_journal_entries ORDER BY source_id",
        )
        .all(),
    ).toEqual([
      { name: "Depreciation", date: "2025-06-30" },
      { name: "Owner contribution", date: "2025-07-01" },
    ]);
    const pl = runReport(app.db, "profit-loss", {
      start: "2025-01-01",
      end: "2025-12-31",
      currency: "USD",
    });
    expect(pl.rows.find((r) => r.label === "Depreciation Expense")?.cells.at(-1)).toBe(120);
    expectReconciled(app, "USD");

    // Team members: the owner running the import is not added again; the others have no access.
    const team = (await app.request("GET", "/api/team-members")).json.data as Array<{
      email: string;
      role: string;
      status: string;
      hasPassword: boolean;
      jobTitle: string;
    }>;
    const byEmail = (email: string) => team.filter((m) => m.email === email);
    expect(count("users", "source_id LIKE 'fb-team-%'")).toBe(2);
    expect(count("users", "source_id = 'fb-team-tm-uuid-owner'")).toBe(0);
    expect(byEmail("pat@example.com")).toEqual([
      expect.objectContaining({
        role: "employee",
        status: "Invited",
        hasPassword: false,
        jobTitle: "Designer",
      }),
    ]);
    expect(byEmail("lee@example.com")).toEqual([
      expect.objectContaining({ role: "manager", status: "Archived", hasPassword: false }),
    ]);

    // A refresh re-run duplicates nothing.
    const before = [
      "manual_journal_entries",
      "journal_entry_details",
      "journal_entry_accounts",
      "users",
    ].map((t) => count(t));
    expect((await run("refresh")).status).toBe("completed");
    expect(
      ["manual_journal_entries", "journal_entry_details", "journal_entry_accounts", "users"].map(
        (t) => count(t),
      ),
    ).toEqual(before);
  });

  it("keeps one Uncategorized Expenses: FreshBooks' own takes over the one a bank import made (#430)", async () => {
    const { app, fb, run } = await setup({ perPage: 50 });
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(method, "/api/" + path, body);
      expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
      return res.json.data;
    };
    // Before the import: a bank line was filed under the category bank imports make.
    const bankCategory = await api("POST", "resources/expenseCategories", {
      category: "Uncategorized Expenses",
    });
    const local = await api("POST", "resources/expenses", {
      vendor: "Example Shop",
      currencyCode: "USD",
      date: "2026-12-01",
      amount: 12,
      categorySourceId: bankCategory.sourceId,
    });
    fb.state.data.expenseCategories.push({
      id: 5009,
      categoryid: 5009,
      category: "Uncategorized Expenses",
      parentid: null,
      is_cogs: false,
      is_editable: false,
      vis_state: 0,
      created_at: "2024-01-01 00:00:00",
      updated_at: "2024-01-01 00:00:00",
    });
    const uncategorized = () =>
      app.sqlite
        .prepare(
          "SELECT source_id AS id, category FROM expense_categories WHERE COALESCE(visibility_state, 0) != 1 AND category LIKE 'Uncategori%'",
        )
        .all();
    const categoryOfLocal = () =>
      (
        app.sqlite
          .prepare("SELECT category_source_id AS c FROM expenses WHERE source_id = ?")
          .get(local.sourceId) as { c: string }
      ).c;

    expect((await run()).status).toBe("completed");
    expect(uncategorized()).toEqual([{ id: "5009", category: "Uncategorized Expenses" }]);
    expect(categoryOfLocal()).toBe("5009");

    // A re-import doesn't bring a second one back.
    expect((await run("refresh")).status).toBe("completed");
    expect(uncategorized()).toEqual([{ id: "5009", category: "Uncategorized Expenses" }]);
    expect(categoryOfLocal()).toBe("5009");
  });
});
