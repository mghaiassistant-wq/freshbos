// #378 (reported by tommyent): Profitability attributes revenue by each invoice line's project,
// a refund lowers Net on Online Payments, Total Invoiced covers the documents Taxable Invoiced does,
// Retainer Summary follows its date range, and the Bank Reconciliation Summary says when it cuts a
// list short. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
  app.db
    .insert(schema.clients)
    .values({ sourceId: "c-acme", organization: "Example Co.", currencyCode: "USD", rawJson: {} })
    .run();
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json.data ?? r.json;
}

const range = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
const report = (type: string, params: Record<string, string> = {}) =>
  runReport(app.db, type, { ...range, ...params });
/** A row's cell (by label prefix). */
const cell = (r: ReturnType<typeof report>, label: string, i: number) =>
  r.rows.find((row) => row.label === label)?.cells[i];

function project(sourceId: string, title: string, v: Partial<typeof schema.projects.$inferInsert>) {
  app.db
    .insert(schema.projects)
    .values({ sourceId, title, clientSourceId: "c-acme", active: true, rawJson: {}, ...v })
    .run();
}
function time(
  sourceId: string,
  projectSourceId: string,
  v: Partial<typeof schema.timeEntries.$inferInsert> = {},
) {
  app.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      duration: 3600,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      rawJson: {},
      ...v,
    })
    .run();
}
async function sendGenerated(path: string, body: Record<string, unknown>) {
  const r = await app.request("POST", `/api/${path}`, { currencyCode: "USD", ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  const id = r.json.invoiceSourceId ?? r.json.data?.sourceId;
  expect(id).toBeTruthy();
  await api("POST", `resources/invoices/${id}/actions/mark_sent`, {});
  return id as string;
}
const hourly = { projectType: "hourly_rate", billingMethod: "project_rate" };

describe("#378 Profitability: revenue by each line's project", () => {
  it("counts a flat-rate project's price with no time", async () => {
    project("p-flat", "Flat site", { projectType: "fixed_price", fixedPriceAmount: "3000.00" });
    app.db
      .insert(schema.expenses)
      .values({
        sourceId: "x-1",
        projectSourceId: "p-flat",
        clientSourceId: "c-acme",
        vendor: "Example Supplier",
        amount: "100.00",
        currencyCode: "USD",
        date: "2026-03-01",
        status: 0,
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    await sendGenerated("resources/projects/p-flat/actions/generate_invoice", {});
    const r = report("profitability-summary");
    expect(cell(r, "Flat site", 2)).toBe(3000);
    expect(cell(r, "Flat site", 4)).toBe(0); // no labour
    expect(cell(r, "Flat site", 5)).toBe(2900);
  });

  it("counts a flat-rate project's price when its time is non-billable", async () => {
    project("p-flat2", "Flat logo", { projectType: "fixed_price", fixedPriceAmount: "1000.00" });
    time("t-nb", "p-flat2", { duration: 7200, billable: false });
    await sendGenerated("resources/projects/p-flat2/actions/generate_invoice", {});
    expect(cell(report("profitability-summary"), "Flat logo", 2)).toBe(1000);
  });

  it("splits one invoice for two projects by what each billed, not by hours", async () => {
    project("p-200", "Design", { ...hourly, rateAmount: "200" });
    project("p-50", "Support", { ...hourly, rateAmount: "50" });
    time("t-200", "p-200");
    time("t-50", "p-50");
    await sendGenerated("resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      projectSourceIds: ["p-200", "p-50"],
    });
    const r = report("profitability-summary");
    expect(cell(r, "Design", 2)).toBe(200);
    expect(cell(r, "Support", 2)).toBe(50);
  });

  it("leaves a line that isn't the project's out of its revenue", async () => {
    project("p-100", "Website", { ...hourly, rateAmount: "100" });
    time("t-100", "p-100");
    await sendGenerated("resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      projectSourceId: "p-100",
      extraLines: [{ name: "Annual hosting", qty: 1, unitCost: 500 }],
    });
    expect(cell(report("profitability-summary"), "Website", 2)).toBe(100);
  });

  it("marks a deleted project and leaves it out when it has only time", async () => {
    project("p-gone", "Old work", { ...hourly, rateAmount: "100" });
    project("p-billed", "Billed work", { ...hourly, rateAmount: "100" });
    time("t-gone", "p-gone");
    time("t-billed", "p-billed");
    await sendGenerated("resources/projects/p-billed/actions/generate_invoice", {});
    await api("DELETE", "resources/projects/p-gone");
    await api("DELETE", "resources/projects/p-billed");
    const r = report("profitability-summary");
    expect(r.rows.some((row) => row.label.startsWith("Old work"))).toBe(false);
    const billed = r.rows.find((row) => row.label === "Billed work (deleted)");
    expect(billed?.cells[2]).toBe(100);
    expect(billed?.href).toBeUndefined();
  });
});

describe("#378 Online Payments: a refund lowers Net", () => {
  it("takes refunds off a stored PayPal net", () => {
    const order = (refunded: string | null, status: string) => {
      app.db.delete(schema.onlinePaymentOrders).run();
      app.db
        .insert(schema.onlinePaymentOrders)
        .values({
          sourceId: "o-1",
          gateway: "PayPal",
          transactionDate: "2026-03-05",
          status,
          amount: "300.00",
          feeAmount: "9.00",
          netAmount: "291.00",
          currencyCode: "USD",
          rawJson: refunded ? { refunded_amount: refunded } : {},
        })
        .run();
      const r = report("online-payments");
      return r.rows.find((row) => row.kind === "total")?.cells.slice(5);
    };
    expect(order(null, "paid")).toEqual([300, 0, 9, 291]);
    expect(order("100.00", "partially_refunded")).toEqual([300, 100, 9, 191]);
    expect(order("300.00", "refunded")).toEqual([300, 300, 9, -9]);
  });
});

describe("#378 Sales Tax Summary: Total Invoiced", () => {
  const totals = () => {
    const r = report("tax-summary", { method: "accrual" });
    return {
      card: Number(r.summaryCards?.find((c) => c.label === "Total Invoiced")?.value),
      row: Number(cell(r, "Total Invoiced (Including Tax-Exempt)", 1)),
      taxable: Number(r.rows.find((row) => row.kind === "total")?.cells[1]),
    };
  };
  beforeEach(async () => {
    await api("POST", "resources/taxes", { name: "Sales Tax", amount: "10" });
  });

  it("counts other income", async () => {
    await api("POST", "resources/otherIncomes", {
      sourceName: "Example Shop",
      categoryName: "Online Sales",
      paymentType: "Bank Transfer",
      amount: "550.00",
      currencyCode: "USD",
      date: "2026-03-15",
      taxes: [{ name: "Sales Tax", percent: "10", amount: "50.00" }],
    });
    expect(totals()).toEqual({ card: 550, row: 550, taxable: 500 });
  });

  it("takes off a credit note", async () => {
    const doc = (kind: string, unitCost: number, taxed: boolean) =>
      api("POST", `resources/${kind}`, {
        clientSourceId: "c-acme",
        currencyCode: "USD",
        createDate: "2026-03-10",
        date: "2026-03-10",
        dueDate: "2026-03-30",
        status: "sent",
        lines: [
          {
            name: "Work",
            qty: 1,
            unitCost,
            ...(taxed ? { taxName1: "Sales Tax", taxPercent1: 10 } : {}),
          },
        ],
      });
    await doc("invoices", 100, true);
    await doc("invoices", 40, false);
    await doc("creditNotes", 50, true);
    // 110 + 40 − 55; taxable 100 − 50.
    expect(totals()).toEqual({ card: 95, row: 95, taxable: 50 });
  });
});

describe("#378 Retainer Summary follows its dates", () => {
  it("leaves out a retainer that starts after the end date", () => {
    const retainer = (sourceId: string, startDate: string) =>
      app.db
        .insert(schema.retainers)
        .values({
          sourceId,
          clientSourceId: "c-acme",
          title: sourceId,
          status: "active",
          frequency: "quarterly",
          startDate,
          amount: "6000.00",
          currencyCode: "USD",
          rawJson: {},
        })
        .run();
    retainer("Now", "2026-02-01");
    retainer("Later", "2027-06-01");
    const r = report("retainer-summary");
    expect(r.rows.map((row) => row.label)).not.toContain("Later");
    expect(r.rows.find((row) => row.kind === "total")?.cells[5]).toBe(24000);
  });
});

describe("#378 Bank Reconciliation Summary", () => {
  it("says when an account's list is cut short, and counts one transaction", () => {
    app.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        accountType: "checking",
        currencyCode: "USD",
        status: "manual",
        rawJson: {},
      })
      .run();
    const tx = (i: number) =>
      app.db
        .insert(schema.bankTransactions)
        .values({
          sourceId: `bt-${i}`,
          bankConnectionSourceId: "acct-1",
          date: "2026-03-15",
          merchant: "Example Shop",
          description: "",
          amount: "-1.00",
          currencyCode: "USD",
          status: "unmatched",
          rawJson: {},
        })
        .run();
    tx(0);
    let r = report("bank-reconciliation");
    expect(cell(r, "Unmatched / Needs Review", 0)).toBe("1 transaction");
    for (let i = 1; i < 101; i++) tx(i);
    r = report("bank-reconciliation");
    expect(r.rows.some((row) => row.label === "Showing the latest 100 of 101 transactions")).toBe(
      true,
    );
  });
});
