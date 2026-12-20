/**
 * Stored bill payments that pay no bill (#257). Regression test contributed by ApicVir with the
 * issue: payments saved by older versions with no bill, a bill that doesn't exist, or another
 * vendor's bill. None of them may discharge either supplier's debt: the trial balance, Accounts
 * Payable Aging, the bills' balances and the cash basis agree. The cash that left is a Supplier
 * Credit, listed under Bills → Payments to review until it is linked to the right bill or kept.
 */
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { billPayments, bills } from "../db/schema";
import { eq } from "drizzle-orm";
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
function owed(vendor: string) {
  return cents(report("accounts-payable-aging").rows.find((r) => r.label === vendor)?.cells[5]);
}

/** A $10 payment as v0.4.0 stored it via POST /api/resources/billPayments. */
function previous(billSourceId: string | null, vendorSourceId: string) {
  return {
    id: 1,
    sourceId: "1",
    billSourceId,
    vendorSourceId,
    amount: "10.00",
    currencyCode: "CAD",
    date: day,
    type: "Check",
    note: null,
    visibilityState: 0,
    rawJson: {
      id: 1,
      billid: billSourceId,
      vendorid: vendorSourceId,
      amount: { amount: "10.00", code: "CAD" },
      date: day,
      type: "Check",
      note: null,
      vis_state: 0,
    },
  };
}
const stored = {
  unknown: previous("999999", "2"),
  missing: previous(null, "2"),
  mismatch: previous("1", "2"),
  correct: previous("1", "1"),
} as const;

for (const kind of ["unknown", "missing", "mismatch", "correct"] as const) {
  it("stored supplier payment, " + kind, async () => {
    const one = await bill("Orchid");
    const two = await bill("Pine");
    expect([one.billSourceId, one.vendorSourceId, two.billSourceId, two.vendorSourceId]).toEqual([
      "1",
      "1",
      "2",
      "2",
    ]);
    const before = state();
    expect(before.ap).toBe(20000);
    expect(before.aged).toBe(20000);
    app.db.insert(billPayments).values(stored[kind]).run();
    const actual = state();
    const first = owed("Orchid");
    const second = owed("Pine");
    if (kind === "correct") {
      check(
        { ...actual, first, second },
        {
          ap: 19000,
          aged: 19000,
          cash: -1000,
          cost: 1000,
          first: 9000,
          second: 10000,
          difference: 0,
        },
      );
    } else {
      // A row with no matching bill and supplier must not discharge either vendor's debt. The
      // cash left once, and is a Supplier Credit (refundable) with no cost on the cash basis.
      check(
        { ...actual, first, second, credit: balance("Supplier Credits") },
        {
          ap: 20000,
          aged: 20000,
          cash: -1000,
          cost: 0,
          first: 10000,
          second: 10000,
          difference: 0,
          credit: 1000,
        },
      );
    }
  });
}

const list = async () =>
  (await api("GET", "resources/billPayments")) as Array<{
    sourceId: string;
    needsReview: boolean;
    reviewProblem: string | null;
    reviewReason: string | null;
  }>;
const act = (id: string, action: string, body: unknown = {}) =>
  app.request("POST", `/api/resources/billPayments/${id}/actions/${action}`, body);

it("lists a payment that pays no bill for review, with the reason", async () => {
  await bill("Orchid");
  await bill("Pine");
  app.db.insert(billPayments).values(stored.mismatch).run();
  const [p] = await list();
  expect(p).toMatchObject({
    sourceId: "1",
    needsReview: true,
    reviewProblem: "other-vendor",
    reviewReason: "It is to another vendor than its bill's.",
  });
});

it("links a payment under review to the bill the person picks", async () => {
  await bill("Orchid");
  const pine = await bill("Pine");
  app.db.insert(billPayments).values(stored.mismatch).run();
  // No bill, or one that does not exist, is refused as for a new payment.
  expect((await act("1", "link_bill", {})).status).toBe(400);
  expect((await act("1", "link_bill", { billSourceId: "999999" })).status).toBe(404);
  const res = await act("1", "link_bill", { billSourceId: pine.billSourceId });
  expect(res.status).toBe(200);
  expect((await list())[0]).toMatchObject({ needsReview: false, reviewProblem: null });
  check(
    { ...state(), first: owed("Orchid"), second: owed("Pine") },
    { ap: 19000, aged: 19000, cash: -1000, cost: 1000, first: 10000, second: 9000, difference: 0 },
  );
  expect(balance("Supplier Credits")).toBe(0);
  const b = app.db.select().from(bills).where(eq(bills.sourceId, pine.billSourceId)).get();
  expect([b?.paidAmount, b?.outstandingAmount, b?.status]).toEqual(["10.00", "90.00", "partial"]);
  const p = app.db.select().from(billPayments).where(eq(billPayments.sourceId, "1")).get();
  expect([p?.billSourceId, p?.vendorSourceId]).toEqual(["2", "2"]);
});

it("keeps a payment under review as a supplier credit", async () => {
  await bill("Orchid");
  app.db.insert(billPayments).values(stored.missing).run();
  expect((await act("1", "keep_supplier_credit")).status).toBe(200);
  expect((await list())[0]).toMatchObject({ needsReview: false });
  // Still a Supplier Credit in the books, not a payment on any bill.
  check(state(), { ap: 10000, aged: 10000, cash: -1000, cost: 0, difference: 0 });
  expect(balance("Supplier Credits")).toBe(1000);
});

it("refuses to review a payment that pays its bill", async () => {
  const orchid = await bill("Orchid");
  await add("billPayments", { ...orchid, amount: "10.00" });
  expect((await act("1", "keep_supplier_credit")).status).toBe(409);
  expect((await list())[0]).toMatchObject({ needsReview: false });
});
