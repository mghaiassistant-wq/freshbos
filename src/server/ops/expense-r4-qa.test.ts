// Round-4 QA of expenses, banking and accounting: the inline New Expense panel's duplicate check,
// one Uncategorized row in the P&L, Mark as Bill Payment only for the vendor's own bills, impossible
// dates refused, and an inverted receipts-export range refused.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";
import { inlineExpenseBody } from "../../client/pages/expense-inline-body";
import { DuplicateCheckInput, ExpenseWriteSchema } from "./domain-expenses";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300) throw Error(`${method} ${path} ${status} ${json.error}`);
  return json.data;
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

/** Exactly what the inline "+ New Expense" panel sends. */
const panelBody = (over: Partial<Parameters<typeof inlineExpenseBody>[0]> = {}) =>
  inlineExpenseBody({
    vendor: "Example Mktp US*2K4AB1",
    category: null,
    date: "2026-12-12",
    clientId: "",
    projectId: "",
    notes: "",
    amount: 42.5,
    currency: "CAD",
    billable: false,
    tax: null,
    taxAmount: 0,
    taxInclusive: true,
    ...over,
  });

describe("inline New Expense panel: duplicate check", () => {
  it("the check accepts the panel's exact body (billable 0/1) and finds the look-alike", async () => {
    await api("POST", "expenses", {
      vendor: "Example Mktp US*2K4AB1",
      amount: "42.50",
      date: "2026-12-10",
      currencyCode: "CAD",
    });
    for (const billable of [false, true]) {
      const body = panelBody({
        billable,
        tax: { name: "GST", percent: 5 },
        taxAmount: 2.02,
        taxInclusive: true,
      });
      expect(body.billable).toBe(billable ? 1 : 0);
      const res = await app.request("POST", "/api/expenses/duplicates/check", body);
      expect(res.status).toBe(200);
      expect(res.json.data.length).toBeGreaterThan(0);
    }
  });

  it("flags take 0/1 or true/false, and nothing else", () => {
    expect(DuplicateCheckInput.parse({ billable: 1, onlyUnmatchedManual: 0 })).toMatchObject({
      billable: true,
      onlyUnmatchedManual: false,
    });
    expect(ExpenseWriteSchema.parse({ billable: "0", taxInclusive: true })).toMatchObject({
      billable: false,
      taxInclusive: true,
    });
    expect(ExpenseWriteSchema.safeParse({ billable: 2 }).success).toBe(false);
    expect(ExpenseWriteSchema.safeParse({ billable: "yes" }).success).toBe(false);
  });
});

