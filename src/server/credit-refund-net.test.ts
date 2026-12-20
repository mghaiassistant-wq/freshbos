// Regression tests for #213, contributed by the issue reporter (GitHub: ApicVir): on the cash
// basis, refunding a taxable sales credit note gives back only the credit's pre-tax amount as
// income. The credit note already reversed its sales tax on its own date, so counting the whole
// refund as income lost the tax twice ($100 + $5 GST credited and refunded gave -$5 income).
// The first test is the issue's reproduction as written; the rest cover mixed tax rates, rounding
// over several partial refunds, and refunding a customer's excess payment (not income at all).
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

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
async function api(method: string, path: string, body: unknown) {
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
const cashIncome = (end: string, start = "2026-11-01") =>
  card(report("profit-loss", end, "cash", start), "Total Income");
const refund = (creditId: string, amount: number, date: string) =>
  api("POST", "resources/creditNotes/" + creditId + "/actions/refund_credit", { amount, date });

/** The whole cycle, the sum of adjacent months, tax and the ledger, all expected to be zero. */
function cycle() {
  return {
    combined: cashIncome(dec),
    sum: cashIncome(nov) + cashIncome(dec, dec),
    tax: card(report("tax-summary", dec, "cash"), "Taxes Billed (Sales)"),
    accrual: card(report("profit-loss", dec), "Total Income"),
    cash: balance(dec, "Cash"),
    credit: balance(dec, "Client Credits"),
    liability: balance(dec, "Sales Taxes Payable"),
    ar: balance(dec, "Accounts Receivable"),
  };
}
const zero = { combined: 0, sum: 0, tax: 0, accrual: 0, cash: 0, credit: 0, liability: 0, ar: 0 };

for (const [rate, split] of [
  [0, false],
  [5, false],
  [5, true],
] as const) {
  it("sale and full return at " + rate + "% split " + split + " (#213, ApicVir)", async () => {
    if (rate) await add("taxes", { name: "GST", amount: "5", recoverable: true });
    const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
    const doc = {
      clientSourceId: client.sourceId,
      currencyCode: "CAD",
      lines: [
        {
          name: "Widget",
          qty: 1,
          unitCost: 100,
          ...(rate ? { taxName1: "GST", taxPercent1: rate } : {}),
        },
      ],
    };
    const inv = await add("invoices", {
      ...doc,
      createDate: "2026-11-01",
      dueDate: nov,
      status: "sent",
    });
    await add("payments", {
      invoiceSourceId: inv.sourceId,
      date: "2026-11-02",
      amount: 100 + rate,
      type: "Bank Transfer",
    });
    expect(card(report("profit-loss", nov, "cash"), "Total Income")).toBe(10000);
    const cn = await add("creditNotes", { ...doc, date: nov, description: "Full return" });
    if (split) {
      await refund(cn.sourceId, 35, nov);
      await refund(cn.sourceId, 70, dec);
    } else await refund(cn.sourceId, 100 + rate, dec);
    const actual = cycle();
    expect(actual, JSON.stringify({ actual, expected: zero })).toEqual(zero);
  });
}

/** A sale with mixed tax rates (GST and PST on one line, GST only on another, one untaxed). */
async function mixedSale() {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  await add("taxes", { name: "PST", amount: "7", recoverable: false });
  const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
  const doc = {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    lines: [
      {
        name: "Widget",
        qty: 1,
        unitCost: 33.33,
        taxName1: "GST",
        taxPercent1: 5,
        taxName2: "PST",
        taxPercent2: 7,
      },
      { name: "Service", qty: 1, unitCost: 41.17, taxName1: "GST", taxPercent1: 5 },
      { name: "Exempt item", qty: 1, unitCost: 10.01 },
    ],
  };
  const inv = await add("invoices", {
    ...doc,
    createDate: "2026-11-01",
    dueDate: nov,
    status: "sent",
  });
  const gross = Number(inv.amount);
  await add("payments", {
    invoiceSourceId: inv.sourceId,
    date: "2026-11-02",
    amount: gross,
    type: "Bank Transfer",
  });
  const cn = await add("creditNotes", { ...doc, date: nov, description: "Full return" });
  return { gross, net: 33.33 + 41.17 + 10.01, credit: cn.sourceId };
}

it("mixed tax rates over three partial refunds give back exactly the credit's net (#213)", async () => {
  const { gross, net, credit } = await mixedSale();
  expect(cashIncome(nov)).toBe(cents(net));
  // Three uneven parts, so each refund's share of the net rounds; the cents must still add up.
  const first = 10.01;
  const second = 33.33;
  const third = Math.round((gross - first - second) * 100) / 100;
  await refund(credit, first, nov);
  await refund(credit, second, dec);
  await refund(credit, third, dec);
  const actual = cycle();
  expect(actual, JSON.stringify({ actual, expected: zero })).toEqual(zero);
});

it("a partial refund gives back its share of the credit's net, and the rest stays credit", async () => {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
  const doc = {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    lines: [{ name: "Widget", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
  };
  const inv = await add("invoices", { ...doc, createDate: "2026-11-01", status: "sent" });
  await add("payments", {
    invoiceSourceId: inv.sourceId,
    date: "2026-11-02",
    amount: 105,
    type: "Bank Transfer",
  });
  const cn = await add("creditNotes", { ...doc, date: nov, description: "Return" });
  await refund(cn.sourceId, 52.5, dec);
  // Half the credit refunded: 50.00 of income given back, 2.50 of its tax was reversed with it.
  expect(cashIncome(dec, dec)).toBe(-5000);
  expect(cashIncome(dec)).toBe(5000);
  expect(cashIncome(nov) + cashIncome(dec, dec)).toBe(cashIncome(dec));
});

it("refunding a customer's excess payment isn't income, even with tax on the invoice", async () => {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
  const inv = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-01",
    status: "sent",
    lines: [{ name: "Widget", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
  });
  await add("payments", {
    invoiceSourceId: inv.sourceId,
    date: "2026-11-02",
    amount: 125,
    type: "Bank Transfer",
  });
  const credits = await api("GET", "resources/creditNotes", undefined);
  const list = (Array.isArray(credits) ? credits : (credits.items ?? credits.rows ?? [])) as Array<{
    sourceId: string;
    creditType?: string | null;
  }>;
  const over = list.find((c) => c.creditType === "overpayment");
  expect(over).toBeTruthy();
  await refund(over!.sourceId, 20, dec);
  expect(cashIncome(nov)).toBe(10000);
  expect(cashIncome(dec, dec)).toBe(0);
  expect(card(report("tax-summary", dec, "cash"), "Taxes Billed (Sales)")).toBe(500);
  expect(balance(dec, "Client Credits")).toBe(0);
  expect(balance(dec, "Cash")).toBe(10500);
});

it("the dashboard's cash chart gives back a refunded credit's net, like the cash P&L", async () => {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
  const doc = {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    lines: [{ name: "Widget", qty: 1, unitCost: 100, taxName1: "GST", taxPercent1: 5 }],
  };
  const inv = await add("invoices", { ...doc, createDate: "2026-11-01", status: "sent" });
  await add("payments", {
    invoiceSourceId: inv.sourceId,
    date: "2026-11-02",
    amount: 105,
    type: "Bank Transfer",
  });
  const cn = await add("creditNotes", { ...doc, date: nov, description: "Full return" });
  await refund(cn.sourceId, 35, nov);
  await refund(cn.sourceId, 70, dec);
  const r = await app.request("GET", "/api/dashboard?year=2026&currency=CAD");
  const months = r.json.profitAndLoss.months as Array<{
    month: string;
    cashCollected: number;
  }>;
  const cash = (ym: string) => cents(months.find((m) => m.month === ym)?.cashCollected);
  expect({ nov: cash("2026-11"), dec: cash("2026-12") }).toEqual({
    nov: cashIncome(nov),
    dec: cashIncome("2026-12-31", dec),
  });
  expect(cash("2026-11") + cash("2026-12")).toBe(0);
});
