/** General Ledger line descriptions (#704). */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp } from "../test-utils";
import { loadLedgerLines } from "./ledger";
import type { LedgerInvoice, LedgerInvoiceLine } from "./ledger";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const invoice = (sourceId: string, invoiceNumber: string): LedgerInvoice => ({
  sourceId,
  clientSourceId: null,
  invoiceNumber,
  status: "sent",
  currencyCode: "USD",
  amount: 100,
  createDate: "2026-01-10",
  // An invoice's description is its first line's name.
  description: "Design",
  visibilityState: 0,
});
const line = (invoiceSourceId: string, amount: number): LedgerInvoiceLine => ({
  invoiceSourceId,
  currencyCode: "USD",
  taxName1: null,
  taxAmount1: 0,
  taxName2: null,
  taxAmount2: 0,
  amount,
});

describe("invoice Sales credit label", () => {
  it("names the item only on a one-line invoice", () => {
    t = createTestApp();
    const lines = loadLedgerLines(t.db, {
      baseCurrency: "USD",
      invoices: [invoice("1", "0001"), invoice("2", "0002")],
      invoiceLines: [line("1", 100), line("2", 60), line("2", 40)],
      payments: [],
    });
    const sales = lines.filter((l) => l.detailType === "sales").map((l) => l.description);
    expect(sales).toEqual(["Invoice #0001 — Design", "Invoice #0002"]);
  });
});
