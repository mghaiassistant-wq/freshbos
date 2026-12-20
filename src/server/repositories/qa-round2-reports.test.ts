/**
 * Report correctness fixes from the second accounting QA round (v0.5.0), with fixtures taken from
 * its hand worksheet: bills post per category line, the Credit Balance report follows its dates,
 * Revenue by Client nets credit notes, the Bank Reconciliation Summary is per account, a tax
 * payment can't change a locked period, and reports follow the fiscal year end day.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { fiscalPeriod, fiscalYearDates } from "../../shared/fiscal-year";
import { runReport } from "./reports";
import { createTypedResource, executeResourceAction, updateTypedResource } from "./resources";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
async function apiStatus(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  return { status, json };
}

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "USD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5", recoverable: true });
});
afterEach(() => {
  app.close();
});

type Opts = { start?: string; end?: string; method?: "accrual" | "cash"; extra?: object };
function report(kind: string, o: Opts = {}) {
  const start = o.start ?? "2022-01-01";
  const end = o.end ?? "2022-03-31";
  return runReport(app.db, kind, {
    method: o.method ?? "accrual",
    currency: "USD",
    start,
    end,
    asOf: end,
    ...o.extra,
  });
}
const row = (kind: string, label: string, o: Opts = {}) =>
  report(kind, o).rows.find((r) => r.label === label);
const lastCell = (r: { cells: Array<string | number> } | undefined) =>
  r ? Number(r.cells[r.cells.length - 1]) : undefined;
function card(kind: string, label: string, o: Opts = {}) {
  const value = report(kind, o).summaryCards?.find((c) => c.label === label)?.value;
  if (value === undefined) throw Error("No card for " + label);
  return Number(value);
}
/** Trial balance, debit positive, for the rows whose label starts with `label`. */
function tb(label: string, end = "2022-03-31") {
  return report("trial-balance", { end })
    .rows.filter((r) => r.label.startsWith(label))
    .reduce((n, r) => n + Number(r.cells[1]) - Number(r.cells[2]), 0);
}

async function vendor() {
  return api("POST", "resources/billVendors", { name: "Example Landlord", currencyCode: "USD" });
}

