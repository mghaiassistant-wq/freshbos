/**
 * Report fixes from the third accounting QA round (v0.5.2), on its hand-worked Q2 2022 quarter:
 * the Credit Balance report equals Client Credits on the balance sheet at every cutoff, the cash
 * P&L splits a bill's payments over its categories to the cent, Revenue by Client totals the
 * P&L's income, and the cash Sales Tax Summary gives back a partly refunded credit note's tax in
 * the refunded share. Also: a credit can't be refunded or applied before its date, and a credit
 * note's date can be corrected.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "./reports";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
async function apiStatus(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  return { status, error: String(json.error ?? "") };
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
  await api("POST", "resources/taxes", { name: "PST", amount: "7", recoverable: false });
});
afterEach(() => {
  app.close();
});

type Opts = { start?: string; end?: string; method?: "accrual" | "cash" };
function report(kind: string, o: Opts = {}) {
  const end = o.end ?? "2022-06-30";
  return runReport(app.db, kind, {
    method: o.method ?? "accrual",
    currency: "USD",
    start: o.start ?? "2022-04-01",
    end,
    asOf: end,
  });
}
const lastCell = (r: { cells: Array<string | number> } | undefined) =>
  r ? Number(r.cells[r.cells.length - 1]) : undefined;
const row = (kind: string, label: string, o: Opts = {}) =>
  report(kind, o).rows.find((r) => r.label === label);
function card(kind: string, label: string, o: Opts = {}) {
  const value = report(kind, o).summaryCards?.find((c) => c.label === label)?.value;
  if (value === undefined) throw Error("No card for " + label);
  return Number(value);
}

type Rec = Record<string, any>;

/**
 * The worksheet's quarter (all USD; GST 5% recoverable, PST 7% not):
 * - Delta: I1 1,000 + GST (04-05), paid 1,050 on 04-20. Credit note 06-10: 100 + GST + PST = 112,
 *   refunded 50 on 06-20.
 * - Echo: I2 800 + GST + PST = 896 (04-10), paid 1,000 on 05-10: a 104 overpayment credit, applied
 *   to I3 (300 + GST = 315, 05-01) on 05-20; I3 also paid 100 on 06-15, so 111 is still owed.
 * - Bill RENT (04-01): Rent 1,000 + Office Supplies 200 + GST 10 = 1,210, paid 400 + 810.
 * - Bill ADS (06-01): Advertising 300 + GST 15 = 315, paid 115.
 * - Expenses: 56 tax included (GST + PST) Office Supplies, Software 200, Bank Fees 25.
 * - Other income 12.34.
 */
