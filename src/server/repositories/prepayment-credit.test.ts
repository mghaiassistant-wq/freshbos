/**
 * Prepayment credits are money received on account (#390), not a reduction of sales.
 *
 * FreshBooks' Prepayment credit type is money a client paid before there was an invoice. Checked:
 *  - record a 100 prepayment on 2024-02-01: Dr Cash 100 / Cr Client Credits 100 (no income)
 *  - apply 60 of it to a 100 invoice on 2024-03-05: Dr Client Credits 60 / Cr AR 60
 *  - refund 15 on 2024-04-01: Dr Client Credits 15 / Cr Cash 15
 * A period closed before this change keeps the old posting (a sales reduction).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import { syncPeriodCloses } from "./period-closes";
import { runReport } from "./reports";
import type { Report } from "./reports";
import { createTypedResource, executeResourceAction } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;
const YEAR = { start: "2024-01-01", end: "2024-12-31" };
const FEB = { start: "2024-02-01", end: "2024-02-29", asOf: "2024-02-29" };
const card = (r: Report, label: string) =>
  Number(r.summaryCards?.find((c) => c.label === label)?.value);
const bsLine = (r: Report, label: RegExp) =>
  Number(r.rows.find((x) => label.test(x.label))?.cells[0] ?? 0);

function setup() {
  t = createTestApp();
  const db = t.db;
  db.insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const client = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  // What Clients → New credit sends.
  const prepayment = any(
    createTypedResource(db, "creditNotes", {
      clientSourceId: client.sourceId,
      amount: 100,
      currencyCode: "USD",
      date: "2024-02-01",
      description: "Deposit",
      credit_type: "prepayment",
    }),
  );
  const invoice = any(
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2024-03-01",
      dueDate: "2024-03-31",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    }),
  );
  return { db, client, prepayment, invoice };
}

async function useIt(ctx: ReturnType<typeof setup>) {
  await executeResourceAction(ctx.db, "invoices", ctx.invoice.sourceId, "apply_credit", {
    creditNoteSourceId: ctx.prepayment.sourceId,
    amount: 60,
    date: "2024-03-05",
  });
  await executeResourceAction(ctx.db, "creditNotes", ctx.prepayment.sourceId, "refund_credit", {
    amount: 15,
    date: "2024-04-01",
  });
}

describe("a prepayment credit is money received on account", () => {
  it("posts Dr Cash / Cr Client Credits, with no income", () => {
    const { db } = setup();
    const bs = runReport(db, "balance-sheet", { asOf: "2024-02-29" });
    expect(bsLine(bs, /^Cash/)).toBe(100);
    expect(bsLine(bs, /^Client Credits/)).toBe(100);
    expect(bsLine(bs, /^Total Assets/)).toBe(100);
    expect(bsLine(bs, /^Total Liabilities & Equity/)).toBe(100);
    const pl = runReport(db, "profit-loss", FEB);
    expect(card(pl, "Total Income")).toBe(0);
    expect(card(pl, "Net Profit (USD)")).toBe(0);
    const cashPl = runReport(db, "profit-loss", { ...FEB, method: "cash" });
    expect(card(cashPl, "Total Income")).toBe(0);
  });

  it("becomes income when it pays an invoice, and a refund only gives the cash back", async () => {
    const ctx = setup();
    await useIt(ctx);
    const { db } = ctx;
    // Accrual: the invoice is the income (100); the prepayment and its refund are not.
    expect(card(runReport(db, "profit-loss", YEAR), "Total Income")).toBe(100);
    // Cash: the 60 applied from the prepayment is cash the business already had.
    expect(card(runReport(db, "profit-loss", { ...YEAR, method: "cash" }), "Total Income")).toBe(
      60,
    );
    const bs = runReport(db, "balance-sheet", { asOf: "2024-12-31" });
    // Cash 100 − 15 = 85. AR 100 − 60 = 40. Client Credits 100 − 60 − 15 = 25.
    expect(bsLine(bs, /^Cash/)).toBe(85);
    expect(bsLine(bs, /^Accounts Receivable/)).toBe(40);
    expect(bsLine(bs, /^Client Credits/)).toBe(25);
    // 25 + 100 earnings = 125 = 85 + 40
    expect(bsLine(bs, /^Total Assets/)).toBe(125);
    expect(bsLine(bs, /^Total Liabilities & Equity/)).toBe(125);
    const tb = runReport(db, "trial-balance", { asOf: "2024-12-31" });
    expect(card(tb, "Total Debits")).toBe(card(tb, "Total Credits"));
    // The payment it made says it was a prepayment, not a credit note.
    const paid = db.select().from(schema.payments).all();
    expect(paid.map((p) => p.note)).toEqual([
      `Applied prepayment #${ctx.prepayment.creditNumber || ctx.prepayment.sourceId}`,
    ]);
  });

  it("shows on the client credits report as credit issued", async () => {
    const ctx = setup();
    await useIt(ctx);
    const r = runReport(ctx.db, "credit-balance", YEAR);
    const row = r.rows.find((x) => x.label === "Acme Inc.");
    // Opening, issued, of which overpayments, applied, refunded, available.
    expect(row?.cells.map(Number)).toEqual([0, 100, 0, 60, 15, 25]);
  });
});

describe("a period closed before the change keeps its numbers", () => {
  it("books locked by an older version keep a prepayment as a sales reduction", async () => {
    const ctx = setup();
    const { db } = ctx;
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    syncPeriodCloses(db, { atStartup: true }); // the start-up backfill of an upgraded install
    const pl = runReport(db, "profit-loss", FEB);
    expect(card(pl, "Total Income")).toBe(-100);
    const bs = runReport(db, "balance-sheet", { asOf: "2024-02-29" });
    expect(bsLine(bs, /^Cash/)).toBe(0);
    expect(bsLine(bs, /^Client Credits/)).toBe(100);
    // Applying it in the open period is cash income there: the cash was never counted before.
    await useIt(ctx);
    const cash = runReport(db, "profit-loss", { ...YEAR, method: "cash" });
    expect(card(cash, "Total Income")).toBe(60);
  });

  it("a period locked after the change uses the new posting", () => {
    const { db } = setup();
    writeSettingsSection(db, "accounting", { financialLockDate: "2024-02-29" });
    syncPeriodCloses(db);
    expect(card(runReport(db, "profit-loss", FEB), "Total Income")).toBe(0);
    expect(bsLine(runReport(db, "balance-sheet", { asOf: "2024-02-29" }), /^Cash/)).toBe(100);
  });
});