describe("bills post per category line (bug 7)", () => {
  async function scenario() {
    const v = await vendor();
    await api("POST", "resources/expenseCategories", { category: "Office Rent" });
    // Rent 1,500 (no tax) and supplies 250 + GST 12.50 (recoverable).
    const rent = await api("POST", "resources/bills", {
      vendorSourceId: v.sourceId,
      bill_number: "RENT-01",
      issue_date: "2022-01-01",
      due_date: "2022-01-31",
      currencyCode: "USD",
      lines: [{ category: "Office Rent", description: "January rent", amount: "1500.00" }],
    });
    const supplies = await api("POST", "resources/bills", {
      vendorSourceId: v.sourceId,
      bill_number: "SUP-02",
      issue_date: "2022-02-15",
      due_date: "2022-03-17",
      currencyCode: "USD",
      lines: [
        { category: "Office Supplies", description: "Paper", amount: "200.00", taxName: "GST" },
        { category: "office rent", description: "Storage", amount: "50.00", taxName: "GST" },
      ],
    });
    return { v, rent, supplies };
  }

  it("shows each line under its category on the P&L and the TB, not one Bills line", async () => {
    await scenario();
    const pl = report("profit-loss");
    const labels = pl.rows.map((r) => r.label);
    expect(labels).not.toContain("Bills");
    expect(lastCell(pl.rows.find((r) => r.label === "Office Rent"))).toBe(1550);
    expect(lastCell(pl.rows.find((r) => r.label === "Office Supplies"))).toBe(200);
    expect(card("profit-loss", "Total Expenses")).toBe(1750);
    // The TB names each category's line; nothing is left on a "Bills" line.
    const tbLabels = report("trial-balance").rows.map((r) => r.label);
    expect(tbLabels.some((l) => l.includes("Office Rent"))).toBe(true);
    expect(tbLabels.some((l) => l.includes("Office Supplies"))).toBe(true);
    expect(tbLabels.some((l) => l.endsWith("Bills"))).toBe(false);
    // Recoverable GST 12.50 is a receivable from the tax agency, not a cost; AP is the total.
    expect(tb("Accounts Payable")).toBe(-1762.5);
  });

  it("merges bill and expense amounts in the same category", async () => {
    await scenario();
    const cats = (await api("GET", "resources/expenseCategories")) as Array<{
      sourceId: string;
      category: string;
    }>;
    const rent = cats.find((c) => c.category === "Office Rent")!;
    await api("POST", "resources/expenses", {
      vendor: "Example Landlord",
      currencyCode: "USD",
      date: "2022-03-01",
      amount: "100.00",
      categorySourceId: rent.sourceId,
    });
    expect(lastCell(row("profit-loss", "Office Rent"))).toBe(1650);
  });

  it("posts a bill in a COGS category as cost of goods sold", async () => {
    const v = await vendor();
    await api("POST", "resources/expenseCategories", { category: "Stock", isCogs: true });
    await api("POST", "resources/bills", {
      vendorSourceId: v.sourceId,
      bill_number: "STOCK-1",
      issue_date: "2022-02-01",
      due_date: "2022-02-01",
      currencyCode: "USD",
      lines: [{ category: "Stock", amount: "400.00" }],
    });
    expect(card("profit-loss", "Total Expenses")).toBe(0);
    expect(card("profit-loss", "Cost of Goods Sold")).toBe(400);
  });

  it("cash basis shares each bill payment over the bill's lines", async () => {
    const { supplies } = await scenario();
    // 100 paid on the 262.50 supplies bill: 100 × 250/262.50 = 95.24 of cost, split 200:50.
    await api("POST", "resources/billPayments", {
      billSourceId: supplies.sourceId,
      vendorSourceId: supplies.vendorSourceId,
      date: "2022-03-01",
      amount: "100.00",
      currencyCode: "USD",
      type: "Bank Transfer",
    });
    const o: Opts = { method: "cash" };
    expect(card("profit-loss", "Total Expenses", o)).toBe(95.24);
    const supp = lastCell(row("profit-loss", "Office Supplies", o))!;
    const rent = lastCell(row("profit-loss", "Office Rent", o))!;
    expect(Math.round((supp + rent) * 100)).toBe(9524);
    expect(supp).toBe(76.19);
  });

  it("keeps a bill without category lines on one Bills line", async () => {
    const v = await vendor();
    await api("POST", "resources/bills", {
      vendorSourceId: v.sourceId,
      bill_number: "OLD-1",
      issue_date: "2022-01-05",
      due_date: "2022-01-05",
      currencyCode: "USD",
      amount: "80.00",
    });
    expect(lastCell(row("profit-loss", "Bills"))).toBe(80);
    expect(tb("Accounts Payable")).toBe(-80);
  });
});

const anyRec = (v: unknown) => v as Record<string, any>;

/**
 * The worksheet's credit story: Beta overpays B1 (2,309.48) by 190.52 on 02-10, the credit pays
 * B2 on 03-10; Alpha gets a 224 credit note on 03-15, refunded 100 on 03-25 and 124 on 03-31.
 */
async function creditScenario() {
  const db = app.db;
  const client = (name: string) =>
    anyRec(createTypedResource(db, "clients", { organization: name, currencyCode: "USD" }));
  const alpha = client("Alpha Co.");
  const beta = client("Beta Ltd.");
  const invoice = (clientSourceId: string, amount: number, date: string) =>
    anyRec(
      createTypedResource(db, "invoices", {
        clientSourceId,
        status: "sent",
        createDate: date,
        dueDate: date,
        currencyCode: "USD",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      }),
    );
  const b1 = invoice(beta.sourceId, 2309.48, "2022-01-20");
  const b2 = invoice(beta.sourceId, 315, "2022-03-05");
  createTypedResource(db, "payments", {
    invoiceSourceId: b1.sourceId,
    amount: 2500,
    date: "2022-02-10",
    type: "Check",
  });
  const applied = anyRec(
    await executeResourceAction(db, "invoices", b2.sourceId, "apply_credit", {}),
  );
  updateTypedResource(db, "payments", applied.payment.sourceId, { date: "2022-03-10" });
  const cn = anyRec(
    createTypedResource(db, "creditNotes", {
      clientSourceId: alpha.sourceId,
      amount: 224,
      date: "2022-03-15",
      currencyCode: "USD",
    }),
  );
  for (const [amount, date] of [
    [100, "2022-03-25"],
    [124, "2022-03-31"],
  ] as const)
    await executeResourceAction(db, "creditNotes", cn.sourceId, "refund_credit", { amount, date });
}

const bsClientCredits = (end: string) =>
  lastCell(
    report("balance-sheet", { end }).rows.find((r) => r.label.startsWith("Client Credits")),
  ) ?? 0;