async function quarter() {
  const delta: Rec = await api("POST", "resources/clients", {
    organization: "Delta Co.",
    currencyCode: "USD",
  });
  const echo: Rec = await api("POST", "resources/clients", {
    organization: "Echo Co.",
    currencyCode: "USD",
  });
  const invoice = (clientSourceId: string, date: string, line: Rec) =>
    api("POST", "resources/invoices", {
      clientSourceId,
      createDate: date,
      dueDate: date,
      status: "sent",
      currencyCode: "USD",
      lines: [{ name: "Work", qty: 1, ...line }],
    }) as Promise<Rec>;
  const pay = (invoiceSourceId: string, amount: string, date: string) =>
    api("POST", "resources/payments", {
      invoiceSourceId,
      amount,
      date,
      type: "Check",
      currencyCode: "USD",
    });
  const i1 = await invoice(delta.sourceId, "2022-04-05", {
    unitCost: 1000,
    taxName1: "GST",
    taxPercent1: 5,
  });
  const i2 = await invoice(echo.sourceId, "2022-04-10", {
    unitCost: 800,
    taxName1: "GST",
    taxPercent1: 5,
    taxName2: "PST",
    taxPercent2: 7,
  });
  const i3 = await invoice(echo.sourceId, "2022-05-01", {
    unitCost: 300,
    taxName1: "GST",
    taxPercent1: 5,
  });
  await pay(i1.sourceId, "1050.00", "2022-04-20");
  await pay(i2.sourceId, "1000.00", "2022-05-10");
  await api("POST", `resources/invoices/${i3.sourceId}/actions/apply_credit`, {
    date: "2022-05-20",
  });
  await pay(i3.sourceId, "100.00", "2022-06-15");
  const cn: Rec = await api("POST", "resources/creditNotes", {
    clientSourceId: delta.sourceId,
    currencyCode: "USD",
    date: "2022-06-10",
    description: "Service credit",
    lines: [
      {
        name: "Credit",
        qty: 1,
        unitCost: 100,
        taxName1: "GST",
        taxPercent1: 5,
        taxName2: "PST",
        taxPercent2: 7,
      },
    ],
  });
  await api("POST", `resources/creditNotes/${cn.sourceId}/actions/refund_credit`, {
    amount: "50.00",
    date: "2022-06-20",
  });

  const landlord: Rec = await api("POST", "resources/billVendors", {
    name: "Example Landlord",
    currencyCode: "USD",
  });
  const media: Rec = await api("POST", "resources/billVendors", {
    name: "Example Media",
    currencyCode: "USD",
  });
  const rent: Rec = await api("POST", "resources/bills", {
    vendorSourceId: landlord.sourceId,
    bill_number: "RENT-Q2",
    issue_date: "2022-04-01",
    due_date: "2022-04-30",
    currencyCode: "USD",
    lines: [
      { category: "Rent", description: "Rent", amount: "1000.00" },
      { category: "Office Supplies", description: "Supplies", amount: "200.00", taxName: "GST" },
    ],
  });
  const ads: Rec = await api("POST", "resources/bills", {
    vendorSourceId: media.sourceId,
    bill_number: "ADS-Q2",
    issue_date: "2022-06-01",
    due_date: "2022-07-01",
    currencyCode: "USD",
    lines: [{ category: "Advertising", description: "Ads", amount: "300.00", taxName: "GST" }],
  });
  const payBill = (b: Rec, amount: string, date: string) =>
    api("POST", "resources/billPayments", {
      billSourceId: b.sourceId,
      vendorSourceId: b.vendorSourceId,
      date,
      amount,
      currencyCode: "USD",
      type: "Bank Transfer",
    });
  await payBill(rent, "400.00", "2022-04-15");
  await payBill(rent, "810.00", "2022-05-05");
  await payBill(ads, "115.00", "2022-06-10");

  const categories = (await api("GET", "resources/expenseCategories")) as Rec[];
  const category = async (name: string) =>
    categories.find((c) => c.category === name)?.sourceId ??
    ((await api("POST", "resources/expenseCategories", { category: name })) as Rec).sourceId;
  const expense = async (date: string, amount: string, name: string, extra: Rec = {}) =>
    api("POST", "resources/expenses", {
      vendor: "Example Shop",
      currencyCode: "USD",
      date,
      amount,
      categorySourceId: await category(name),
      ...extra,
    });
  await expense("2022-04-12", "56.00", "Office Supplies", {
    taxName1: "GST",
    taxPercent1: "5",
    taxAmount1: "2.50",
    taxName2: "PST",
    taxPercent2: "7",
    taxAmount2: "3.50",
    taxInclusive: true,
  });
  await expense("2022-05-12", "200.00", "Software");
  await expense("2022-06-30", "25.00", "Bank Fees");
  await api("POST", "resources/otherIncomes", {
    source: "Example Bank",
    date: "2022-06-25",
    currencyCode: "USD",
    amount: "12.34",
    categoryName: "General Income",
  });
  return { delta, echo, i3, cn };
}

