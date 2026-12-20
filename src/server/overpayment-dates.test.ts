// Regression tests for #212, contributed by the issue reporter (GitHub: ApicVir): a later
// overpayment must not rewrite an earlier date's receivables, client credits or aging. Each
// payment's excess moves from Accounts Receivable to Client Credits on that payment's own date,
// and Accounts Aging as of a date counts only the payments made by then, so it equals AR.
// The first block is the issue's reproduction as written; the rest cover an exact payment, a
// one-cent excess, and a later refund or credit application leaving earlier snapshots alone.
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

function view(end: string) {
  return {
    cash: balance(end, "Cash"),
    ar: balance(end, "Accounts Receivable"),
    credit: 0 - balance(end, "Client Credits"),
    aging: card(report("accounts-aging", end), "Total Outstanding"),
    assets: card(report("balance-sheet", end), "Total Assets"),
    liabilities: card(report("balance-sheet", end), "Total Liabilities"),
  };
}
/** The expected figures after `paidCents` of receipts on a 100.00 invoice. */
const at = (paidCents: number) => {
  const ar = Math.max(10000 - paidCents, 0),
    credit = Math.max(paidCents - 10000, 0);
  return { cash: paidCents, ar, credit, aging: ar, assets: paidCents + ar, liabilities: credit };
};
async function invoice() {
  const client = await add("clients", { organization: "Example Buyer", currencyCode: "CAD" });
  const inv = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-11-01",
    dueDate: nov,
    status: "sent",
    lines: [{ name: "Work", qty: 1, unitCost: 100 }],
  });
  const pay = (amount: number, date: string) =>
    add("payments", { invoiceSourceId: inv.sourceId, date, amount, type: "Bank Transfer" });
  return { inv, client, pay };
}
const overpaymentCredit = async () => {
  const data = await api("GET", "resources/creditNotes");
  const list = (Array.isArray(data) ? data : (data.items ?? data.rows ?? [])) as Array<{
    sourceId: string;
    creditType?: string | null;
  }>;
  return list.find((c) => c.creditType === "overpayment")!;
};

for (const [first, second, reverse] of [
  [60, 40, false],
  [60, 60, false],
  [110, 20, false],
  [110, 20, true],
  [100, 0.01, false],
  [100, 0.01, true],
  [99.99, 0.01, false],
  [99.99, 0.01, true],
] as const) {
  it(`November ${first} December ${second} reverse ${reverse} (#212, ApicVir)`, async () => {
    const { pay } = await invoice();
    const firstCents = Math.round(first * 100),
      secondCents = Math.round(second * 100);
    if (reverse) {
      await pay(second, dec);
      await pay(first, nov);
    } else {
      await pay(first, nov);
      await api("PUT", "settings/accounting", { financialLockDate: nov });
      expect(view(nov)).toEqual(at(firstCents));
      await pay(second, dec);
    }
    const actual = { nov: view(nov), dec: view(dec) };
    const expected = { nov: at(firstCents), dec: at(firstCents + secondCents) };
    expect(actual, JSON.stringify({ actual, expected })).toEqual(expected);
  });
}

it("a later refund of the credit leaves the earlier snapshots alone", async () => {
  const { pay } = await invoice();
  await pay(110, nov);
  await pay(20, dec);
  const before = { nov: view(nov), dec: view(dec) };
  const cn = await overpaymentCredit();
  await api("POST", "resources/creditNotes/" + cn.sourceId + "/actions/refund_credit", {
    amount: 30,
    date: "2026-12-15",
  });
  expect({ nov: view(nov), dec: view(dec) }).toEqual(before);
  expect(view("2026-12-31")).toEqual(at(10000));
});

it("a later credit application leaves the earlier snapshots alone", async () => {
  const { pay, client } = await invoice();
  await pay(110, nov);
  await pay(20, dec);
  const before = { nov: view(nov), dec: view(dec) };
  const other = await add("invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "CAD",
    createDate: "2026-12-10",
    status: "sent",
    lines: [{ name: "More work", qty: 1, unitCost: 30 }],
  });
  const cn = await overpaymentCredit();
  await add("payments", {
    invoiceSourceId: other.sourceId,
    creditNoteSourceId: cn.sourceId,
    date: "2026-12-15",
    amount: 30,
    type: "Credit",
  });
  expect({ nov: view(nov), dec: view(dec) }).toEqual(before);
  const end = view("2026-12-31");
  expect({ ar: end.ar, credit: end.credit, aging: end.aging, cash: end.cash }).toEqual({
    ar: 0,
    credit: 0,
    aging: 0,
    cash: 13000,
  });
});

it("deleting the later payment brings the credit back to the earlier excess", async () => {
  const { pay } = await invoice();
  await pay(110, nov);
  const later = await pay(20, dec);
  await api("DELETE", "resources/payments/" + later.sourceId);
  expect({ nov: view(nov), dec: view(dec) }).toEqual({ nov: at(11000), dec: at(11000) });
});