describe("Credit Balance report follows its date range (bug 1)", () => {
  it("shows nothing for January, when no credit existed yet", async () => {
    await creditScenario();
    const jan = report("credit-balance", { start: "2022-01-01", end: "2022-01-31" });
    expect(card("credit-balance", "Available Credit", { end: "2022-01-31" })).toBe(0);
    expect(jan.rows.filter((r) => r.kind === "line").map((r) => r.label)).toEqual([
      "No client credit in this currency",
    ]);
  });

  it("matches Client Credits on the balance sheet at each month end", async () => {
    await creditScenario();
    for (const end of ["2022-01-31", "2022-02-28", "2022-03-20", "2022-03-31"])
      expect([end, card("credit-balance", "Available Credit", { end })]).toEqual([
        end,
        bsClientCredits(end),
      ]);
    expect(card("credit-balance", "Available Credit", { end: "2022-02-28" })).toBe(190.52);
    expect(card("credit-balance", "Available Credit", { end: "2022-03-25" })).toBe(124);
  });

  it("counts only the activity in the range, from an opening balance", async () => {
    await creditScenario();
    const o = { start: "2022-03-01", end: "2022-03-31" };
    const r = report("credit-balance", o);
    // Opening, issued, from overpayments, applied, refunded, available.
    expect(r.rows.find((x) => x.label === "Beta Ltd.")?.cells).toEqual([
      190.52, 0, 0, 190.52, 0, 0,
    ]);
    expect(r.rows.find((x) => x.label === "Alpha Co.")?.cells).toEqual([0, 224, 0, 0, 224, 0]);
  });
});

describe("Revenue by Client nets credit notes (bug 10)", () => {
  it("equals the P&L's income on both bases", async () => {
    await creditScenario();
    for (const method of ["accrual", "cash"] as const) {
      const o: Opts = { method };
      const total = lastCell(
        report("revenue-by-client", o).rows.find((r) => r.label === "Total Revenue (USD)"),
      );
      expect([method, total]).toEqual([method, card("profit-loss", "Total Income", o)]);
    }
    // Accrual: Alpha only has the 224 credit note, so its revenue is −224.
    expect(lastCell(row("revenue-by-client", "Alpha Co."))).toBe(-224);
  });
});

describe("Bank Reconciliation Summary per account (bug 5)", () => {
  it("lists each account under its own name, deposits positive", () => {
    const db = app.db;
    db.insert(schema.bankConnections)
      .values([
        {
          sourceId: "bank-a",
          institutionName: "Example Bank",
          accountName: "Checking",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "bank-b",
          institutionName: "Sample Credit Union",
          accountName: "Operating",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "bank-c",
          institutionName: "Unused Bank",
          accountName: "Savings",
          currencyCode: "USD",
          rawJson: {},
        },
      ])
      .run();
    // Stored as bank feeds send them: money out positive, money in negative.
    db.insert(schema.bankTransactions)
      .values([
        {
          sourceId: "tx-1",
          bankConnectionSourceId: "bank-b",
          date: "2022-01-01",
          merchant: "Owner deposit",
          amount: "-10000.00",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "tx-2",
          bankConnectionSourceId: "bank-b",
          date: "2022-01-31",
          merchant: "Bank fee",
          amount: "25.00",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          sourceId: "tx-3",
          bankConnectionSourceId: "bank-a",
          date: "2022-01-15",
          merchant: "Card fee",
          amount: "40.00",
          currencyCode: "USD",
          rawJson: {},
        },
        {
          // Outside the range: Unused Bank has no activity in January.
          sourceId: "tx-4",
          bankConnectionSourceId: "bank-c",
          date: "2022-02-15",
          merchant: "Interest",
          amount: "-1.00",
          currencyCode: "USD",
          rawJson: {},
        },
      ])
      .run();
    const r = report("bank-reconciliation-summary", { start: "2022-01-01", end: "2022-01-31" });
    expect(r.subtitle).toContain("2 bank accounts");
    const sections = r.rows.filter((x) => x.kind === "section").map((x) => x.label);
    expect(sections).toEqual(["Example Bank · Checking", "Sample Credit Union · Operating"]);
    const totalB = r.rows.find((x) => x.label === "Total Sample Credit Union · Operating (USD)");
    expect(totalB?.cells.slice(2)).toEqual([0, 9975]);
    const totalA = r.rows.find((x) => x.label === "Total Example Bank · Checking (USD)");
    expect(totalA?.cells.slice(2)).toEqual([0, -40]);
    expect(r.rows.find((x) => x.label === "2022-01-01")?.cells[3]).toBe(10000);
    expect(r.rows.find((x) => x.label === "2022-01-31")?.cells[3]).toBe(-25);
    expect(r.summaryCards?.find((c) => c.label === "Money In")?.value).toBe(10000);
    expect(r.summaryCards?.find((c) => c.label === "Money Out")?.value).toBe(-65);
    // An account with no activity in the range isn't listed (QA round 3).
    expect(sections).not.toContain("Unused Bank · Savings");
  });
});

