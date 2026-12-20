// Expense billing rules from #276 (reported by tommyent), through the real API routes with the
// bodies the app sends. FreshBooks: "How do I rebill expenses?"
// (https://support.freshbooks.com/hc/en-us/articles/231963968): only a billable expense of the
// invoice's client is rebilled, once, and in the invoice's currency.
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { duplicateExpenseBody } from "../../client/lib/expense-form";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

let ipCounter = 0;
const nextIp = () => `10.92.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    {
      business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "America/Toronto" },
      owner: TEST_OWNER,
    },
    { "CF-Connecting-IP": nextIp() },
  );
  expect(res.status).toBe(200);
  const cookie = t.getCookie();
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        Cookie: cookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json()) as any };
  };
  for (const [sourceId, organization] of [
    ["c-example", "Example Customer"],
    ["c-other", "Other Co"],
  ])
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode: "CAD", rawJson: {} })
      .run();
  t.db
    .insert(schema.expenseCategories)
    .values({ sourceId: "cat-1", category: "Supplies", rawJson: {} })
    .run();
  const createExpense = async (body: Record<string, unknown>) => {
    const r = await call("POST", "/api/resources/expenses", {
      vendor: "Paper Co.",
      categorySourceId: "cat-1",
      date: "2026-12-02",
      amount: "105.00",
      taxName1: "GST",
      taxPercent1: "5",
      billable: true,
      clientSourceId: "c-example",
      ...body,
    });
    expect(r.status).toBe(201);
    return String(r.json.data.sourceId);
  };
  const expense = async (id: string) =>
    (await call("GET", `/api/expenses/${id}`)).json.data as {
      expense: Record<string, unknown>;
      taxes: Record<string, unknown>[];
    };
  const invoice = (clientSourceId: string, expenseSourceId: string, extra = {}) =>
    call("POST", "/api/resources/invoices", {
      clientSourceId,
      createDate: "2026-12-03",
      lines: [{ name: "x", qty: 1, unitCost: 1, expenseSourceId }],
      ...extra,
    });
  return { t, call, createExpense, expense, invoice };
}

describe("expense client and project (#276 1)", () => {
  it("null removes the client and project", async () => {
    const { call, createExpense, expense } = await setup();
    const id = await createExpense({});
    const r = await call("PUT", `/api/expenses/${id}`, {
      clientSourceId: null,
      projectSourceId: null,
    });
    expect(r.status).toBe(200);
    expect((await expense(id)).expense.client_source_id).toBeNull();
  });

  it("bulk Change Client → No client removes it", async () => {
    const { call, createExpense, expense } = await setup();
    const id = await createExpense({});
    const r = await call("POST", "/api/expenses/bulk-update", {
      sourceIds: [id],
      changes: { clientSourceId: null },
    });
    expect(r.status).toBe(200);
    expect((await expense(id)).expense.client_source_id).toBeNull();
  });
});

describe("invoice lines take only a rebillable expense (#276 2)", () => {
  it("refuses another client's expense", async () => {
    const { createExpense, invoice, expense } = await setup();
    const id = await createExpense({ clientSourceId: "c-other" });
    const r = await invoice("c-example", id);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/another client/);
    expect(Number((await expense(id)).expense.status)).toBe(1);
  });

  it("refuses a non-billable expense", async () => {
    const { createExpense, invoice } = await setup();
    const id = await createExpense({ billable: false });
    const r = await invoice("c-example", id);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/isn't billable/);
  });

  it("refuses an expense in another currency", async () => {
    const { createExpense, invoice } = await setup();
    const id = await createExpense({ currencyCode: "USD" });
    const r = await invoice("c-example", id);
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/USD/);
  });

  it("bills the client's own billable expense", async () => {
    const { createExpense, invoice, expense } = await setup();
    const id = await createExpense({});
    const r = await invoice("c-example", id);
    expect(r.status).toBe(201);
    expect(Number((await expense(id)).expense.status)).toBe(2);
  });
});

describe("a billed expense keeps what it was billed at (#276 3)", () => {
  it("refuses a client, amount or billable change one at a time, as bulk does", async () => {
    const { call, createExpense, invoice, expense } = await setup();
    const id = await createExpense({});
    expect((await invoice("c-example", id)).status).toBe(201);

    const client = await call("PUT", `/api/expenses/${id}`, { clientSourceId: "c-other" });
    expect(client.status).toBe(409);
    const amount = await call("PUT", `/api/expenses/${id}`, { amount: "210.00" });
    expect(amount.status).toBe(409);
    const billable = await call("PUT", `/api/expenses/${id}`, { billable: false });
    expect(billable.status).toBe(409);
    const bulk = await call("POST", "/api/expenses/bulk-update", {
      sourceIds: [id],
      changes: { clientSourceId: "c-other" },
    });
    expect(bulk.status).toBe(409);

    const after = await expense(id);
    expect(after.expense.client_source_id).toBe("c-example");
    expect(after.expense.amount).toBe("105.00");
  });

  it("still saves an unchanged body and other fields", async () => {
    const { call, createExpense, invoice, expense } = await setup();
    const id = await createExpense({});
    expect((await invoice("c-example", id)).status).toBe(201);
    const r = await call("PUT", `/api/expenses/${id}`, {
      vendor: "Paper Co. Ltd.",
      notes: "toner",
      clientSourceId: "c-example",
      amount: "105.00",
      taxInclusive: true,
      taxName1: "GST",
      taxPercent1: "5",
      taxAmount1: "5.00",
      billable: true,
    });
    expect(r.status).toBe(200);
    expect((await expense(id)).expense.vendor).toBe("Paper Co. Ltd.");
  });
});

describe("Duplicate keeps every field (#276 4)", () => {
  it("copies category, taxes, client and billable", async () => {
    const { call, createExpense, expense } = await setup();
    const id = await createExpense({ markupPercent: 10 });
    const original = await expense(id);
    const r = await call(
      "POST",
      "/api/resources/expenses",
      duplicateExpenseBody(original.expense, original.taxes, "2026-12-18"),
    );
    expect(r.status).toBe(201);
    const copy = await expense(String(r.json.data.sourceId));
    expect(copy.expense.category_source_id).toBe("cat-1");
    expect(copy.expense.client_source_id).toBe("c-example");
    expect(Number(copy.expense.billable)).toBe(1);
    expect(copy.expense.amount).toBe("105.00");
    expect(copy.expense.date).toBe("2026-12-18");
    expect(copy.taxes.map((t) => [t.tax_name, t.tax_amount])).toEqual([["GST", "5.00"]]);
  });
});

describe("Import from File (#276 6)", () => {
  it("marks the expense as imported from a file", async () => {
    const { createExpense, expense } = await setup();
    const id = await createExpense({ from_bulk_import: 1 });
    expect(Number((await expense(id)).expense.from_bulk_import)).toBe(1);
    const typed = await createExpense({});
    expect(Number((await expense(typed)).expense.from_bulk_import)).toBe(0);
  });
});
