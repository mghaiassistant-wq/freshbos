/**
 * Bill payments settle only their own bill (#233). Scenarios from the issue, reported by ApicVir:
 * a payment beyond the bill, a payment in another currency, on a deleted bill or negative is
 * refused with nothing changed; exact, short and split payments still post. Payments stored before
 * the check (overpaid, or in another currency) don't lower other suppliers' Accounts Payable or
 * count as cost or tax: the excess is a Supplier Credit, capped cumulatively over all payments.
 */
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { billPayments } from "../db/schema";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
const day = "2026-11-20";
const end = "2026-11-30";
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
  const res = await app.request(method, "/api/" + path, body);
  if (res.status < 200 || res.status >= 300)
    throw Error(path + " " + res.status + " " + res.json.error);
  return res.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const report = (id: string, method = "accrual", start = "2026-11-01", to = end) =>
  runReport(app.db, id, { currency: "CAD", start, end: to, asOf: to, method });
function cents(n: unknown) {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing report value");
  return Math.round(100 * Number(n)) || 0;
}
const card = (r: ReturnType<typeof report>, label: string) =>
  cents(r.summaryCards?.find((c) => c.label === label)?.value);
function balance(label: string, to = end) {
  return report("trial-balance", "accrual", "2026-11-01", to)
    .rows.filter((r) => r.label.startsWith(label + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}
function check(actual: unknown, expected: unknown) {
  expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
}
async function bill(name: string) {
  const v = await add("billVendors", { name, currencyCode: "CAD" });
  const b = await add("bills", {
    vendorSourceId: v.sourceId,
    title: name,
    bill_number: name,
    issue_date: day,
    due_date: end,
    currency: "CAD",
    currencyCode: "CAD",
    status: "unpaid",
    subtotal: "100.00",
    tax: "0.00",
    amount: "100.00",
    category: "Supplies",
  });
  return {
    billSourceId: b.sourceId,
    vendorSourceId: v.sourceId,
    currencyCode: "CAD",
    date: day,
    type: "Check",
  };
}
function state() {
  const tb = report("trial-balance");
  const total = report("accounts-payable-aging").rows.find(
    (r) => r.label === "Total Accounts Payable (CAD)",
  );
  return {
    ap: -balance("Accounts Payable") || 0,
    aged: cents(total?.cells[5]),
    cash: balance("Cash"),
    cost: card(report("profit-loss", "cash"), "Total Expenses"),
    difference: card(tb, "Total Debits") - card(tb, "Total Credits"),
  };
}

for (const kind of [
  "short",
  "exact",
  "extra",
  "second",
  "two vendors",
  "USD",
  "deleted",
  "negative",
]) {
  it("bill payment " + kind, async () => {
    const v = await bill("VendorOne");
    if (kind === "two vendors") await bill("VendorTwo");
    if (kind === "deleted") await api("DELETE", "resources/bills/" + v.billSourceId);
    if (kind === "second") await add("billPayments", { ...v, amount: 100 });
    const before = state();
    const amount =
      kind === "short"
        ? 99.99
        : kind === "second"
          ? 0.01
          : kind === "negative"
            ? -0.01
            : kind === "two vendors"
              ? 110
              : kind === "extra"
                ? 100.01
                : 100;
    const res = await app.request("POST", "/api/resources/billPayments", {
      ...v,
      currencyCode: kind === "USD" ? "USD" : "CAD",
      amount,
    });
    const posted = res.status >= 200 && res.status < 300;
    if (kind === "short" || kind === "exact") {
      const n = cents(amount);
      check(
        { posted, ...state() },
        { posted: true, ap: 10000 - n, aged: 10000 - n, cash: -n, cost: n, difference: 0 },
      );
    } else {
      // Freshbos refuses what the bill can't take, and nothing changes.
      expect([400, 404, 409, 422]).toContain(res.status);
      check({ posted, ...state() }, { posted: false, ...before });
    }
  });
}

it("says how much the bill still owes when a payment is too large", async () => {
  const v = await bill("VendorOne");
  await add("billPayments", { ...v, amount: 60 });
  const res = await app.request("POST", "/api/resources/billPayments", { ...v, amount: 40.01 });
  expect(res.status).toBe(409);
  expect(res.json.error).toMatch(/more than the 40\.00 CAD this bill still owes/);
  const paid = await app.request("POST", "/api/resources/billPayments", { ...v, amount: 40 });
  expect(paid.status).toBe(201);
  expect((await api("GET", "resources/bills/" + v.billSourceId)).status).toBe("paid");
});

it("refuses another vendor, and takes the vendor and currency from the bill when not sent", async () => {
  const v = await bill("VendorOne");
  const other = await bill("VendorTwo");
  const wrong = await app.request("POST", "/api/resources/billPayments", {
    ...v,
    vendorSourceId: other.vendorSourceId,
    amount: 10,
  });
  expect(wrong.status).toBe(400);
  const p = await add("billPayments", { billSourceId: v.billSourceId, amount: 10, date: day });
  expect(p.vendorSourceId).toBe(v.vendorSourceId);
  expect(p.currencyCode).toBe("CAD");
});

it("a deleted payment reopens the bill for the amount it paid", async () => {
  const v = await bill("VendorOne");
  const p = await add("billPayments", { ...v, amount: 100 });
  await api("DELETE", "resources/billPayments/" + p.sourceId);
  await add("billPayments", { ...v, amount: 100 });
  check(state(), { ap: 0, aged: 0, cash: -10000, cost: 10000, difference: 0 });
});

async function gstBill() {
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  const vendorSourceId = (await add("billVendors", { name: "Vendor", currencyCode: "CAD" }))
    .sourceId;
  const b = await add("bills", {
    vendorSourceId,
    title: "Vendor",
    bill_number: "V",
    issue_date: day,
    due_date: day,
    currency: "CAD",
    currencyCode: "CAD",
    status: "unpaid",
    subtotal: "100.00",
    tax: "5.00",
    amount: "105.00",
    taxName: "GST",
    category: "Supplies",
  });
  return { billSourceId: b.sourceId, vendorSourceId, currencyCode: "CAD", type: "Check" };
}
function taxState(start = "2026-11-01", to = end) {
  return {
    ap: -balance("Accounts Payable", to) || 0,
    cash: balance("Cash", to),
    cost: card(report("profit-loss", "cash", start, to), "Total Expenses"),
    tax: card(report("tax-summary", "cash", start, to), "Taxes Paid (Expenses)"),
    accrued: card(report("tax-summary", "accrual", start, to), "Taxes Paid (Expenses)"),
    posted: balance("Sales Taxes Payable", to),
  };
}

for (const split of [false, true])
  for (const extra of [false, true]) {
    it("recoverable GST, split " + split + " excess " + extra, async () => {
      const body = await gstBill();
      if (split) await add("billPayments", { ...body, date: day, amount: 42 });
      const before = taxState();
      const res = await app.request("POST", "/api/resources/billPayments", {
        ...body,
        date: end,
        amount: (split ? 63 : 105) + (extra ? 10.5 : 0),
      });
      if (extra) {
        expect(res.status).toBe(409);
        check(taxState(), before);
      } else {
        expect(res.status).toBe(201);
        check(taxState(), {
          ap: 0,
          cash: -10500,
          cost: 10000,
          tax: 500,
          accrued: 500,
          posted: 500,
        });
      }
    });
  }

/** A payment stored before #233's checks, written straight to the table. */
function storedPayment(p: {
  sourceId: string;
  billSourceId: string;
  vendorSourceId: string;
  amount: string;
  date: string;
  currencyCode?: string;
}) {
  app.db
    .insert(billPayments)
    .values({
      ...p,
      currencyCode: p.currencyCode ?? "CAD",
      type: "Check",
      visibilityState: 0,
      rawJson: {},
    })
    .run();
}

it("a stored overpayment is a supplier credit, not less owed to another supplier or more cost", async () => {
  const v = await bill("VendorOne");
  await bill("VendorTwo");
  storedPayment({ sourceId: "9001", ...v, amount: "110.00", date: day });
  check(state(), { ap: 10000, aged: 10000, cash: -11000, cost: 10000, difference: 0 });
  expect(balance("Supplier Credits")).toBe(1000);
});

it("a stored payment in another currency doesn't settle the bill", async () => {
  const v = await bill("VendorOne");
  storedPayment({ sourceId: "9001", ...v, amount: "100.00", date: day, currencyCode: "USD" });
  const s = state();
  expect({ ap: s.ap, aged: s.aged, cost: s.cost, difference: s.difference }).toEqual({
    ap: 10000,
    aged: 10000,
    cost: 0,
    difference: 0,
  });
});

it("stored split overpayments count the bill's cost and tax once over all periods", async () => {
  const body = await gstBill();
  const v = { billSourceId: body.billSourceId, vendorSourceId: body.vendorSourceId };
  storedPayment({ sourceId: "9001", ...v, amount: "42.00", date: day });
  storedPayment({ sourceId: "9002", ...v, amount: "73.50", date: "2026-12-05" });
  const nov = taxState("2026-11-01", end);
  const dec = taxState("2026-12-01", "2026-12-31");
  const both = taxState("2026-11-01", "2026-12-31");
  // 42 of 105 in November: 40 cost and 2 tax. December finishes the bill: 60 and 3; 10.50 is excess.
  expect([nov.cost, nov.tax]).toEqual([4000, 200]);
  expect([dec.cost, dec.tax]).toEqual([6000, 300]);
  expect([both.cost, both.tax, both.ap, both.cash]).toEqual([10000, 500, 0, -11550]);
  expect(balance("Supplier Credits", "2026-12-31")).toBe(1050);
});