describe("fiscal year end day (bug 12)", () => {
  async function income(date: string, amount: number) {
    const c = anyRec(createTypedResource(app.db, "clients", { organization: "Alpha Co." }));
    createTypedResource(app.db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: date,
      dueDate: date,
      currencyCode: "USD",
      lines: [{ name: "Work", qty: 1, unitCost: amount }],
    });
  }
  const earnings = (end: string) =>
    lastCell(
      report("balance-sheet", { end }).rows.find((r) =>
        r.label.startsWith("Current Year Earnings"),
      ),
    ) ?? 0;

  it("starts the year the day after a December 30 year end", async () => {
    await api("PUT", "settings/finance", { fiscalYearEnd: "December 30" });
    await income("2022-06-01", 1000);
    await income("2022-12-31", 300);
    // Dec 30 closes the year: its earnings are 1,000. Dec 31 starts a new one: only 300.
    expect(earnings("2022-12-30")).toBe(1000);
    expect(earnings("2022-12-31")).toBe(300);
    const profile = (await app.request("GET", "/api/business-profile")).json;
    expect([profile.fiscalYearStartMonth, profile.fiscalYearStartDay]).toEqual([12, 31]);
  });

  it("the dashboard uses the reports' fiscal year (December 30 year end), monthly columns too", async () => {
    await api("PUT", "settings/finance", { fiscalYearEnd: "December 30" });
    await income("2022-06-01", 1000);
    await income("2022-12-31", 300);
    const fiscal = { month: 12, day: 31 };
    // The reports' default period and the dashboard's current year are the same dates.
    const pl = runReport(app.db, "profit-loss", { currency: "USD" });
    const widgets = (await app.request("GET", "/api/dashboard/widgets")).json.data;
    const current = fiscalPeriod(widgets.today, fiscal);
    expect(widgets.spending.period).toBe(String(current.year));
    expect(pl.period).toEqual({ start: current.start, end: current.end });
    expect(pl.period.start.slice(5)).toBe("12-31");
    expect(pl.period.end.slice(5)).toBe("12-30");
    // Fiscal year 2021 (Dec 31, 2021 – Dec 30, 2022) and 2022 (from Dec 31, 2022) are offered.
    expect(widgets.years).toEqual(expect.arrayContaining(["2021", "2022"]));
    // Twelve monthly columns, Dec 31 counted with January (as the dashboard chart reads them).
    const y2021 = report("profit-loss", fiscalYearDates(2021, fiscal));
    expect(y2021.columns.slice(1, 13).map((c) => c.label)).toEqual([
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ]);
    const totalIncome = (r: typeof y2021) => r.rows.find((x) => x.label === "Total Income")!.cells;
    expect(totalIncome(y2021)[5]).toBe(1000);
    expect(totalIncome(y2021)[12]).toBe(1000);
    const y2022 = report("profit-loss", fiscalYearDates(2022, fiscal));
    expect(totalIncome(y2022)[0]).toBe(300);
    const dash = (await app.request("GET", "/api/dashboard?year=2021")).json;
    expect(dash.year).toBe(2021);
  });

  it("defaults the P&L to the fiscal year, ending on the year end day", async () => {
    await api("PUT", "settings/finance", { fiscalYearEnd: "June 15" });
    const r = runReport(app.db, "profit-loss", { currency: "USD" });
    expect(r.period.start.slice(5)).toBe("06-16");
    expect(r.period.end.slice(5)).toBe("06-15");
  });

  it("refuses a day the month doesn't have", async () => {
    for (const fiscalYearEnd of ["June 31", "February 30", "December 45", "06-31"]) {
      const res = await apiStatus("PUT", "settings/finance", { fiscalYearEnd });
      expect([fiscalYearEnd, res.status]).toEqual([fiscalYearEnd, 400]);
    }
    await api("PUT", "settings/finance", { fiscalYearEnd: "February 29" });
  });
});