describe("impossible dates", () => {
  it("are refused on every expense path; a leap day is fine", async () => {
    const body = { vendor: "Paper Co.", amount: "10.00", currencyCode: "CAD", date: "2026-02-30" };
    for (const path of [
      "/api/resources/expenses",
      "/api/expenses",
      "/api/expenses/duplicates/check",
    ]) {
      const r = await app.request("POST", path, body);
      expect(r.status, path).toBe(400);
      expect(r.json.error, path).toMatch(/2026-02-30 isn't a real date/);
    }
    expect(app.db.select().from(schema.expenses).all()).toHaveLength(0);
    const ok = await app.request("POST", "/api/resources/expenses", {
      ...body,
      date: "2024-02-29",
    });
    expect(ok.status).toBe(201);
  });

  it("are refused on bills and other resource dates", async () => {
    const r = await app.request("POST", "/api/resources/bills", {
      bill_number: "B-9",
      issue_date: "2026-04-31",
      currencyCode: "CAD",
      amount: "10.00",
    });
    expect(r.status).toBe(400);
  });
});

describe("Export Expense Receipts", () => {
  it("refuses a range that starts after it ends", async () => {
    const call = opCaller(app);
    const res = await call("POST", "/api/expenses/receipts-export", "expenses.exportReceipts", {
      start: "2026-11-30",
      end: "2026-11-01",
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/start date must be on or before the end date/);
  });
});

const pnlRows = () =>
  runReport(app.db, "profit-loss", {
    currency: "CAD",
    start: "2026-12-01",
    end: "2026-12-31",
    asOf: "2026-12-31",
    method: "accrual",
  }).rows;

describe("one Uncategorized row (#315)", () => {
  it("joins no category, 'Uncategorized', 'Uncategorized Expenses' and a Reconcile expense refund", async () => {
    const fbCat = await api("POST", "resources/expenseCategories", {
      category: "Uncategorized Expenses",
    });
    // A bank import's "Uncategorized" next to FreshBooks' one, as old books have them: the API
    // refuses a second Uncategorized category now (#687), so it's renamed in the database.
    const bankCat = await api("POST", "resources/expenseCategories", { category: "Legacy" });
    app.sqlite
      .prepare(
        "UPDATE expense_categories SET category = 'Uncategorized', raw_json = json_set(raw_json, '$.category', 'Uncategorized') WHERE source_id = ?",
      )
      .run(bankCat.sourceId);
    const supplies = await api("POST", "resources/expenseCategories", { category: "Supplies" });
    const add = (amount: string, categorySourceId?: string) =>
      api("POST", "expenses", {
        vendor: "Paper Co.",
        amount,
        date: "2026-12-05",
        currencyCode: "CAD",
        ...(categorySourceId ? { categorySourceId } : {}),
      });
    await add("10.00");
    await add("20.00", bankCat.sourceId);
    await add("40.00", fbCat.sourceId);
    await add("100.00", supplies.sourceId);
    await api("POST", "banking/import-statement", {
      filename: "refund.csv",
      institutionName: "Example Bank",
      autoConvertExpenses: false,
      content:
        "Date,Description,Amount\n2026-12-16,Paper Co. refund,30.00\n2026-12-17,Paper Co. refund 2,25.00\n",
    });
    const deposits = app.db
      .select()
      .from(schema.bankTransactions)
      .all()
      .filter((t) => Number(t.amount) < 0)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const match = (id: string, body: object) =>
      app.request("POST", `/api/banking/transactions/${encodeURIComponent(id)}/match`, body);
    expect((await match(deposits[0].sourceId, { type: "expense_refund" })).status).toBe(200);
    // The second refund goes back to its category, as FreshBooks asks.
    const withCat = await match(deposits[1].sourceId, {
      type: "expense_refund",
      categorySourceId: supplies.sourceId,
    });
    expect(withCat.status).toBe(200);
    expect(withCat.json.transaction.match.label).toBe("Expense refund — Supplies");
    expect(
      (await match(deposits[1].sourceId, { type: "expense_refund", categorySourceId: "nope" }))
        .status,
    ).toBe(404);

    const rows = pnlRows();
    const uncategorized = rows.filter((r) => /^uncategori[sz]ed/i.test(r.label));
    expect(uncategorized.map((r) => r.label)).toEqual(["Uncategorized Expenses"]);
    // 10 + 20 + 40 - 30 refunded.
    expect(Number(uncategorized[0].cells.at(-1))).toBe(40);
    expect(Number(rows.find((r) => r.label === "Supplies")?.cells.at(-1))).toBe(75);
  });
});

describe("Mark as Bill Payment: the vendor's own bills only (#303)", () => {
  it("refuses another vendor's bill, and says when an expense is already a bill payment", async () => {
    const mine = await api("POST", "resources/billVendors", { name: "Example Supplier" });
    const other = await api("POST", "resources/billVendors", { name: "Other Vendor" });
    const bill = (vendorSourceId: string, n: string) =>
      api("POST", "resources/bills", {
        vendorSourceId,
        bill_number: n,
        category: "Supplies",
        issue_date: "2026-11-02",
        due_date: "2026-11-30",
        currencyCode: "CAD",
        status: "unpaid",
        subtotal: "50.00",
        tax: "0.00",
        amount: "50.00",
      });
    const theirs = await bill(other.sourceId, "B-OTHER");
    const ours = await bill(mine.sourceId, "B-MINE");
    const exp = await api("POST", "expenses", {
      vendor: "example  supplier",
      amount: "20.00",
      date: "2026-11-05",
      currencyCode: "CAD",
    });
    const mark = (billSourceId: string) =>
      app.request("POST", "/api/expenses/mark-bill-payment", {
        sourceIds: [exp.sourceId],
        billSourceId,
      });
    const refused = await mark(theirs.sourceId);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/only pay their own vendor's bills/);
    expect((await mark(ours.sourceId)).status).toBe(200);
    const again = await mark(ours.sourceId);
    expect(again.status).toBe(409);
    expect(again.json.error).toMatch(/already recorded as a bill payment/);
  });
});
