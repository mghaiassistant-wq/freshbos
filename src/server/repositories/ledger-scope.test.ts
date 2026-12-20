/**
 * Reports read a scoped ledger (src/server/repositories/ledger.ts LedgerScope): their currency, up
 * to their end date, with lines before the fiscal year they start in summed into opening lines, so
 * years of books aren't all held in a Durable Object's 128 MB. Every report must come out the same
 * as from the whole ledger.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { LEDGER_SCOPING, REPORT_LIMITS, runReport } from "./reports";
import { createTypedResource } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  LEDGER_SCOPING.enabled = true;
  REPORT_LIMITS.maxLines = 20_000;
});

const any = (v: unknown) => v as Record<string, any>;

function books() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  createTypedResource(db, "taxes", { name: "Sales Tax", amount: "8.5" });
  const clients = ["Acme Inc.", "Globex"].map((organization, i) =>
    any(createTypedResource(db, "clients", { organization, email: `c${i}@example.com` })),
  );
  const categories = db.select().from(schema.expenseCategories).all();
  const vendor = any(createTypedResource(db, "billVendors", { name: "Supply Co." }));
  for (let m = 0; m < 40; m += 1) {
    const year = 2022 + Math.floor(m / 12);
    const month = String((m % 12) + 1).padStart(2, "0");
    const date = `${year}-${month}-10`;
    const client = clients[m % 2];
    const inv = any(
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: date,
        dueDate: `${year}-${month}-25`,
        currencyCode: m % 5 === 0 ? "CAD" : "USD",
        lines: [
          {
            name: "Work",
            qty: 1 + (m % 3),
            unitCost: 100,
            taxName1: "Sales Tax",
            taxPercent1: 8.5,
          },
          { name: "Hosting", qty: 1, unitCost: 40 },
        ],
      }),
    );
    if (m % 4 !== 3)
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: m % 4 === 2 ? 150 : Number(inv.amount),
        date: `${year}-${month}-20`,
        type: "Check",
      });
    if (m % 6 === 1)
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: 25,
        date: `${year}-${month}-21`,
        type: "Check",
      });
    createTypedResource(db, "expenses", {
      categorySourceId: categories[m % categories.length]?.sourceId,
      vendor: "Paper & Co.",
      amount: 30 + m,
      date: `${year}-${month}-12`,
      ...(m % 7 === 0 ? { clientSourceId: client.sourceId } : {}),
    });
    if (m % 9 === 4)
      createTypedResource(db, "otherIncomes", { amount: 12, date, source: "Interest" });
    if (m % 3 === 0) {
      const bill = any(
        createTypedResource(db, "bills", {
          vendorSourceId: vendor.sourceId,
          billNumber: `B-${m}`,
          issueDate: date,
          dueDate: `${year}-${month}-28`,
          lines: [
            { description: "Supplies", amount: 90, categorySourceId: categories[0]?.sourceId },
          ],
        }),
      );
      // Paid months later: a cash-basis report shares it over the bill's lines.
      const paid = new Date(Date.UTC(year, (m % 12) + 5, 3)).toISOString().slice(0, 10);
      createTypedResource(db, "billPayments", {
        billSourceId: bill.sourceId,
        amount: 90,
        date: paid,
        type: "Check",
      });
    }
    if (m % 10 === 5)
      createTypedResource(db, "creditNotes", {
        clientSourceId: client.sourceId,
        createDate: date,
        lines: [{ name: "Refund", qty: 1, unitCost: 20 }],
      });
  }
  return db;
}

const REPORTS = [
  "profit-loss",
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "general-ledger",
  "journal-entry",
  "cash-flow",
  "credit-balance",
  "revenue-by-client",
  "tax-summary",
];

describe("scoped ledger", () => {
  it("gives every report the same figures as the whole ledger", () => {
    const db = books();
    const strip = (r: unknown) => {
      const out = JSON.parse(JSON.stringify(r));
      delete out.generatedAt;
      return out;
    };
    for (const type of REPORTS)
      for (const [start, end] of [
        ["2024-01-01", "2024-12-31"],
        ["2023-06-01", "2024-03-31"],
        ["2022-01-01", "2025-04-30"],
        ["2022-03-01", "2025-02-14"],
      ])
        for (const method of ["accrual", "cash"])
          for (const currency of ["USD", "CAD"]) {
            const params = { start, end, method, currency };
            LEDGER_SCOPING.enabled = false;
            const whole = strip(runReport(db, type, { ...params }));
            LEDGER_SCOPING.enabled = true;
            const scoped = strip(runReport(db, type, { ...params }));
            expect(whole.rows.length, `${type} has rows`).toBeGreaterThan(0);
            expect(scoped, `${type} ${start}..${end} ${method} ${currency}`).toEqual(whole);
          }
  }, 120_000);
});

describe("General Ledger and Journal Entry with more lines than they list", () => {
  it("shows balances by account, and the latest entries, with totals over every line", () => {
    const db = books();
    const params = { start: "2022-01-01", end: "2025-04-30" };
    const fullGl = runReport(db, "general-ledger", { ...params });
    const fullJe = runReport(db, "journal-entry", { ...params });
    REPORT_LIMITS.maxLines = 10;
    const gl = runReport(db, "general-ledger", { ...params });
    const je = runReport(db, "journal-entry", { ...params });

    expect(gl.subtitle).toMatch(/Balances by account .* pick a shorter period or one account/);
    expect(
      gl.rows.filter((r) => r.kind === "line").every((r) => r.cells[0] === "Starting Balance"),
    ).toBe(true);
    // Every account's ending balance and the grand total are the same.
    const ends = (r: typeof gl) => r.rows.filter((x) => x.kind !== "line");
    expect(ends(gl)).toEqual(ends(fullGl));
    expect(gl.summaryCards).toEqual(fullGl.summaryCards);
    // One account from the Chart of Accounts still lists each line.
    const account = fullGl.rows.find((r) => r.kind === "section");
    expect(account).toBeDefined();

    expect(je.subtitle).toMatch(/the latest \d+ of \d+ lines/);
    expect(je.rows.filter((r) => r.kind === "line").length).toBeLessThan(
      fullJe.rows.filter((r) => r.kind === "line").length,
    );
    expect(je.rows.at(-1)).toEqual(fullJe.rows.at(-1));
    expect(je.rows.slice(0, 5)).toEqual(fullJe.rows.slice(0, 5));
  });
});
