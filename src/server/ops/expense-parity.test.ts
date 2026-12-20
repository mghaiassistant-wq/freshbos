// FreshBooks expense parity from #276 (reported by tommyent): a $0 grand total records a full
// refund, a bank deposit can be marked as an expense refund, receipts export as one ZIP, and the
// list helpers (export range, bulk Generate Invoice, merchant filter).
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp, TEST_OWNER } from "../test-utils";
import { runReport } from "../repositories/reports";
import { readStoredZip } from "../services/zip";
import { opCaller } from "./domain-test-helpers";
import { exportRange, expensesToExport } from "../../client/pages/expense-export";
import { bulkExpenseInvoice } from "../../client/pages/expense-bulk-invoice";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
});

async function setup() {
  const app = createTestApp();
  apps.push(app);
  const r = await app.request("POST", "/api/setup", {
    business: { name: "Acme Inc.", country: "CA", currency: "CAD", timezone: "America/Toronto" },
    owner: TEST_OWNER,
  });
  expect(r.status).toBe(200);
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(method, "/api/" + path, body);
    if (res.status < 200 || res.status >= 300)
      throw Error(`${method} ${path} ${res.status} ${res.json.error}`);
    return res.json.data;
  };
  return { app, api };
}

const totalExpenses = (app: ReturnType<typeof createTestApp>) =>
  Number(
    runReport(app.db, "profit-loss", {
      currency: "CAD",
      start: "2026-11-01",
      end: "2026-11-30",
      asOf: "2026-11-30",
      method: "accrual",
    }).summaryCards?.find((c) => c.label === "Total Expenses")?.value ?? 0,
  );

describe("full refund: a $0 grand total (FreshBooks)", () => {
  it("a saved expense can be edited to $0, and books nothing", async () => {
    const { app, api } = await setup();
    const exp = await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-11-10",
      amount: "105.00",
      taxName1: "GST",
      taxPercent1: "5",
    });
    expect(totalExpenses(app)).toBe(100);
    await api("PUT", `expenses/${exp.sourceId}`, { amount: "0" });
    const after = await api("GET", `expenses/${exp.sourceId}`);
    expect(after.expense.amount).toBe("0.00");
    expect(totalExpenses(app)).toBe(0);
  });

  it("a new expense still needs an amount", async () => {
    const { app } = await setup();
    const r = await app.request("POST", "/api/resources/expenses", { vendor: "X", amount: 0 });
    expect(r.status).toBe(400);
  });
});

describe("bank deposit marked as an expense refund", () => {
  it("lowers expenses; refused for money going out", async () => {
    const { app, api } = await setup();
    await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-11-10",
      amount: "80.00",
    });
    await api("POST", "banking/import-statement", {
      filename: "refund.csv",
      institutionName: "Example Bank",
      autoConvertExpenses: false,
      content:
        "Date,Description,Amount\n2026-11-20,Paper Co. refund,30.00\n2026-11-21,Paper Co.,-5.00\n",
    });
    const rows = app.db.select().from(schema.bankTransactions).all();
    const deposit = rows.find((t) => Number(t.amount) < 0)!;
    const charge = rows.find((t) => Number(t.amount) > 0)!;
    const path = (id: string) => `/api/banking/transactions/${encodeURIComponent(id)}/match`;
    const out = await app.request("POST", path(charge.sourceId), { type: "expense_refund" });
    expect(out.status).toBe(400);
    const ok = await app.request("POST", path(deposit.sourceId), { type: "expense_refund" });
    expect(ok.status).toBe(200);
    expect(totalExpenses(app)).toBe(50);
  });
});

describe("Export Expense Receipts", () => {
  it("zips the receipts in the range, active and archived, named by date and merchant", async () => {
    const { app, api } = await setup();
    const call = opCaller(app);
    const upload = async (filename: string) =>
      (
        await call("POST", "/api/files/upload", "files.upload", {
          filename,
          bytes: new TextEncoder().encode(`%PDF-1.4 ${filename}`),
          entityType: "expense",
          entitySourceId: null,
          relation: "receipt",
        })
      ).json.data.sourceId as string;
    const make = async (date: string, vendor: string, file: string) =>
      api("POST", "resources/expenses", {
        vendor,
        date,
        amount: "10.00",
        receiptFileSourceId: await upload(file),
      });
    await make("2026-11-02", "Paper Co.", "a.pdf");
    const archived = await make("2026-11-03", "Ink Co.", "b.pdf");
    await make("2026-10-01", "Old Co.", "c.pdf");
    await api("PUT", `expenses/${archived.sourceId}`, { visibilityState: 2 });

    const res = await call("POST", "/api/expenses/receipts-export", "expenses.exportReceipts", {
      start: "2026-11-01",
      end: "2026-11-30",
    });
    expect(res.status).toBe(200);
    const names = (res.data.entries as Array<{ name: string }>).map((f) => f.name).sort();
    expect(names).toEqual(["2026-11-02_Paper-Co_10.00.pdf", "2026-11-03_Ink-Co_10.00.pdf"]);

    const active = await call("POST", "/api/expenses/receipts-export", "expenses.exportReceipts", {
      start: "2026-11-01",
      includeArchived: false,
    });
    expect(active.data.entries).toHaveLength(1);

    const http = await app.app.request("https://books.example.com/api/expenses/receipts-export", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: app.getCookie() },
      body: JSON.stringify({ start: "2026-11-01" }),
    });
    expect(http.status).toBe(200);
    expect(http.headers.get("content-type")).toBe("application/zip");
    const zip = readStoredZip(new Uint8Array(await http.arrayBuffer()));
    expect(zip).toHaveLength(2);
    expect(zip.map((f) => new TextDecoder().decode(f.data)).sort()).toEqual([
      "%PDF-1.4 a.pdf",
      "%PDF-1.4 b.pdf",
    ]);
  });
});

