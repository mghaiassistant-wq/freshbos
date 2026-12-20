/**
 * Payment rules from manual QA round 3 (v0.5.2):
 *  - an online (Stripe, PayPal) payment can't be deleted, only refunded (FreshBooks), and neither
 *    can an invoice it paid;
 *  - the 999,999,999.99 cap holds for an invoice's paid total and the client's credit balance.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { createTypedResource, deleteTypedResource, getResource } from "./resources";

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
  const pay = (invoiceSourceId: string, amount: string | number, gateway?: string) =>
    any(
      createTypedResource(db, "payments", {
        invoiceSourceId,
        amount,
        date: "2024-03-10",
        type: gateway ? "Credit Card" : "Check",
        ...(gateway ? { gateway } : {}),
      }),
    );
  return { db, client, newInvoice, pay };
}

describe("deleting an online payment", () => {
  for (const gateway of ["Stripe", "PayPal"]) {
    it(`refuses a ${gateway} payment and keeps the invoice paid`, () => {
      const { db, newInvoice, pay } = setup();
      const inv = newInvoice(26);
      const p = pay(inv.sourceId, 26, gateway);
      expect(() => deleteTypedResource(db, "payments", p.sourceId)).toThrow(
        new RegExp(`made online through ${gateway}, so it can't be deleted.*refund it`),
      );
      expect(any(getResource(db, "payments", p.sourceId)).visibilityState).toBe(0);
      expect(any(getResource(db, "invoices", inv.sourceId)).paidAmount).toBe("26.00");
    });
  }

  it("refuses to delete an invoice an online payment paid", () => {
    const { db, newInvoice, pay } = setup();
    const inv = newInvoice(26);
    pay(inv.sourceId, 26, "Stripe");
    expect(() => deleteTypedResource(db, "invoices", inv.sourceId)).toThrow(
      /paid online.*Archive the invoice instead/,
    );
  });

  it("still deletes a payment recorded by hand", () => {
    const { db, newInvoice, pay } = setup();
    const inv = newInvoice(26);
    const p = pay(inv.sourceId, 26);
    deleteTypedResource(db, "payments", p.sourceId);
    expect(any(getResource(db, "invoices", inv.sourceId)).paidAmount).toBe("0.00");
  });
});

describe("the payment cap on totals", () => {
  it("refuses a payment that takes an invoice's paid total past 999,999,999.99", () => {
    const { db, newInvoice, pay } = setup();
    const inv = newInvoice(100);
    pay(inv.sourceId, "999999999.99");
    expect(() => pay(inv.sourceId, "150.00")).toThrow(
      /amount paid on invoice .* more than 999,999,999.99/,
    );
    expect(any(getResource(db, "invoices", inv.sourceId)).paidAmount).toBe("999999999.99");
  });

  it("refuses an overpayment that takes the client's credit past 999,999,999.99", () => {
    const { newInvoice, pay } = setup();
    const first = newInvoice(100);
    pay(first.sourceId, "999999000.00");
    const second = newInvoice(100);
    expect(() => pay(second.sourceId, "1200.00")).toThrow(
      /client's credit balance to more than 999,999,999.99/,
    );
    // An overpayment that fits is fine.
    pay(second.sourceId, "200.00");
  });
});
