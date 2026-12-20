/**
 * Three-decimal currencies (#460): the places #481 and #491 left that still cut KWD to cents. Bank
 * accounts and transactions, bill totals and bill payments, the dashboard, Profit and Loss
 * comparisons, project expense billing, agreements and a bill's audit trail all keep the fils.
 * Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { expenseBilledAmount } from "../../shared/project-expenses";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { mergeComparisonRows } from "./report-compare";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function kwdApp() {
  t = createTestApp();
  expect(
    (
      await t.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, country: "KW", currency: "KWD" },
        owner: TEST_OWNER,
      })
    ).status,
  ).toBe(200);
  return t;
}

describe("three-decimal currencies keep their fils (#460)", () => {
  it("saves a bank account's balance and its transactions to the fils", async () => {
    const app = await kwdApp();
    const acct = await app.request("POST", "/api/resources/bankConnections", {
      institutionName: "Example Bank",
      currencyCode: "KWD",
      balance: "1234.567",
    });
    expect(acct.status, JSON.stringify(acct.json)).toBeLessThan(300);
    expect(acct.json.data.balance).toBe("1234.567");
    const tx = await app.request("POST", "/api/resources/bankTransactions", {
      bankConnectionSourceId: acct.json.data.sourceId,
      date: "2026-03-01",
      merchant: "Paper Co",
      amount: "-3.335",
    });
    expect(tx.status, JSON.stringify(tx.json)).toBeLessThan(300);
    expect(tx.json.data.amount).toBe("-3.335");
    const edited = await app.request(
      "PUT",
      `/api/resources/bankTransactions/${tx.json.data.sourceId}`,
      { amount: "-3.336" },
    );
    expect(edited.status, JSON.stringify(edited.json)).toBeLessThan(300);
    expect(
      app.db.select().from(schema.bankTransactions).get()?.amount,
      JSON.stringify(edited.json),
    ).toBe("-3.336");
  });

  it("totals open bills in thousandths, so a KWD bill owes 2.225, not 2.23", async () => {
    const app = await kwdApp();
    const bill = await app.request("POST", "/api/resources/bills", {
      billNumber: "B-1",
      issueDate: "2026-03-01",
      dueDate: "2026-03-02",
      currencyCode: "KWD",
      lines: [{ description: "Supplies", amount: "2.225" }],
    });
    expect(bill.status, JSON.stringify(bill.json)).toBeLessThan(300);
    const page = (await app.request("GET", "/api/bills/list?limit=5")).json.data;
    expect(page.totals.outstanding).toEqual({ KWD: 2225 });
    expect(page.totals.overdue).toEqual({ KWD: 2225 });
    // A part-payment of 1.001 leaves 1.224.
    const paid = await app.request("POST", "/api/resources/billPayments", {
      billSourceId: bill.json.data.sourceId,
      amount: "1.001",
      currencyCode: "KWD",
      date: "2026-03-05",
      type: "Check",
    });
    expect(paid.status, JSON.stringify(paid.json)).toBeLessThan(300);
    const after = (await app.request("GET", "/api/bills/list?limit=5")).json.data;
    expect(after.totals.outstanding).toEqual({ KWD: 1224 });
  });

  it("shows the dashboard's draft, paid and invoiced totals to the fils", async () => {
    const app = await kwdApp();
    const client = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Inc.",
        email: "jane@example.com",
        currencyCode: "KWD",
      })
    ).json.data;
    const invoice = (unitCost: string, status: string) =>
      app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "KWD",
        status,
        createDate: "2026-03-01",
        dueDate: "2026-03-31",
        lines: [{ name: "Work", qty: 1, unitCost }],
      });
    expect((await invoice("1.005", "draft")).status).toBeLessThan(300);
    const sent = (await invoice("2.335", "sent")).json.data;
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: sent.sourceId,
      amount: "1.115",
      date: "2026-03-10",
      type: "Check",
      currencyCode: "KWD",
    });
    const dash = (await app.request("GET", "/api/dashboard?year=2026&currency=KWD")).json;
    const kwd = (dash.data ?? dash).byCurrency?.KWD ?? (dash.data ?? dash).totals?.KWD;
    expect(kwd, JSON.stringify(kwd)).toMatchObject({
      draft: 1.005,
      paid: 1.115,
      invoicedTotal: 2.335,
    });
  });

  it("compares Profit and Loss periods to the fils", () => {
    const rows = (total: number) => [{ label: "Total Income", kind: "total", cells: [total] }];
    const merged = mergeComparisonRows(rows(10.005) as never, rows(10.001) as never) as Array<{
      label: string;
      cells: unknown[];
    }>;
    const row = merged.find((r) => r.label === "Total Income");
    expect(row?.cells.slice(0, 3)).toEqual([10.005, 10.001, 0.004]);
  });

  it("bills a KWD expense with markup to the fils", () => {
    // 10.005 + 10% = 11.0055, rounded half up to 11.006 (it was 11.01 in cents).
    expect(
      expenseBilledAmount({ amount: "10.005", markup_percent: 10, currency_code: "KWD" }),
    ).toBe(11.006);
    expect(expenseBilledAmount({ amount: "10.005", markup_percent: 10 }, "KWD")).toBe(11.006);
    expect(expenseBilledAmount({ amount: "108.50", markup_percent: 15 }, "USD")).toBe(124.78);
  });

  it("keeps an agreement's KWD amount to the fils", async () => {
    const app = await kwdApp();
    const res = await app.request("POST", "/api/agreements", {
      title: "Services",
      bodyHtml: "<p>Terms</p>",
      amount: "1500.125",
      currencyCode: "KWD",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.data.amount).toBe("1500.125");
  });

  it("records a KWD bill's tax in its audit trail at the right scale", async () => {
    const app = await kwdApp();
    const bill = await app.request("POST", "/api/resources/bills", {
      billNumber: "B-2",
      issueDate: "2026-03-01",
      currencyCode: "KWD",
      lines: [{ description: "Supplies", amount: "10.000", taxName: "VAT", taxAmount: "0.505" }],
    });
    expect(bill.status, JSON.stringify(bill.json)).toBeLessThan(300);
    const id = bill.json.data.sourceId;
    const put = await app.request("PUT", `/api/resources/bills/${id}`, {
      lines: [{ description: "Supplies", amount: "10.000", taxName: "VAT", taxAmount: "0.506" }],
    });
    expect(put.status, JSON.stringify(put.json)).toBeLessThan(300);
    const history = (await app.request("GET", `/api/resources/bills/${id}/history`)).json;
    const changes = JSON.stringify(
      (history.data ?? history).filter((h: any) => h.action === "update"),
    );
    // In fils, not ten times too much (5.05 → 5.06) as when they were read as cents.
    expect(changes).toContain("0.505");
    expect(changes).toContain("0.506");
    // As a value only: the entries' timestamps can contain "5.05" too ("12:01:35.05Z").
    expect(changes).not.toMatch(/(^|[^\d.])5\.05(?!\d)/);
  });

  it("imports a KWD statement to the fils and skips it on re-import, old ids included (#601)", async () => {
    const app = await kwdApp();
    const csv = "Date,Description,Amount\n2026-03-02,Example Paper,-3.335\n";
    const run = () =>
      app.request("POST", "/api/banking/import-statement", {
        filename: "kwd.csv",
        institutionName: "Example Bank",
        currencyCode: "KWD",
        content: csv,
      });
    const first = await run();
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.importedTransactionsCount).toBe(1);
    const tx = app.db.select().from(schema.bankTransactions).get()!;
    expect(tx.amount).toBe("3.335");
    expect((tx.rawJson as Record<string, unknown>).fit_id).toMatch(/-3\.335-/);
    const again = await run();
    expect(again.json.importedTransactionsCount).toBe(0);
    expect(again.json.skippedDuplicatesCount).toBe(1);

    // A line an older version imported: rounded to cents, under the 2-decimal id. Still a duplicate.
    const raw = tx.rawJson as Record<string, unknown>;
    app.db
      .update(schema.bankTransactions)
      .set({
        amount: "3.34",
        rawJson: { ...raw, fit_id: String(raw.fit_id).replace("-3.335-", "-3.34-") },
      })
      .run();
    const legacy = await run();
    expect(legacy.json.importedTransactionsCount).toBe(0);
    expect(legacy.json.skippedDuplicatesCount).toBe(1);
  });
});