describe("the Q2 2022 worksheet", () => {
  it("matches the hand-worked P&L on both bases", async () => {
    await quarter();
    expect(card("profit-loss", "Total Income")).toBe(2012.34);
    expect(card("profit-loss", "Total Expenses")).toBe(1778.5);
    const cash: Opts = { method: "cash" };
    expect(card("profit-loss", "Total Income", cash)).toBe(1961.99);
    expect(card("profit-loss", "Total Expenses", cash)).toBe(1588.02);
  });

  it("puts each bill line's cost on the cash P&L to the cent when the bill is paid in full", async () => {
    await quarter();
    const cash: Opts = { method: "cash" };
    // Paid 400 + 810: Rent was 1,000.01 and Office Supplies 253.49 before (bug 5).
    expect(lastCell(row("profit-loss", "Rent", cash))).toBe(1000);
    expect(lastCell(row("profit-loss", "Office Supplies", cash))).toBe(253.5);
    // Each month still adds up to the payment's own share.
    const april = { ...cash, start: "2022-04-01", end: "2022-04-30" };
    const rentApril = lastCell(row("profit-loss", "Rent", april))!;
    const suppliesApril = lastCell(row("profit-loss", "Office Supplies", april))! - 53.5;
    // 400 × 1,200/1,210 = 396.69 of cost in April.
    expect(Math.round((rentApril + suppliesApril) * 100)).toBe(39669);
  });

  it("Credit Balance equals Client Credits on the balance sheet at every cutoff", async () => {
    await quarter();
    const bsCredits = (end: string) =>
      lastCell(
        report("balance-sheet", { end }).rows.find((r) => r.label.startsWith("Client Credits")),
      ) ?? 0;
    const expected: Record<string, number> = {
      "2022-04-30": 0,
      "2022-05-15": 104,
      "2022-05-31": 0,
      "2022-06-30": 62,
      "2022-03-31": 0,
    };
    for (const [end, credits] of Object.entries(expected)) {
      const available = card("credit-balance", "Available Credit", { start: "2022-04-01", end });
      expect([end, available, bsCredits(end)]).toEqual([end, credits, credits]);
    }
    // Delta's credit note (06-10) doesn't exist in April: no "Opening Credit" for it.
    const april = report("credit-balance", { start: "2022-04-01", end: "2022-04-30" });
    expect(april.rows.some((r) => r.label === "Delta Co.")).toBe(false);
    // In June: issued 112, refunded 50, 62 left.
    const june = report("credit-balance", { start: "2022-06-01", end: "2022-06-30" });
    expect(june.rows.find((r) => r.label === "Delta Co.")?.cells).toEqual([0, 112, 0, 0, 50, 62]);
  });

  it("Revenue by Client totals the P&L's income, other income on its own row", async () => {
    await quarter();
    for (const method of ["accrual", "cash"] as const) {
      const o: Opts = { method };
      const r = report("revenue-by-client", o);
      expect([method, lastCell(r.rows.find((x) => x.kind === "total"))]).toEqual([
        method,
        card("profit-loss", "Total Income", o),
      ]);
      expect(lastCell(r.rows.find((x) => x.label.startsWith("Other Income")))).toBe(12.34);
      expect(r.footnotes?.some((f) => f.startsWith("Other Income"))).toBe(true);
    }
    expect(lastCell(row("revenue-by-client", "Delta Co."))).toBe(900);
    expect(lastCell(row("revenue-by-client", "Echo Co."))).toBe(1100);
  });

  it("cash Sales Tax Summary gives back the refunded share of a credit note's tax", async () => {
    await quarter();
    const tax = (name: string, method: "accrual" | "cash") =>
      report("tax-summary", { method }).rows.find((r) => r.label.startsWith(name));
    // Accrual: GST billed 50 + 40 + 15 − 5 = 100; PST 56 − 7 = 49.
    expect(tax("GST", "accrual")?.cells).toContain(100);
    expect(tax("PST", "accrual")?.cells).toContain(49);
    // Cash: GST 50 + 40 + 204 × 15/315 (9.71), less 50/112 of the credit's 5 (2.23) = 97.48.
    // PST 56, less 50/112 of 7 (3.13) = 52.87. The cash P&L gives back 44.64 of income likewise.
    expect(tax("GST", "cash")?.cells).toContain(97.48);
    expect(tax("PST", "cash")?.cells).toContain(52.87);
  });
});

