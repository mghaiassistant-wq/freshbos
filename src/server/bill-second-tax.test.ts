/**
 * A second tax on a bill line (#310), as FreshBooks bill lines carry (`tax_name1` … `tax_name2`).
 * Numbers are worked out by hand in the comments. Taxes: GST 5% (recoverable), PST 7% (not
 * recoverable: part of the cost) and QST 9.975% (recoverable, compound: charged on the line plus
 * the primary tax, the rule invoice lines use).
 */
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { appEvents, bills } from "../db/schema";
import { importDomainRecord } from "../importers";
import { billTaxes } from "./repositories/bill-tax";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const cents = (n: unknown) => {
  if (n == null || !Number.isFinite(Number(n))) throw Error("Missing report value");
  return Math.round(Number(n) * 100) || 0;
};
const report = (id: string, start: string, end: string, method = "accrual") =>
  runReport(app.db, id, { currency: "CAD", start, end, asOf: end, method });
const taxesPaid = (start: string, end: string, method = "accrual") =>
  cents(
    report("tax-summary", start, end, method).summaryCards?.find(
      (c) => c.label === "Taxes Paid (Expenses)",
    )?.value,
  );
/** Trial balance debit less credit, in cents, for accounts whose label starts with `name (`. */
function balance(name: string, end = "2026-12-31") {
  return report("trial-balance", "2026-01-01", end)
    .rows.filter((r) => r.label.startsWith(name + " ("))
    .reduce((n, r) => n + cents(r.cells[1]) - cents(r.cells[2]), 0);
}
const storedBill = (sourceId: string) =>
  app.db
    .select()
    .from(bills)
    .all()
    .find((b) => b.sourceId === sourceId)!;
const rawLines = (sourceId: string) =>
  (storedBill(sourceId).rawJson as { lines: Array<Record<string, unknown>> }).lines;

let vendorSourceId = "";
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
      province: "Quebec",
      timezone: "America/Toronto",
      locale: "en-CA",
    },
    owner: TEST_OWNER,
  });
  await add("taxes", { name: "GST", amount: "5", recoverable: true });
  await add("taxes", { name: "PST", amount: "7", recoverable: false });
  await add("taxes", { name: "QST", amount: "9.975", recoverable: true, compound: true });
  vendorSourceId = (await add("billVendors", { name: "Acme Inc.", currencyCode: "CAD" })).sourceId;
});
afterEach(() => app.close());

const newBill = (number: string, lines: unknown[], date = "2026-01-10") =>
  add("bills", {
    vendorSourceId,
    billNumber: number,
    issueDate: date,
    dueDate: date,
    currencyCode: "CAD",
    status: "unpaid",
    lines,
  });

it("posts GST (recoverable) and PST (cost) on one line, accrual", async () => {
  // $200 + GST 5% ($10) + PST 7% ($14) = $224.
  const bill = await newBill("GP-1", [
    { category: "Supplies", amount: "200", taxName: "GST", taxName2: "PST" },
  ]);
  expect(storedBill(bill.sourceId).amount).toBe("224.00");
  expect(rawLines(bill.sourceId)[0]).toMatchObject({
    tax_name1: "GST",
    tax_percent1: "5",
    tax_amount1: { amount: "10.00" },
    tax_name2: "PST",
    tax_percent2: "7",
    tax_amount2: { amount: "14.00" },
  });
  expect(rawLines(bill.sourceId)[0].compounded_tax).toBeUndefined();
  // Ledger: GST $10 to Sales Taxes, the line's cost $214 (with PST), $224 to Accounts Payable.
  expect(balance("Sales Taxes Payable")).toBe(1000);
  expect(balance("Accounts Payable")).toBe(-22400);
  const pl = report("profit-loss", "2026-01-01", "2026-01-31");
  expect(cents(pl.summaryCards?.find((c) => c.label === "Total Expenses")?.value)).toBe(21400);
  // Only the recoverable tax counts as tax paid.
  expect(taxesPaid("2026-01-01", "2026-01-31")).toBe(1000);
});

