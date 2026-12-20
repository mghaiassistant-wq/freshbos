/**
 * Expenses → Bulk Actions → Mark as Bill Payment (#303, FreshBooks parity): the selected expenses
 * become payments of a bill, leave the expense list, and the bill's balance goes down, so the
 * purchase is counted once, through the bill.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { runReport } from "../repositories/reports";
import { createTestApp, TEST_OWNER } from "../test-utils";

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
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  ensureDefaultExpenseCategories(app.db);
});
afterEach(() => app.close());

async function bill(amount: number, extra: object = {}) {
  const vendor = await api("POST", "resources/billVendors", { name: "Example Supplier" });
  return api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    bill_number: "B-1",
    category: "Supplies",
    issue_date: "2026-11-02",
    due_date: "2026-11-30",
    currencyCode: "CAD",
    status: "unpaid",
    subtotal: amount.toFixed(2),
    tax: "0.00",
    amount: amount.toFixed(2),
    ...extra,
  });
}

async function expense(amount: string, extra: object = {}): Promise<string> {
  const e = await api("POST", "expenses", {
    vendor: "Example Supplier",
    amount,
    date: "2026-11-05",
    currencyCode: "CAD",
    ...extra,
  });
  return String(e.sourceId);
}

const mark = (sourceIds: string[], billSourceId: string) =>
  app.request("POST", "/api/expenses/mark-bill-payment", { sourceIds, billSourceId });

const listedExpenses = async () =>
  ((await api("GET", "expenses")) as Array<{ sourceId?: string; source_id?: string }>).map((e) =>
    String(e.sourceId ?? e.source_id),
  );

const totalExpenses = () =>
  Number(
    runReport(app.db, "profit-loss", {
      currency: "CAD",
      start: "2026-11-01",
      end: "2026-11-30",
    }).summaryCards?.find((c) => c.label === "Total Expenses")?.value,
  );

describe("Mark as Bill Payment (#303)", () => {
  it("records a bill payment for each expense, removes the expenses and lowers the bill's balance", async () => {
    const b = await bill(100);
    const before = totalExpenses();
    const e1 = await expense("40.00");
    const e2 = await expense("25.00");
    expect(totalExpenses()).toBe(before + 65);

    const res = await mark([e1, e2], b.sourceId);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, paid: 2 });
    expect(res.json.bill).toMatchObject({ status: "partial", outstandingAmount: "35.00" });

    const payments = (await api("GET", "resources/billPayments")) as Array<Record<string, any>>;
    const ours = payments.filter((p) => p.billSourceId === b.sourceId);
    expect(ours.map((p) => String(p.amount)).sort((x, y) => x.localeCompare(y))).toEqual([
      "25.00",
      "40.00",
    ]);

    // Gone from the expense list, and the cost counts once: through the bill.
    const listed = await listedExpenses();
    expect(listed).not.toContain(e1);
    expect(listed).not.toContain(e2);
    expect(totalExpenses()).toBe(before);

    // Bringing the expense back while its payment is recorded would count it twice.
    const restore = await app.request("POST", `/api/resources/expenses/${e1}/actions/undelete`, {});
    expect(restore.status).toBe(400);
    expect(restore.json.error).toMatch(/marked as a bill payment/);
    const put = await app.request("PUT", `/api/expenses/${e1}`, { visibilityState: 0 });
    expect(put.status).toBe(409);
  });

  it("refuses an expense billed on an invoice, one in the locked period, or another currency", async () => {
    const b = await bill(500);
    const invoiced = await expense("10.00");
    app.sqlite
      .prepare("UPDATE expenses SET status = 2, invoice_source_id = 'inv-1' WHERE source_id = ?")
      .run(invoiced);
    const ok = await expense("10.00");
    let res = await mark([ok, invoiced], b.sourceId);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/invoice/);
    // All or nothing: the other expense is untouched.
    expect(await listedExpenses()).toContain(ok);

    const usd = await expense("10.00", { currencyCode: "USD" });
    res = await mark([usd], b.sourceId);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/USD/);

    const old = await expense("10.00", { date: "2026-10-15" });
    await api("PUT", "settings/accounting", { financialLockDate: "2026-10-31" });
    res = await mark([old], b.sourceId);
    expect(res.status).toBe(400);
    expect(await listedExpenses()).toContain(old);
  });

  it("refuses more than the bill still owes, and a draft or paid bill", async () => {
    const b = await bill(50);
    const big = await expense("60.00");
    let res = await mark([big], b.sourceId);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/still owes/);

    const draft = await bill(100, { status: "draft" });
    res = await mark([await expense("5.00")], draft.sourceId);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/draft/i);

    const exact = await expense("50.00");
    expect((await mark([exact], b.sourceId)).status).toBe(200);
    res = await mark([await expense("1.00")], b.sourceId);
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/paid in full/);
  });
});
