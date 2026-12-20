/**
 * Payment money rules from manual QA round 2 (v0.5.0):
 *  - an online (Stripe, PayPal) payment's amount, currency, method, date and invoice can't be
 *    edited, only its notes (FreshBooks: online payments can't be edited; refund them instead);
 *  - applying a credit with a request id applies it once, however often the request is sent;
 *  - amounts with more than 2 decimals, or above 999,999,999.99, are refused.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import {
  createTypedResource,
  executeResourceAction,
  getResource,
  updateTypedResource,
} from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const any = (v: unknown) => v as Record<string, any>;

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  const db = t.db;
  const client = any(
    createTypedResource(db, "clients", { organization: "Acme Inc.", email: "jane@example.com" }),
  );
  const newInvoice = (amount: number) =>
    any(
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2024-03-01",
        dueDate: "2024-03-31",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      }),
    );
  return { db, client, newInvoice };
}

const invoice = (db: ReturnType<typeof setup>["db"], id: string) =>
  any(getResource(db, "invoices", id));

describe("editing an online payment", () => {
  function stripePayment() {
    const ctx = setup();
    const inv = ctx.newInvoice(100);
    const payment = any(
      createTypedResource(ctx.db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: 25,
        date: "2024-03-10",
        type: "Credit Card",
        gateway: "Stripe",
        note: "Paid online (Stripe pi_test_1)",
      }),
    );
    return { ...ctx, inv, payment };
  }

  it("refuses a new amount: it would make credit out of money Stripe never took", () => {
    const { db, inv, payment } = stripePayment();
    expect(() =>
      updateTypedResource(db, "payments", payment.sourceId, { amount: "30.00" }),
    ).toThrow(/made online through Stripe, so its amount can't be changed/);
    expect(invoice(db, inv.sourceId).paidAmount).toBe("25.00");
    const credits = db.select().from(schema.creditNotes).all();
    expect(credits).toHaveLength(0);
  });

  it("refuses a new method, date, currency or invoice", () => {
    const { db, newInvoice, payment } = stripePayment();
    const other = newInvoice(50);
    for (const body of [
      { type: "Check" },
      { date: "2024-04-01" },
      { currencyCode: "CAD" },
      { invoiceSourceId: other.sourceId },
    ]) {
      expect(() => updateTypedResource(db, "payments", payment.sourceId, body)).toThrow(
        /made online through Stripe/,
      );
    }
  });

  it("changes the notes, with the other fields sent back unchanged (the edit form)", () => {
    const { db, inv, payment } = stripePayment();
    const updated = any(
      updateTypedResource(db, "payments", payment.sourceId, {
        note: "Client asked for a receipt",
        amount: "25.00",
        type: "Credit Card",
        date: "2024-03-10",
        currencyCode: "USD",
        invoiceSourceId: inv.sourceId,
      }),
    );
    expect(updated.note).toBe("Client asked for a receipt");
    expect(updated.amount).toBe("25.00");
  });

  it("still lets a payment recorded by hand be edited", () => {
    const { db, newInvoice } = setup();
    const inv = newInvoice(100);
    const payment = any(
      createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: 25 }),
    );
    const updated = any(
      updateTypedResource(db, "payments", payment.sourceId, { amount: "40.00", type: "Cash" }),
    );
    expect(updated.amount).toBe("40.00");
    expect(updated.type).toBe("Cash");
  });
});

describe("payment amounts", () => {
  it("refuses more than 2 decimal places instead of storing another amount than shown", () => {
    const { db, newInvoice } = setup();
    const inv = newInvoice(100);
    expect(() =>
      createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: "150.005" }),
    ).toThrow(/no more than 2 decimal places/);
    expect(() =>
      createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: 12.345 }),
    ).toThrow(/no more than 2 decimal places/);
    // Float noise from a JSON number isn't a third decimal.
    const ok = any(
      createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: 0.1 + 0.2 }),
    );
    expect(ok.amount).toBe("0.30");
  });

  it("refuses amounts above 999,999,999.99, with the limit in the message", () => {
    const { db, newInvoice } = setup();
    const inv = newInvoice(100);
    expect(() =>
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: "99999999999999",
      }),
    ).toThrow(/at most 999,999,999.99/);
    const payment = any(
      createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: 10 }),
    );
    expect(() =>
      updateTypedResource(db, "payments", payment.sourceId, { amount: "1000000000" }),
    ).toThrow(/at most 999,999,999.99/);
  });

  it("refuses an invoice whose total is above 999,999,999.99, and keeps the largest one exact", () => {
    const { db, client, newInvoice } = setup();
    expect(() => newInvoice(1_000_000_000)).toThrow(/at most 999,999,999.99/);
    expect(() =>
      createTypedResource(db, "invoices", {
        clientSourceId: client.sourceId,
        lines: [
          { name: "A", qty: 1, unitCost: 600_000_000 },
          { name: "B", qty: 1, unitCost: 600_000_000 },
        ],
      }),
    ).toThrow(/at most 999,999,999.99/);
    const inv = newInvoice(999_999_999.99);
    createTypedResource(db, "payments", { invoiceSourceId: inv.sourceId, amount: "999999999.98" });
    const after = invoice(db, inv.sourceId);
    expect(after.paidAmount).toBe("999999999.98");
    expect(after.outstanding).toBe("0.01");
  });
});

describe("applying a credit", () => {
  function withCredit() {
    const ctx = setup();
    const credit = any(
      createTypedResource(ctx.db, "creditNotes", {
        clientSourceId: ctx.client.sourceId,
        amount: 50,
        date: "2024-03-01",
        lines: [{ name: "Credit", qty: 1, unitCost: 50 }],
      }),
    );
    const inv = ctx.newInvoice(60);
    return { ...ctx, credit, inv };
  }

  it("applies once when the same request is sent twice (a double click)", async () => {
    const { db, credit, inv } = withCredit();
    const body = { creditNoteSourceId: credit.sourceId, amount: "20.50", requestId: "req-abc-123" };
    const first = any(
      await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", body),
    );
    const second = any(
      await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", body),
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.replayed).toBe(true);
    expect(second.payment.sourceId).toBe(first.payment.sourceId);
    expect(invoice(db, inv.sourceId).paidAmount).toBe("20.50");
    expect(any(getResource(db, "creditNotes", credit.sourceId)).remainingAmount).toBe("29.50");
  });

  it("never applies more than the credit has left: a bigger amount is refused, not cut down", async () => {
    const { db, credit, inv, newInvoice } = withCredit();
    await executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {
      creditNoteSourceId: credit.sourceId,
      amount: "45.00",
    });
    const other = newInvoice(60);
    await expect(
      executeResourceAction(db, "invoices", other.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
        amount: "45.00",
      }),
    ).rejects.toThrow(/The credit only has 5.00 remaining/);
    expect(invoice(db, other.sourceId).paidAmount).toBe("0.00");
    // Without an amount, what's left is applied.
    const res = any(
      await executeResourceAction(db, "invoices", other.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
      }),
    );
    expect(res.payment.amount).toBe("5.00");
    expect(any(getResource(db, "creditNotes", credit.sourceId)).remainingAmount).toBe("0.00");
  });

  it("refuses more than the invoice has outstanding", async () => {
    const { db, credit, newInvoice } = withCredit();
    const small = newInvoice(10);
    await expect(
      executeResourceAction(db, "invoices", small.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
        amount: "20.00",
      }),
    ).rejects.toThrow(/The invoice only has 10.00 outstanding/);
  });

  it("refuses an amount with more than 2 decimals", async () => {
    const { db, credit, inv } = withCredit();
    await expect(
      executeResourceAction(db, "invoices", inv.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
        amount: "20.505",
      }),
    ).rejects.toThrow(/2 decimal places/);
  });
});
