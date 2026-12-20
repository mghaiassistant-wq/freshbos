/**
 * Editing a bill after it's saved, and bills with several category lines. FreshBooks opens a
 * saved bill's edit screen from the pencil icon, and a bill has lines, each with a category, an
 * amount and its taxes (support.freshbooks.com "How do bills work?").
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { importDomainRecord } from "../../importers";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "./reports";

let app: ReturnType<typeof createTestApp>;

async function api(method: string, path: string, body?: unknown) {
  const { status, json } = await app.request(method, "/api/" + path, body);
  if (status < 200 || status >= 300)
    throw Error(method + " " + path + " " + status + " " + json.error);
  return json.data;
}

type Bill = {
  sourceId: string;
  vendorSourceId: string | null;
  billNumber: string;
  issueDate: string;
  dueDate: string;
  amount: string;
  paidAmount: string;
  outstandingAmount: string;
  currencyCode: string;
  status: string;
  notes: string | null;
  rawJson: Record<string, unknown> & { lines: Array<Record<string, unknown>> };
};

let vendor: { sourceId: string };

beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      locale: "en-CA",
      province: "British Columbia",
    },
    owner: TEST_OWNER,
  });
  await api("POST", "resources/taxes", { name: "GST", amount: "5" });
  vendor = await api("POST", "resources/billVendors", { name: "Example Supplier" });
});
afterEach(() => {
  app.close();
});

function newBill(extra: object = {}): Promise<Bill> {
  return api("POST", "resources/bills", {
    vendorSourceId: vendor.sourceId,
    bill_number: "B-1",
    issue_date: "2026-11-08",
    due_date: "2026-12-08",
    category: "Supplies",
    subtotal: "100.00",
    tax: "5.00",
    taxName: "GST",
    amount: "105.00",
    currencyCode: "CAD",
    ...extra,
  });
}
const get = (b: Bill): Promise<Bill> => api("GET", "resources/bills/" + b.sourceId);
const edit = (b: Bill, body: object) =>
  app.request("PUT", "/api/resources/bills/" + b.sourceId, body);
function pay(b: Bill, amount: string, date = "2026-11-20") {
  return api("POST", "resources/billPayments", {
    billSourceId: b.sourceId,
    vendorSourceId: b.vendorSourceId,
    date,
    amount,
    currencyCode: "CAD",
    type: "Bank Transfer",
  });
}
function payable(end = "2026-11-30") {
  const row = runReport(app.db, "accounts-payable-aging", {
    method: "accrual",
    currency: "CAD",
    start: "2026-11-01",
    end,
    asOf: end,
  }).rows.find((r) => r.label === "Total Accounts Payable (CAD)");
  return Number(row?.cells[5]);
}

describe("editing a bill", () => {
  it("changes the vendor, number, dates, category, amount, tax, notes and currency", async () => {
    const b = await newBill();
    const other = await api("POST", "resources/billVendors", { name: "Other Supplier" });
    const res = await edit(b, {
      vendorSourceId: other.sourceId,
      billNumber: "B-2",
      issueDate: "2026-11-10",
      dueDate: "2026-12-10",
      currencyCode: "USD",
      notes: "Fixed typo",
      lines: [{ category: "Office", description: "Paper", amount: "200.00", taxName: "GST" }],
    });
    expect(res.status).toBe(200);
    const after = await get(b);
    expect(after).toMatchObject({
      vendorSourceId: other.sourceId,
      billNumber: "B-2",
      issueDate: "2026-11-10",
      dueDate: "2026-12-10",
      amount: "210.00",
      outstandingAmount: "210.00",
      currencyCode: "USD",
      notes: "Fixed typo",
      status: "unpaid",
    });
    expect(after.rawJson).toMatchObject({ category: "Office", bill_number: "B-2" });
    expect(after.rawJson.lines).toEqual([
      {
        description: "Paper",
        category: "Office",
        quantity: "1",
        unit_cost: { amount: "200.00", code: "USD" },
        amount: { amount: "200.00", code: "USD" },
        tax_name1: "GST",
        tax_percent1: "5",
        tax_amount1: { amount: "10.00", code: "USD" },
      },
    ]);
  });

  it("keeps the tax when only the amount changes", async () => {
    const b = await newBill();
    expect((await edit(b, { amount: "205.00" })).status).toBe(200);
    const after = await get(b);
    expect(after.amount).toBe("205.00");
    expect(after.rawJson.lines[0]).toMatchObject({
      amount: { amount: "200.00" },
      tax_name1: "GST",
      tax_amount1: { amount: "5.00" },
    });
  });

  it("works out paid, still owed and the status again from the payments", async () => {
    const b = await newBill();
    await pay(b, "105.00");
    expect((await get(b)).status).toBe("paid");
    expect((await edit(b, { amount: "155.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      paidAmount: "105.00",
      outstandingAmount: "50.00",
      status: "partial",
    });
    expect(payable()).toBe(50);
    expect((await edit(b, { amount: "105.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({ outstandingAmount: "0.00", status: "paid" });
  });

  it("refuses a total below what's been paid, and changes nothing", async () => {
    const b = await newBill();
    await pay(b, "60.00");
    const res = await edit(b, { amount: "50.00" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/can't be less than the 60\.00 CAD already paid/);
    expect(await get(b)).toMatchObject({ amount: "105.00", outstandingAmount: "45.00" });
  });

  it("refuses a new currency once there are payments", async () => {
    const b = await newBill();
    await pay(b, "10.00");
    const res = await edit(b, { currencyCode: "USD" });
    expect(res.status).toBe(400);
    expect((await get(b)).currencyCode).toBe("CAD");
  });

  it("moves the payments to the new vendor", async () => {
    const b = await newBill();
    const p = await pay(b, "10.00");
    const other = await api("POST", "resources/billVendors", { name: "Other Supplier" });
    expect((await edit(b, { vendorSourceId: other.sourceId })).status).toBe(200);
    expect((await api("GET", "resources/billPayments/" + p.sourceId)).vendorSourceId).toBe(
      other.sourceId,
    );
  });

  it("refuses an unknown vendor and a due date before the issue date", async () => {
    const b = await newBill();
    expect((await edit(b, { vendorSourceId: "999999" })).status).toBe(400);
    expect((await edit(b, { dueDate: "2026-11-01" })).status).toBe(400);
  });

  it("respects the lock date for the bill's date before and after the change", async () => {
    const locked = await newBill();
    const open = await newBill({ bill_number: "B-9", issue_date: "2026-12-05" });
    await api("PUT", "settings/accounting", { financialLockDate: "2026-11-30" });
    expect((await edit(locked, { amount: "500.00" })).status).toBe(409);
    expect((await get(locked)).amount).toBe("105.00");
    expect((await edit(open, { issueDate: "2026-11-15" })).status).toBe(409);
    expect((await get(open)).issueDate).toBe("2026-12-05");
    expect((await edit(open, { amount: "315.00", notes: "Still open" })).status).toBe(200);
  });
});

describe("bills with several category lines", () => {
  it("totals each line's cost and tax, and keeps the lines", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      bill_number: "B-3",
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", description: "Paper", amount: "100.00", taxName: "GST" },
        { category: "Travel", description: "Courier", amount: "40.00" },
        { category: "", description: "", amount: "" },
      ],
    });
    expect(b).toMatchObject({ amount: "145.00", outstandingAmount: "145.00" });
    expect(b.rawJson.category).toBe("Supplies");
    expect(b.rawJson.tax_amount).toEqual({ amount: "5.00", code: "CAD" });
    expect(b.rawJson.lines.map((l: Record<string, unknown>) => l.category)).toEqual([
      "Supplies",
      "Travel",
    ]);
    expect(payable()).toBe(145);
  });

  it("asks for lines when only the amount of a multi-line bill is sent", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", amount: "10.00" },
        { category: "Travel", amount: "20.00" },
      ],
    });
    expect((await edit(b, { amount: "50.00" })).status).toBe(400);
    expect((await edit(b, { notes: "Only the notes" })).status).toBe(200);
    expect((await get(b)).rawJson.lines).toHaveLength(2);
  });

  it("refuses a bill whose lines add up to nothing", async () => {
    const res = await app.request("POST", "/api/resources/bills", {
      vendorSourceId: vendor.sourceId,
      lines: [{ category: "Supplies", amount: "0" }],
    });
    expect(res.status).toBe(400);
  });
});

describe("vendor contact name", () => {
  it("keeps the primary contact sent as first and last names", async () => {
    const v = await api("POST", "resources/billVendors", {
      name: "Example Paper Supply",
      primary_contact_first_name: "Jane",
      primary_contact_last_name: "Doe",
    });
    expect(v.rawJson.primary_contact_name).toBe("Jane Doe");
    const w = await api("POST", "resources/billVendors", {
      name: "Example Ink Supply",
      contactName: "Jane Doe",
    });
    expect(w.rawJson.primary_contact_name).toBe("Jane Doe");
  });
});

describe("rate × qty on bill lines", () => {
  it("works out a line from its rate and quantity and keeps both", async () => {
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", quantity: "3", unitCost: "12.50", taxName: "GST" },
        { category: "Travel", amount: "10.00" },
      ],
    });
    expect(b.amount).toBe("49.38");
    expect(b.rawJson.lines[0]).toMatchObject({
      quantity: "3",
      unit_cost: { amount: "12.50" },
      amount: { amount: "37.50" },
      tax_amount1: { amount: "1.88" },
    });
    expect(b.rawJson.lines[1]).toMatchObject({ quantity: "1", unit_cost: { amount: "10.00" } });
  });

  it("keeps a 3-decimal rate, so the saved total is the one the form showed", async () => {
    // The form (src/client/pages/bill-lines.ts) works this out as 37.04 + 50.00 + 1.85 = 88.89.
    const b = await api("POST", "resources/bills", {
      vendorSourceId: vendor.sourceId,
      issue_date: "2026-11-08",
      lines: [
        { category: "Supplies", quantity: "3", unitCost: "12.345", taxName: "GST" },
        { category: "Travel", quantity: "0.5", unitCost: "100" },
      ],
    });
    expect(b.rawJson.lines[0]).toMatchObject({
      unit_cost: { amount: "12.345" },
      amount: { amount: "37.04" },
      tax_amount1: { amount: "1.85" },
    });
    expect(b.amount).toBe("88.89");
  });
});

const money = (amount: string) => ({ amount, code: "CAD" });
function importBill(raw: Record<string, unknown>) {
  importDomainRecord(
    {
      sqlite: app.sqlite,
      importedAt: "2026-12-01T00:00:00.000Z",
      identity: {
        userSourceId: "1",
        businessSourceId: "1",
        accountSourceId: "1",
        baseCurrency: "CAD",
        timezone: "America/Vancouver",
      },
    },
    "bills",
    {
      id: 901,
      vendorid: vendor.sourceId,
      bill_number: "IMP-1",
      issue_date: "2026-11-05",
      due_date: "2026-12-05",
      currency_code: "CAD",
      vis_state: 0,
      amount: money("200.00"),
      tax_amount: money("10.00"),
      total_amount: money("210.00"),
      lines: [
        {
          description: "Toner",
          quantity: "4",
          unit_cost: money("50.00"),
          amount: money("200.00"),
          tax_name1: "GST",
          tax_percent1: "5",
          tax_amount1: money("10.00"),
        },
      ],
      ...raw,
    },
  );
  return api("GET", "resources/bills/901") as Promise<Bill>;
}

describe("bill category identity", () => {
  const name = "Supplies";
  const line = { category: name, amount: "100.00", description: "Parts" };
  const rename = async () => {
    const cat = await api("POST", "resources/expenseCategories", { category: name, isCogs: true });
    const bill = await importBill({
      category: name,
      lines: [{ ...line, categoryid: cat.sourceId, amount: money("100.00") }],
      status: "unpaid",
      amount: money("100.00"),
      total_amount: money("100.00"),
      tax_amount: money("0.00"),
      paid: money("0.00"),
      outstanding: money("100.00"),
    });
    await api("PUT", "resources/expenseCategories/" + cat.sourceId, {
      category: "Direct materials",
    });
    return { bill, id: cat.sourceId as string };
  };

  function costs() {
    const pl = runReport(app.db, "profit-loss", {
      start: "2026-11-01",
      end: "2026-11-30",
      asOf: "2026-11-30",
      currency: "CAD",
      method: "accrual",
    });
    return ["Cost of Goods Sold", "Total Expenses", "Net Profit (CAD)"].map((label) =>
      Number(pl.summaryCards?.find((c) => c.label === label)?.value),
    );
  }

  it("keeps a renamed category on a name-only line save and an amount-only edit", async () => {
    const { bill, id } = await rename();
    expect(costs()).toEqual([100, 0, -100]);
    for (const body of [{ lines: [line] }, { amount: "100.00" }]) {
      expect((await edit(bill, body)).status).toBe(200);
      expect(costs()).toEqual([100, 0, -100]);
      expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(id);
    }
  });

  it("lets a caller deliberately replace and then clear a category", async () => {
    const { bill, id } = await rename();
    const other = await api("POST", "resources/expenseCategories", {
      category: name,
      isCogs: false,
    });
    expect((await edit(bill, { lines: [line] })).status).toBe(409);
    expect((await edit(bill, { lines: [{ ...line, categorySourceId: id }] })).status).toBe(200);
    expect(costs()).toEqual([100, 0, -100]);
    expect(
      (await edit(bill, { lines: [{ ...line, categorySourceId: other.sourceId }] })).status,
    ).toBe(200);
    expect(costs()).toEqual([0, 100, -100]);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(other.sourceId);
    expect((await edit(bill, { category: null })).status).toBe(200);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBeUndefined();
  });

  it("keeps an omitted category, rejects an unknown ID and accepts an explicit change by name", async () => {
    const { bill, id } = await rename();
    expect((await edit(bill, { lines: [{ amount: "100.00" }] })).status).toBe(200);
    expect((await edit(bill, { categorySourceId: "unknown" })).status).toBe(400);
    expect((await edit(bill, { categoryid: id, categorySourceId: "different" })).status).toBe(400);
    expect((await get(bill)).rawJson.lines[0]!.categoryid).toBe(id);
    expect(costs()).toEqual([100, 0, -100]);
    expect((await edit(bill, { lines: [{ ...line, category: "Overhead" }] })).status).toBe(200);
    expect(costs()).toEqual([0, 100, -100]);
  });

  it("refuses ambiguous names instead of assigning IDs by line position", async () => {
    const b = await importBill({
      lines: [
        { ...line, categoryid: 7 },
        { ...line, categoryid: 8 },
      ],
    });
    const response = await edit(b, { lines: [line, line] });
    expect(response.status).toBe(409);
    expect(response.json.error).toContain("categorySourceId");
    expect(response.json.code).toBe("bill_category_required");
    const missing = await edit(b, { lines: [{ amount: "100.00" }, { amount: "100.00" }] });
    expect(missing.status).toBe(409);
    expect(missing.json.code).toBe("bill_category_required");
    expect((await get(b)).rawJson.lines.map((l) => l.categoryid)).toEqual([7, 8]);
    expect(
      (
        await edit(b, {
          lines: [
            { ...line, categorySourceId: "8" },
            { ...line, categorySourceId: "7" },
          ],
        })
      ).status,
    ).toBe(200);
    expect((await get(b)).rawJson.lines.map((l) => l.categoryid)).toEqual(["8", "7"]);
  });

  it("binds a new bill to an existing category so renaming alone leaves costs alone", async () => {
    const cat = await api("POST", "resources/expenseCategories", { category: name, isCogs: true });
    await newBill({ lines: [line] });
    expect(costs()).toEqual([100, 0, -100]);
    await api("PUT", "resources/expenseCategories/" + cat.sourceId, {
      category: "Direct materials",
    });
    expect(costs()).toEqual([100, 0, -100]);
  });
});

describe("bills imported from FreshBooks", () => {
  it("keeps each line's quantity and unit cost when edited", async () => {
    const b = await importBill({
      status: "unpaid",
      paid: money("0.00"),
      outstanding: money("210.00"),
    });
    // An edit that doesn't touch the money keeps the lines as they are.
    expect((await edit(b, { notes: "Checked" })).status).toBe(200);
    expect((await get(b)).rawJson.lines[0]).toMatchObject({
      quantity: "4",
      unit_cost: { amount: "50.00" },
    });
    // The edit form sends every line back with its rate and qty.
    expect(
      (
        await edit(b, {
          lines: [{ description: "Toner", quantity: "5", unitCost: "50.00", taxName: "GST" }],
        })
      ).status,
    ).toBe(200);
    const after = await get(b);
    expect(after.amount).toBe("262.50");
    expect(after.rawJson.lines[0]).toMatchObject({
      quantity: "5",
      unit_cost: { amount: "50.00" },
      amount: { amount: "250.00" },
    });
    // A new tax sent the old way (no lines) keeps the line's qty and rate.
    expect((await edit(b, { tax: "12.50" })).status).toBe(200);
    expect((await get(b)).rawJson.lines[0]).toMatchObject({ quantity: "5" });
  });

  it("keeps a bill FreshBooks says is paid as paid, also after an edit", async () => {
    const b = await importBill({
      status: "paid",
      paid: money("210.00"),
      outstanding: money("0.00"),
    });
    expect(b).toMatchObject({ status: "paid", paidAmount: "210.00", outstandingAmount: "0.00" });
    expect((await edit(b, { notes: "Paid in FreshBooks", billNumber: "IMP-1A" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      status: "paid",
      paidAmount: "210.00",
      outstandingAmount: "0.00",
      billNumber: "IMP-1A",
    });
    // A bigger total leaves the difference owed; the total can't go below what FreshBooks paid.
    expect((await edit(b, { amount: "260.00" })).status).toBe(200);
    expect(await get(b)).toMatchObject({ status: "partial", outstandingAmount: "50.00" });
    expect((await edit(b, { amount: "100.00" })).status).toBe(400);
    // Paying the rest settles it.
    await pay(b, "50.00");
    expect(await get(b)).toMatchObject({ status: "paid", outstandingAmount: "0.00" });
  });

  it("keeps it paid, and refuses a payment beyond what FreshBooks says was paid (#233)", async () => {
    const b = await importBill({
      status: "paid",
      paid: money("210.00"),
      outstanding: money("0.00"),
    });
    await expect(pay(b, "0.01")).rejects.toThrow(/already paid in full/);
    expect(await get(b)).toMatchObject({ status: "paid", paidAmount: "210.00" });
  });

  it("counts imported payments as payments, not twice", async () => {
    const b = await importBill({
      status: "partial",
      paid: money("60.00"),
      outstanding: money("150.00"),
    });
    importDomainRecord(
      {
        sqlite: app.sqlite,
        importedAt: "2026-12-01T00:00:00.000Z",
        identity: {
          userSourceId: "1",
          businessSourceId: "1",
          accountSourceId: "1",
          baseCurrency: "CAD",
          timezone: "America/Vancouver",
        },
      },
      "billPayments",
      {
        id: 77,
        billid: 901,
        vendorid: vendor.sourceId,
        amount: money("60.00"),
        date: "2026-11-10",
        type: "Cash",
        vis_state: 0,
      },
    );
    expect((await edit(b, { notes: "Checked" })).status).toBe(200);
    expect(await get(b)).toMatchObject({
      status: "partial",
      paidAmount: "60.00",
      outstandingAmount: "150.00",
    });
  });
});