it("charges a compound tax on the line plus the primary tax, whichever slot it is sent in", async () => {
  // $100 + GST $5.00; QST 9.975% of $105.00 = $10.47375 → $10.47. Total $115.47.
  const bill = await newBill("CQ-1", [
    { category: "Supplies", amount: "100", taxName: "QST", taxName2: "GST" },
  ]);
  expect(storedBill(bill.sourceId).amount).toBe("115.47");
  // Stored in the order charged: the compound tax second, marked compounded.
  expect(rawLines(bill.sourceId)[0]).toMatchObject({
    tax_name1: "GST",
    tax_amount1: { amount: "5.00" },
    tax_name2: "QST",
    tax_amount2: { amount: "10.47" },
    compounded_tax: true,
  });
  expect(billTaxes(storedBill(bill.sourceId).rawJson).map((t) => [t.name, t.amountMinor])).toEqual([
    ["GST", 500],
    ["QST", 1047],
  ]);
  // Both recoverable: $15.47 of tax paid, the cost is $100.
  expect(balance("Sales Taxes Payable")).toBe(1547);
  expect(taxesPaid("2026-01-01", "2026-01-31")).toBe(1547);
});

it("splits both taxes over three payments in whole cents on the cash basis", async () => {
  const bill = await newBill("CQ-2", [
    { category: "Supplies", amount: "100", taxName: "GST", taxName2: "QST" },
  ]);
  // $115.47 paid as 3 × $38.49, one a month. Tax $15.47 shared cumulatively:
  // 1547 × 3849/11547 = 515.67 → 516; × 7698/11547 = 1031.33 → 1031 (515); the rest 516.
  const months = ["2026-02", "2026-03", "2026-04"];
  for (const m of months)
    await add("billPayments", {
      billSourceId: bill.sourceId,
      amount: "38.49",
      date: `${m}-15`,
      currencyCode: "CAD",
    });
  const paid = months.map((m) => taxesPaid(`${m}-01`, `${m}-28`, "cash"));
  expect(paid).toEqual([516, 515, 516]);
  // Per tax: GST 500 × 3849/11547 = 166.67 → 167, then 333 (166), then 500 (167); QST the rest.
  const perTax = months.map((m) => {
    const rows = report("tax-summary", `${m}-01`, `${m}-28`, "cash").rows;
    return ["GST", "QST"].map((name) => rows.find((r) => r.label.startsWith(name))?.cells);
  });
  const flat = JSON.stringify(perTax);
  for (const v of ["1.67", "1.66", "3.49"]) expect(flat).toContain(v);
  // The whole bill: exactly its tax, and the cash P&L cost exactly its $100.
  expect(taxesPaid("2026-02-01", "2026-04-30", "cash")).toBe(1547);
  const pl = report("profit-loss", "2026-02-01", "2026-04-30", "cash");
  expect(cents(pl.summaryCards?.find((c) => c.label === "Total Expenses")?.value)).toBe(10000);
});

