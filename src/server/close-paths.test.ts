// Regression tests for #211: every path that writes a posting respects Settings → Accounting → Lock
// Date. The first block is the reproduction contributed by ApicVir in the issue (bank CSV
// auto-conversion and a backdated credit refund, each dated just inside and just after a November 30
// lock), kept as written apart from this header and formatting. The tests after it cover the other
// cases the issue asks for: mixed-date imports, re-imports, deleting refunds, other callers of the
// bank conversion helper and records made by actions.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { bankTransactions, expenses } from "../db/schema";

let app: ReturnType<typeof createTestApp>;
const nov = "2026-11-30",
  dec = "2026-12-01";
beforeEach(async () => {
  app = createTestApp(
    {},
    {
      fetch: async () => {
        throw Error("Offline");
      },
    },
  );
  await api("POST", "setup", {
    business: {
      name: "Example Trading",
      country: "CA",
      currency: "CAD",
      province: "British Columbia",
      timezone: "America/Vancouver",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());
async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const report = (kind: string, end: string, method = "accrual", start = "2026-11-01") =>
  runReport(app.db, kind, { currency: "CAD", start, end, asOf: end, method });
function cents(value: unknown) {
  if (value == null || !Number.isFinite(Number(value))) throw Error("Missing report value");
  return Math.round(100 * Number(value)) || 0;
}
const card = (r: ReturnType<typeof runReport>, label: string) =>
  cents(r.summaryCards?.find((c) => c.label === label)?.value);
function balance(end: string, name: string) {
  return report("trial-balance", end)
    .rows.filter((r) => r.label.startsWith(name + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}

const close = () => api("PUT", "settings/accounting", { financialLockDate: nov });
function view(end: string) {
  return {
    cash: balance(end, "Cash"),
    credit: 0 - balance(end, "Client Credits"),
    expense: card(report("profit-loss", end), "Total Expenses"),
    profit: card(report("profit-loss", end), "Net Profit (CAD)"),
  };
}
for (const date of [dec, nov]) {
  it("bank CSV auto-conversion " + date, async () => {
    await close();
    const before = view(nov);
    const r = await app.request("POST", "/api/banking/import-statement", {
      filename: "test.csv",
      institutionName: "Example Bank",
      autoConvertExpenses: true,
      content: "Date,Description,Amount\n" + date + ",Example Paper,-12.00\n",
    });
    // Safe rejection or staging an unmatched row are both fine for the locked date.
    expect(date === dec ? [200] : [200, 400, 409, 422]).toContain(r.status);
    const actual = { nov: view(nov), dec: view(dec) };
    const expected = {
      nov: before,
      dec: date === nov ? before : { cash: -1200, credit: 0, expense: 1200, profit: -1200 },
    };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
  it("refund on an existing credit " + date, async () => {
    const client = await add("clients", { organization: "Example Customer", currencyCode: "CAD" });
    const cn = await add("creditNotes", {
      clientSourceId: client.sourceId,
      date: "2026-11-24",
      currencyCode: "CAD",
      lines: [{ name: "Return", qty: 1, unitCost: 20 }],
    });
    await close();
    const before = view(nov);
    expect(before).toEqual({ cash: 0, credit: 2000, expense: 0, profit: -2000 });
    const r = await app.request(
      "POST",
      "/api/resources/creditNotes/" + cn.sourceId + "/actions/refund_credit",
      { date, amount: 10 },
    );
    expect(date === dec ? [200] : [200, 400, 409, 422]).toContain(r.status);
    const actual = { nov: view(nov), dec: view(dec) };
    const expected = {
      nov: before,
      dec: date === nov ? before : { ...before, cash: -1000, credit: 1000 },
    };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}
it("direct expense on the lock date is refused", async () => {
  await close();
  const r = await app.request("POST", "/api/resources/expenses", {
    vendor: "Example Paper",
    date: nov,
    currencyCode: "CAD",
    amount: 12,
  });
  expect(r.status).toBe(409);
  expect(view(nov)).toEqual({ cash: 0, credit: 0, expense: 0, profit: 0 });
});

// ---- Beyond the reproduction ----

function bankRows() {
  return app.db.select().from(bankTransactions).all();
}
function liveExpenses() {
  return app.db
    .select()
    .from(expenses)
    .all()
    .filter((e) => e.visibilityState !== 1);
}
const MIXED =
  "Date,Description,Amount\n" +
  "2026-11-29,Example Paper,-5.00\n" +
  nov +
  ",Example Ink,-7.00\n" +
  dec +
  ",Example Toner,-12.00\n";

it("a mixed-date import keeps locked rows unmatched, says so, and converts the open ones", async () => {
  await close();
  const r = await app.request("POST", "/api/banking/import-statement", {
    filename: "mixed.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: true,
    content: MIXED,
  });
  expect(r.status).toBe(200);
  expect(r.json.importedTransactionsCount).toBe(3);
  expect(r.json.createdExpensesCount).toBe(1);
  expect(r.json.lockedPeriodCount).toBe(2);
  expect(r.json.warning).toMatch(/2 rows inside the lock date were imported without creating/);
  expect(r.json.warning).toMatch(/because your books are locked through \S+\./);
  const rows = bankRows().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  expect(rows.map((t) => [t.date, t.status, Boolean(t.matchedExpenseSourceId)])).toEqual([
    ["2026-11-29", "unmatched", false],
    [nov, "unmatched", false],
    [dec, "imported", true],
  ]);
  expect(liveExpenses().map((e) => e.date)).toEqual([dec]);
  expect(view(nov)).toEqual({ cash: 0, credit: 0, expense: 0, profit: 0 });

  // Re-importing the same file still skips every row as a duplicate: nothing new, no expenses.
  const again = await app.request("POST", "/api/banking/import-statement", {
    filename: "mixed.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: true,
    content: MIXED,
  });
  expect(again.status).toBe(200);
  expect(again.json.importedTransactionsCount).toBe(0);
  expect(again.json.skippedDuplicatesCount).toBe(3);
  expect(liveExpenses()).toHaveLength(1);
});

it("other callers of the bank conversion helper skip or refuse the locked period", async () => {
  // Import without conversion, then lock: the lines exist but have no expenses.
  await api("POST", "banking/import-statement", {
    filename: "mixed.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: false,
    content: MIXED,
  });
  await close();
  const locked = bankRows().find((t) => t.date === nov)!;

  // Reconcile → Add as new expense: refused (PR #185).
  const manual = await app.request(
    "POST",
    `/api/banking/transactions/${encodeURIComponent(locked.sourceId)}/create-expense`,
  );
  expect(manual.status).toBe(409);

  // The Expense Auto-Categorizer creates expenses for unmatched charges, but not in the locked period.
  const run = await app.request("POST", "/api/apps/expense-categorizer/run", {});
  expect(run.status).toBe(200);
  expect(liveExpenses().map((e) => e.date)).toEqual([dec]);

  // Syncing the statement account does the same.
  const sync = await app.request(
    "POST",
    `/api/banking/connections/${encodeURIComponent(locked.bankConnectionSourceId!)}/sync`,
  );
  expect(sync.status).toBe(200);
  expect(liveExpenses().map((e) => e.date)).toEqual([dec]);
  expect(view(nov)).toEqual({ cash: 0, credit: 0, expense: 0, profit: 0 });

  // Reopening November lets the same lines become expenses.
  await api("PUT", "settings/accounting", { financialLockDate: "" });
  await app.request("POST", "/api/apps/expense-categorizer/run", {});
  expect(liveExpenses().length).toBe(3);
});

it("marking a locked bank line as owner's equity, or unmarking one, is refused", async () => {
  await api("POST", "banking/import-statement", {
    filename: "deposit.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: false,
    content: "Date,Description,Amount\n2026-11-20,Owner deposit,50.00\n2026-11-21,Loan in,30.00\n",
  });
  const [first, second] = bankRows().sort((a, b) => a.date!.localeCompare(b.date!));
  const path = (id: string, what: string) =>
    `/api/banking/transactions/${encodeURIComponent(id)}/${what}`;
  // Before the lock: the second line is marked as owner's equity.
  expect(
    (await app.request("POST", path(second.sourceId, "match"), { type: "owner_equity" })).status,
  ).toBe(200);
  await close();
  const before = view(nov);
  expect(before.cash).not.toBe(0);

  expect(
    (await app.request("POST", path(first.sourceId, "match"), { type: "owner_equity" })).status,
  ).toBe(409);
  expect((await app.request("POST", path(second.sourceId, "unmatch"))).status).toBe(409);
  expect(
    (await app.request("POST", path(second.sourceId, "match"), { type: "transfer" })).status,
  ).toBe(409);
  expect(
    (
      await app.request(
        "DELETE",
        `/api/resources/bankTransactions/${encodeURIComponent(second.sourceId)}`,
      )
    ).status,
  ).toBe(409);
  expect(
    (
      await app.request(
        "PUT",
        `/api/resources/bankTransactions/${encodeURIComponent(second.sourceId)}`,
        { date: dec },
      )
    ).status,
  ).toBe(409);
  expect(view(nov)).toEqual(before);
});

it("refunds are checked on their own date when deleted", async () => {
  const client = await add("clients", { organization: "Example Customer", currencyCode: "CAD" });
  const cn = await add("creditNotes", {
    clientSourceId: client.sourceId,
    date: "2026-11-24",
    currencyCode: "CAD",
    lines: [{ name: "Return", qty: 1, unitCost: 20 }],
  });
  const action = (name: string, body: unknown) =>
    app.request("POST", `/api/resources/creditNotes/${cn.sourceId}/actions/${name}`, body);
  const novRefund = (await action("refund_credit", { date: "2026-11-25", amount: 5 })).json.refund;
  await close();
  const decRefund = (await action("refund_credit", { date: dec, amount: 5 })).json.refund;
  const before = { nov: view(nov), dec: view(dec) };

  // The November refund posted in the closed period: it stays.
  expect((await action("delete_refund", { refundId: novRefund.id })).status).toBe(409);
  expect({ nov: view(nov), dec: view(dec) }).toEqual(before);

  // The December refund is in the open period, even though its credit is dated November.
  expect((await action("delete_refund", { refundId: decRefund.id })).status).toBe(200);
  expect(view(nov)).toEqual(before.nov);
  expect(view(dec).cash).toBe(before.dec.cash + 500);
});

it("an action can't make a record dated in the locked period", async () => {
  const income = await add("otherIncomes", {
    source: "Example Sale",
    date: "2026-11-10",
    currencyCode: "CAD",
    amount: 40,
    categoryName: "Sales",
  });
  await close();
  const before = view(nov);
  const dup = await app.request(
    "POST",
    `/api/resources/otherIncomes/${income.sourceId}/actions/duplicate`,
    {},
  );
  expect(dup.status).toBe(409);
  expect(view(nov)).toEqual(before);
});

it("the categorizer leaves expenses in the locked period alone", async () => {
  const exp = await add("expenses", {
    vendor: "Example Paper",
    date: "2026-11-10",
    currencyCode: "CAD",
    amount: 12,
  });
  await close();
  const categoryBefore = app.db
    .select()
    .from(expenses)
    .where(eq(expenses.sourceId, exp.sourceId))
    .get()?.categorySourceId;
  await app.request("POST", "/api/apps/expense-categorizer/run", { backfillTaxes: true });
  const after = app.db.select().from(expenses).where(eq(expenses.sourceId, exp.sourceId)).get();
  expect(after?.categorySourceId).toBe(categoryBefore);
});

it("deleting a bank-created expense unmatches its transaction; a re-sync doesn't book it again; restoring matches it back", async () => {
  const r = await app.request("POST", "/api/banking/import-statement", {
    filename: "one.csv",
    institutionName: "Example Bank",
    autoConvertExpenses: true,
    content: "Date,Description,Amount\n" + dec + ",Example Toner,-12.00\n",
  });
  expect(r.status).toBe(200);
  const [tx] = bankRows();
  const expenseId = String(tx.matchedExpenseSourceId);
  expect(tx.status).toBe("imported");

  const del = await app.request("DELETE", "/api/resources/expenses/" + expenseId);
  expect(del.status).toBe(200);
  const [after] = bankRows();
  expect([after.status, after.matchedExpenseSourceId]).toEqual(["unmatched", null]);

  // A statement re-sync leaves it for the user ("Create expense") instead of re-creating it.
  await api("POST", `banking/connections/${after.bankConnectionSourceId}/sync`);
  expect(bankRows()[0].matchedExpenseSourceId).toBeNull();
  expect(liveExpenses()).toHaveLength(0);

  await api("POST", `resources/expenses/${expenseId}/actions/restore`);
  const [restored] = bankRows();
  expect([restored.status, restored.matchedExpenseSourceId]).toEqual(["imported", expenseId]);
});
