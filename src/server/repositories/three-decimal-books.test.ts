/**
 * Three-decimal currencies in the books (#481): a business whose base currency is KWD has its
 * ledger, reports, client statement and receivables agree with its documents to the fils. Nothing
 * on the way rounds to cents.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { summarizeReceivables } from "../../shared/receivables";
import {
  generateInvoicePdfBuffer,
  renderClientStatementHtml,
  renderInvoicePdfHtml,
} from "../services/pdf-service";
import { readablePdf } from "../pdf-test-text";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, listResources } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const YEAR = { start: "2026-01-01", end: "2026-12-31" };
const any = (v: unknown) => v as Record<string, any>;
const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const row = (r: Report, label: RegExp | string) =>
  r.rows.find((x) => (typeof label === "string" ? x.label === label : label.test(x.label)));

async function kwdBooks() {
  t = createTestApp();
  expect(
    (
      await t.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, country: "KW", currency: "KWD" },
        owner: TEST_OWNER,
      })
    ).status,
  ).toBe(200);
  const db = t.db;
  ensureDefaultChartOfAccounts(db, "KWD");
  const client = any(
    createTypedResource(db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "KWD",
    }),
  );
  // 10.005 + 5% VAT (0.500) = 10.505 KWD.
  const inv = any(
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "KWD",
      status: "sent",
      createDate: "2026-03-01",
      dueDate: "2026-03-31",
      lines: [{ name: "Work", qty: 1, unitCost: "10.005", taxName1: "VAT", taxPercent1: 5 }],
    }),
  );
  // A second invoice without tax: 2.333 KWD.
  createTypedResource(db, "invoices", {
    clientSourceId: client.sourceId,
    currencyCode: "KWD",
    status: "sent",
    createDate: "2026-03-02",
    dueDate: "2026-04-01",
    lines: [{ name: "More work", qty: 1, unitCost: "2.333" }],
  });
  createTypedResource(db, "payments", {
    invoiceSourceId: inv.sourceId,
    amount: "4.001",
    date: "2026-03-10",
    type: "Check",
    currencyCode: "KWD",
  });
  createTypedResource(db, "expenses", {
    vendor: "Paper Co",
    amount: "3.335",
    date: "2026-03-11",
    currencyCode: "KWD",
  });
  createTypedResource(db, "bills", {
    amount: "2.225",
    issueDate: "2026-03-12",
    currencyCode: "KWD",
  });
  createTypedResource(db, "otherIncomes", {
    amount: "1.115",
    date: "2026-03-13",
    sourceName: "Workshop",
    currencyCode: "KWD",
  });
  const accounts = listResources(db, "journalEntryAccounts", "") as Array<{
    sourceId: string;
    accountName: string;
  }>;
  const cash = accounts.find((a) => a.accountName === "Cash")!;
  const equity = accounts.find((a) => a.accountName === "Owner's Equity")!;
  createTypedResource(db, "manualJournalEntries", {
    name: "Owner investment",
    userEnteredDate: "2026-03-14",
    currencyCode: "KWD",
    lines: [
      { accountSourceId: cash.sourceId, debit: "0.007" },
      { accountSourceId: equity.sourceId, credit: "0.007" },
    ],
  });
  return { db, client, inv };
}

describe("a KWD business's books keep fils (#481)", () => {
  it("saves expenses, bills, other income and journal entries with 3 decimals", async () => {
    const { db } = await kwdBooks();
    expect(db.select().from(schema.expenses).get()?.amount).toBe("3.335");
    expect(db.select().from(schema.bills).get()?.amount).toBe("2.225");
    expect(db.select().from(schema.otherIncomes).get()?.amount).toBe("1.115");
    const je = db.select().from(schema.journalEntryDetails).all();
    expect(je.flatMap((l) => [l.debitAmount, l.creditAmount])).toContain("0.007");
  });

  it("Trial Balance, P&L, Balance Sheet, General Ledger and Aging match the documents", async () => {
    const { db } = await kwdBooks();
    const tb = runReport(db, "trial-balance", YEAR);
    const total = row(tb, /^Total/);
    expect(total?.cells.at(-2)).toBe(total?.cells.at(-1));
    // Accounts receivable: 10.505 + 2.333 − 4.001 = 8.837.
    const ar = row(tb, /^Accounts Receivable/);
    expect(Number(ar?.cells.find((c) => typeof c === "number" && c !== 0))).toBe(8.837);

    const pl = runReport(db, "profit-loss", YEAR);
    // Income: 10.005 + 2.333 + 1.115 = 13.453; expenses: 3.335 + 2.225 = 5.560.
    expect(card(pl, "Total Income")).toBe(13.453);
    expect(card(pl, "Total Expenses")).toBe(5.56);
    expect(card(pl, "Net Profit (KWD)")).toBe(7.893);

    const bs = runReport(db, "balance-sheet", { asOf: "2026-12-31" });
    expect(Number(row(bs, "Current Year Earnings")?.cells[0])).toBe(7.893);
    expect(Number(row(bs, /^Accounts Receivable/)?.cells[0])).toBe(8.837);
    expect(Number(row(bs, /^Total Assets/)?.cells[0])).toBe(
      Number(row(bs, /^Total Liabilities (and|&) Equity/)?.cells[0]),
    );

    const aging = runReport(db, "accounts-aging", { asOf: "2026-12-31" });
    expect(card(aging, "Total Outstanding")).toBe(8.837);

    const tax = runReport(db, "tax-summary", YEAR);
    expect(row(tax, "VAT")?.cells.slice(1, 3)).toEqual([10.005, 0.5]);

    const collected = runReport(db, "payments-collected", YEAR);
    // The payment and the other income received.
    expect(card(collected, "Total Collected")).toBe(5.116);

    const gl = runReport(db, "general-ledger", YEAR);
    const amounts = gl.rows.flatMap((r) => r.cells).filter((c) => typeof c === "number");
    for (const a of [10.505, 4.001, 3.335, 2.225, 1.115, 0.007]) expect(amounts).toContain(a);
  });

  it("the cash basis keeps fils: payments, a bill payment and expense tax", async () => {
    const { db } = await kwdBooks();
    const bill = db.select().from(schema.bills).get()!;
    createTypedResource(db, "billPayments", {
      billSourceId: bill.sourceId,
      amount: "2.225",
      date: "2026-03-20",
      currencyCode: "KWD",
    });
    expect(db.select().from(schema.bills).get()?.outstandingAmount).toBe("0.000");
    // 1.155 including 5% VAT: 1.100 + 0.055.
    const exp = any(
      createTypedResource(db, "expenses", {
        vendor: "Paper Co",
        amount: "1.155",
        date: "2026-03-21",
        currencyCode: "KWD",
        taxName1: "VAT",
        taxPercent1: 5,
      }),
    );
    expect(exp.amount).toBe("1.155");
    expect(exp.taxes.map((x: any) => x.taxAmount)).toEqual(["0.055"]);
    const pl = runReport(db, "profit-loss", { ...YEAR, method: "cash" });
    // Income: 10.005 / 10.505 of the 4.001 paid (3.811) plus the other income 1.115.
    expect(card(pl, "Total Income")).toBe(4.926);
    // Expenses: 3.335 + 2.225 (the bill, paid) + 1.100 (the expense less its recoverable VAT).
    expect(card(pl, "Total Expenses")).toBe(6.66);
    const tb = runReport(db, "trial-balance", YEAR);
    const total = row(tb, /^Total/);
    expect(total?.cells.at(-2)).toBe(total?.cells.at(-1));
  });

  it("the client statement and receivables keep fils", async () => {
    const { db, client } = await kwdBooks();
    const st = (await t!.request("GET", `/api/clients/${client.sourceId}/statement?format=json`))
      .json.data;
    expect(st.currency).toBe("KWD");
    expect(st.closingMinor).toBe(8837);
    const html = renderClientStatementHtml(db, client.sourceId) ?? "";
    expect(html).toContain("8.837");
    expect(html).toContain("10.505");

    const invoices = db.select().from(schema.invoices).all();
    const owed = summarizeReceivables(invoices as any, {
      currency: "KWD",
      asOf: "2026-12-31",
      defaultCurrency: "KWD",
    });
    expect(owed.total).toBe(8.837);
  });

  it("an invoice's PDF and print page show the subtotal and tax to the fils", async () => {
    const { db, client } = await kwdBooks();
    // 12.3456 × 3 = 37.037 (8.5%) and 0.0015 × 1 = 0.002 (5%), 3% off: subtotal 37.039, discount
    // 1.111, tax 3.054 (37.037 × 0.97 × 8.5% = 3.0536), total 38.982.
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "KWD",
        status: "sent",
        createDate: "2026-03-05",
        dueDate: "2026-04-04",
        discountValue: 3,
        lines: [
          { name: "Work", qty: 3, unitCost: "12.3456", taxName1: "Sales Tax", taxPercent1: 8.5 },
          { name: "Bits", qty: 1, unitCost: "0.0015", taxName1: "Levy", taxPercent1: 5 },
        ],
      }),
    );
    expect(inv.amount).toBe("38.982");
    const html = renderInvoicePdfHtml(db, inv.sourceId) ?? "";
    const pdf = readablePdf(generateInvoicePdfBuffer(db, inv.sourceId)!);
    for (const doc of [html, pdf]) {
      expect(doc).toContain("37.039");
      expect(doc).toContain("3.054");
      expect(doc).toContain("38.982");
      expect(doc).not.toContain("37.040");
      expect(doc).not.toContain("3.050");
    }
  });
});