it("edits a two-tax line with Rate × Qty and keeps both taxes when only the amount changes", async () => {
  const bill = await newBill("ED-1", [
    { category: "Supplies", quantity: "4", unitCost: "25", taxName: "GST", taxName2: "PST" },
  ]);
  expect(storedBill(bill.sourceId).amount).toBe("112.00"); // 100 + 5 + 7
  // Change the second tax to QST (compound): 100 + 5 + 9.975% of 105 (10.47) = 115.47.
  await api("PUT", "resources/bills/" + bill.sourceId, {
    lines: [
      { category: "Supplies", quantity: "4", unitCost: "25", taxName: "GST", taxName2: "QST" },
    ],
  });
  expect(storedBill(bill.sourceId).amount).toBe("115.47");
  expect(rawLines(bill.sourceId)[0]).toMatchObject({ quantity: "4", tax_name2: "QST" });
  // The audit history has the line's second tax before and after.
  const events = app.db
    .select()
    .from(appEvents)
    .orderBy(asc(appEvents.id))
    .all()
    .filter((e) => e.type === "bills.update");
  const payload = JSON.stringify(events.at(-1)?.payloadJson);
  expect(payload).toContain("taxName2");
  expect(payload).toContain("PST");
  expect(payload).toContain("QST");
  // Sending only a new total keeps both taxes (as with one tax): 120 − 15.47 = 104.53 of cost.
  await api("PUT", "resources/bills/" + bill.sourceId, { amount: "120.00" });
  expect(rawLines(bill.sourceId)[0]).toMatchObject({
    amount: { amount: "104.53" },
    tax_name1: "GST",
    tax_name2: "QST",
    tax_amount2: { amount: "10.47" },
  });
  // Changing the tax without the line is refused rather than dropping one.
  const { status } = await app.request("PUT", "/api/resources/bills/" + bill.sourceId, {
    tax: "5.00",
  });
  expect(status).toBe(400);
});

it("refuses the same tax twice and a second tax outside the lines", async () => {
  const twice = await app.request("POST", "/api/resources/bills", {
    vendorSourceId,
    billNumber: "BAD-1",
    issueDate: "2026-01-10",
    lines: [{ amount: "100", taxName: "GST", taxName2: "gst" }],
  });
  expect(twice.status).toBe(400);
  expect(twice.json.error).toMatch(/same tax twice/);
  const outside = await app.request("POST", "/api/resources/bills", {
    vendorSourceId,
    billNumber: "BAD-2",
    issueDate: "2026-01-10",
    amount: "112",
    tax: "12",
    taxName: "GST",
    taxName2: "PST",
  });
  expect(outside.status).toBe(400);
  expect(outside.json.error).toMatch(/second tax/);
});

it("takes typed amounts for both taxes", async () => {
  // $50 + GST typed $2.49 + PST typed $3.51 = $56.00.
  const bill = await newBill("TY-1", [
    { amount: "50", taxName: "GST", taxAmount: "2.49", taxName2: "PST", taxAmount2: "3.51" },
  ]);
  expect(storedBill(bill.sourceId).amount).toBe("56.00");
});

it("imports a FreshBooks bill with two taxes on a line", () => {
  const money = (amount: string) => ({ amount, code: "CAD" });
  importDomainRecord(
    {
      sqlite: app.sqlite,
      importedAt: "2026-12-01T00:00:00.000Z",
      identity: {
        userSourceId: "1",
        businessSourceId: "1",
        accountSourceId: "1",
        baseCurrency: "CAD",
        timezone: "America/Toronto",
      },
    },
    "bills",
    {
      id: 9001,
      vendorid: vendorSourceId,
      bill_number: "FB-1",
      issue_date: "2026-01-12",
      due_date: "2026-02-12",
      currency_code: "CAD",
      status: "unpaid",
      vis_state: 0,
      amount: money("300.00"),
      total_amount: money("336.00"),
      tax_amount: money("36.00"),
      lines: [
        {
          category: { category: "Supplies" },
          description: "Paper",
          quantity: "3",
          unit_cost: money("100.00"),
          amount: money("300.00"),
          tax_name1: "GST",
          tax_percent1: "5",
          tax_amount1: money("15.00"),
          tax_name2: "PST",
          tax_percent2: "7",
          tax_amount2: money("21.00"),
        },
      ],
    },
  );
  // GST $15 recoverable; PST $21 is cost: $321 of expense, $336 payable.
  expect(balance("Sales Taxes Payable")).toBe(1500);
  expect(balance("Accounts Payable")).toBe(-33600);
  expect(taxesPaid("2026-01-01", "2026-01-31")).toBe(1500);
  const pl = report("profit-loss", "2026-01-01", "2026-01-31");
  expect(cents(pl.summaryCards?.find((c) => c.label === "Total Expenses")?.value)).toBe(32100);
});