describe("export dialog", () => {
  it("presets cover whole months, quarters and years", () => {
    expect(exportRange("last-month", "2026-01-15")).toEqual({
      start: "2025-12-01",
      end: "2025-12-31",
    });
    expect(exportRange("this-quarter", "2026-05-02")).toEqual({
      start: "2026-04-01",
      end: "2026-06-30",
    });
    expect(exportRange("last-quarter", "2026-02-10")).toEqual({
      start: "2025-10-01",
      end: "2025-12-31",
    });
    expect(exportRange("this-month", "2028-02-10").end).toBe("2028-02-29");
    expect(exportRange("all", "2026-02-10")).toEqual({});
  });

  it("exports active and archived (never deleted) rows in the range and currency", () => {
    const rows = [
      { id: 1, date: "2026-11-02", currency_code: "CAD", visibility_state: 0 },
      { id: 2, date: "2026-11-03", currency_code: "CAD", visibility_state: 2 },
      { id: 3, date: "2026-11-04", currency_code: "CAD", visibility_state: 1 },
      { id: 4, date: "2026-11-05", currency_code: "USD", visibility_state: 0 },
      { id: 5, date: "2026-10-05", currency_code: null, visibility_state: 0 },
    ];
    const ids = (f: Parameters<typeof expensesToExport>[1]) =>
      expensesToExport(rows, f, "CAD").map((r) => r.id);
    expect(ids({ currency: "", includeArchived: true })).toEqual([1, 2, 4, 5]);
    expect(ids({ start: "2026-11-01", currency: "CAD", includeArchived: true })).toEqual([1, 2]);
    expect(ids({ currency: "", includeArchived: false })).toEqual([1, 4, 5]);
  });
});

describe("bulk Generate Invoice", () => {
  const row = (over: Record<string, unknown>) => ({
    source_id: "e1",
    client_source_id: "c-1",
    billable: 1,
    status: 1,
    visibility_state: 0,
    currency_code: "CAD",
    amount: "100.00",
    markup_percent: "10",
    vendor: "Paper Co.",
    date: "2026-11-02",
    ...over,
  });

  it("makes one invoice for the client with each expense plus markup", async () => {
    const plan = bulkExpenseInvoice(
      [row({}), row({ source_id: "e2", amount: "20.00", markup_percent: "0" })],
      "CAD",
    );
    expect("body" in plan && plan.body).toMatchObject({
      clientSourceId: "c-1",
      currencyCode: "CAD",
      lines: [
        { unitCost: 110, expenseSourceId: "e1" },
        { unitCost: 20, expenseSourceId: "e2" },
      ],
    });
  });

  it("refuses a mixed, billed or unassigned selection", () => {
    const err = (rows: ReturnType<typeof row>[]) =>
      (bulkExpenseInvoice(rows, "CAD") as { error?: string }).error;
    expect(err([row({}), row({ source_id: "e2", client_source_id: "c-2" })])).toMatch(/one client/);
    expect(err([row({}), row({ source_id: "e2", currency_code: "USD" })])).toMatch(/one currency/);
    expect(err([row({ status: 2, invoice_source_id: "i1" })])).toMatch(/billable/);
    expect(err([row({ billable: 0 })])).toMatch(/billable/);
    expect(err([row({ client_source_id: null })])).toMatch(/client first/);
  });

  it("the invoice it builds is accepted and bills the expenses", async () => {
    const { app, api } = await setup();
    app.db
      .insert(schema.clients)
      .values({
        sourceId: "c-1",
        organization: "Example Customer",
        currencyCode: "CAD",
        rawJson: {},
      })
      .run();
    const exp = await api("POST", "resources/expenses", {
      vendor: "Paper Co.",
      date: "2026-11-02",
      amount: "100.00",
      billable: true,
      clientSourceId: "c-1",
      markupPercent: 10,
    });
    const listed = (await api("GET", `expenses/${exp.sourceId}`)).expense;
    const plan = bulkExpenseInvoice([listed], "CAD");
    if (!("body" in plan)) throw Error(plan.error);
    const inv = await api("POST", "resources/invoices", { ...plan.body, createDate: "2026-11-03" });
    expect(inv.amount).toBe("110.00");
    expect(Number((await api("GET", `expenses/${exp.sourceId}`)).expense.status)).toBe(2);
  });
});
