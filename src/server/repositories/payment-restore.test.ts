/**
 * Restoring a deleted payment records it again, so it gets the checks a new payment gets (#360,
 * reported by tommyent): it can't spend a credit another invoice used meanwhile, or come back on
 * a deleted invoice.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import {
  createTypedResource,
  deleteTypedResource,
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
    createTypedResource(db, "clients", { organization: "Globex", email: "jane@example.com" }),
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
  const invoice = (id: string) => any(getResource(db, "invoices", id));
  return { db, client, newInvoice, invoice };
}

describe("restoring a deleted payment", () => {
  it("is refused when the credit it spent was applied to another invoice meanwhile", async () => {
    const { db, client, newInvoice, invoice } = setup();
    const credit = any(
      createTypedResource(db, "creditNotes", {
        clientSourceId: client.sourceId,
        date: "2024-03-01",
        lines: [{ name: "Credit", qty: 1, unitCost: 100 }],
      }),
    );
    const a = newInvoice(1000);
    const b = newInvoice(1000);
    const first = any(
      await executeResourceAction(db, "invoices", a.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
        amount: "100.00",
      }),
    ).payment;
    deleteTypedResource(db, "payments", first.sourceId);
    await executeResourceAction(db, "invoices", b.sourceId, "apply_credit", {
      creditNoteSourceId: credit.sourceId,
      amount: "100.00",
    });

    await expect(
      executeResourceAction(db, "payments", first.sourceId, "undelete", {}),
    ).rejects.toThrow(/can't be restored: the credit it was applied from only has 0.00 left/);
    expect(() =>
      updateTypedResource(db, "payments", first.sourceId, { visibilityState: 0 }),
    ).toThrow(/can't be restored/);
    expect(any(getResource(db, "payments", first.sourceId)).visibilityState).toBe(1);
    expect(invoice(a.sourceId).paidAmount).toBe("0.00");
    expect(invoice(b.sourceId).paidAmount).toBe("100.00");
    expect(any(getResource(db, "creditNotes", credit.sourceId)).remainingAmount).toBe("0.00");
  });

  it("still restores a credit payment when the credit has it left", async () => {
    const { db, client, newInvoice, invoice } = setup();
    const credit = any(
      createTypedResource(db, "creditNotes", {
        clientSourceId: client.sourceId,
        date: "2024-03-01",
        lines: [{ name: "Credit", qty: 1, unitCost: 100 }],
      }),
    );
    const a = newInvoice(1000);
    const p = any(
      await executeResourceAction(db, "invoices", a.sourceId, "apply_credit", {
        creditNoteSourceId: credit.sourceId,
        amount: "100.00",
      }),
    ).payment;
    deleteTypedResource(db, "payments", p.sourceId);
    expect(any(getResource(db, "creditNotes", credit.sourceId)).remainingAmount).toBe("100.00");
    const res = any(await executeResourceAction(db, "payments", p.sourceId, "undelete", {}));
    expect(res.ok).toBe(true);
    expect(invoice(a.sourceId).paidAmount).toBe("100.00");
    expect(any(getResource(db, "creditNotes", credit.sourceId)).remainingAmount).toBe("0.00");
  });

  it("is refused while its invoice is deleted, and works once the invoice is restored", async () => {
    const { db, newInvoice, invoice } = setup();
    const inv = newInvoice(1000);
    const p = any(
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount: 400,
        date: "2024-03-10",
        type: "Check",
      }),
    );
    deleteTypedResource(db, "payments", p.sourceId);
    deleteTypedResource(db, "invoices", inv.sourceId);
    await expect(executeResourceAction(db, "payments", p.sourceId, "undelete", {})).rejects.toThrow(
      /its invoice was deleted. Restore the invoice first/,
    );
    expect(any(getResource(db, "payments", p.sourceId)).visibilityState).toBe(1);

    await executeResourceAction(db, "invoices", inv.sourceId, "undelete", {});
    await executeResourceAction(db, "payments", p.sourceId, "undelete", {});
    expect(any(getResource(db, "payments", p.sourceId)).visibilityState).toBe(0);
    expect(invoice(inv.sourceId).paidAmount).toBe("400.00");
  });
});