describe("credits are used on or after their date", () => {
  it("refuses a refund dated before the credit note", async () => {
    const { cn } = await quarter();
    const r = await apiStatus(
      "POST",
      `resources/creditNotes/${cn.sourceId}/actions/refund_credit`,
      {
        amount: "1.00",
        date: "2022-06-01",
      },
    );
    expect(r.status).toBe(400);
    expect(r.error).toContain("dated 2022-06-10");
  });

  it("refuses applying a credit to an invoice before the credit's date", async () => {
    const { delta, cn } = await quarter();
    const inv: Rec = await api("POST", "resources/invoices", {
      clientSourceId: delta.sourceId,
      createDate: "2022-06-01",
      dueDate: "2022-06-01",
      status: "sent",
      currencyCode: "USD",
      lines: [{ name: "Work", qty: 1, unitCost: 20 }],
    });
    const r = await apiStatus("POST", `resources/invoices/${inv.sourceId}/actions/apply_credit`, {
      creditNoteSourceId: cn.sourceId,
      date: "2022-06-05",
    });
    expect(r.status).toBe(400);
    const ok = await apiStatus("POST", `resources/invoices/${inv.sourceId}/actions/apply_credit`, {
      creditNoteSourceId: cn.sourceId,
      date: "2022-06-12",
    });
    expect(ok.status).toBe(200);
  });
});

describe("editing a credit note", () => {
  async function note() {
    const client: Rec = await api("POST", "resources/clients", {
      organization: "Delta Co.",
      currencyCode: "USD",
    });
    const cn: Rec = await api("POST", "resources/creditNotes", {
      clientSourceId: client.sourceId,
      currencyCode: "USD",
      date: "2022-06-18",
      lines: [{ name: "Credit", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
    });
    return { client, cn };
  }

  it("changes the date and the lines", async () => {
    const { cn } = await note();
    const updated: Rec = await api("PUT", `resources/creditNotes/${cn.sourceId}`, {
      date: "2022-06-10",
      lines: [{ name: "Credit", qty: 2, unitCost: 50, taxName1: "GST", taxPercent1: 5 }],
    });
    expect(String(updated.date).slice(0, 10)).toBe("2022-06-10");
    expect(Number(updated.amount)).toBe(105);
    // The accrual P&L moves it with the date.
    const june10 = { start: "2022-06-10", end: "2022-06-10" };
    expect(card("profit-loss", "Total Income", june10)).toBe(-100);
  });

  it("refuses a date after the credit was first used", async () => {
    const { cn } = await note();
    await api("POST", `resources/creditNotes/${cn.sourceId}/actions/refund_credit`, {
      amount: "10.00",
      date: "2022-06-20",
    });
    const late = await apiStatus("PUT", `resources/creditNotes/${cn.sourceId}`, {
      date: "2022-06-25",
    });
    expect(late.status).toBe(409);
    expect(late.error).toContain("2022-06-20");
    expect(
      (await apiStatus("PUT", `resources/creditNotes/${cn.sourceId}`, { date: "2022-06-19" }))
        .status,
    ).toBe(200);
  });

  it("refuses a change of client or currency instead of ignoring it", async () => {
    const { cn } = await note();
    const other: Rec = await api("POST", "resources/clients", {
      organization: "Echo Co.",
      currencyCode: "USD",
    });
    const r = await apiStatus("PUT", `resources/creditNotes/${cn.sourceId}`, {
      clientSourceId: other.sourceId,
    });
    expect(r.status).toBe(400);
    const c = await apiStatus("PUT", `resources/creditNotes/${cn.sourceId}`, {
      currencyCode: "EUR",
    });
    expect(c.status).toBe(400);
  });

  it("can't move a credit note into a locked period", async () => {
    const { cn } = await note();
    await api("PUT", "settings/accounting", { financialLockDate: "2022-05-31" });
    const r = await apiStatus("PUT", `resources/creditNotes/${cn.sourceId}`, {
      date: "2022-05-20",
    });
    expect(r.status).toBe(409);
  });
});
