/**
 * A payment recorded on a draft by mistake, then deleted, leaves a draft (#360, reported by
 * tommyent), not an Overdue invoice that late reminders go out for.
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
  // A draft due two days ago.
  const due = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const inv = any(
    createTypedResource(db, "invoices", {
      clientSourceId: client.sourceId,
      status: "draft",
      createDate: due,
      dueDate: due,
      lines: [{ name: "Work", qty: 1, unitCost: 1000 }],
    }),
  );
  const pay = (amount: number) =>
    any(
      createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        amount,
        date: due,
        type: "Check",
      }),
    );
  const invoice = () => any(getResource(db, "invoices", inv.sourceId));
  return { db, inv, pay, invoice };
}

describe("deleting the payment of a draft", () => {
  it("brings back Draft, not Overdue", () => {
    const { db, pay, invoice } = setup();
    expect(invoice().v3Status).toBe("draft");
    const p = pay(1000);
    expect(invoice().v3Status).toBe("paid");
    deleteTypedResource(db, "payments", p.sourceId);
    expect(invoice()).toMatchObject({ v3Status: "draft", displayStatus: "draft", status: "draft" });
  });

  it("brings back Draft after a partial payment is deleted", () => {
    const { db, pay, invoice } = setup();
    const p = pay(400);
    expect(invoice().v3Status).toBe("overdue");
    deleteTypedResource(db, "payments", p.sourceId);
    expect(invoice().v3Status).toBe("draft");
  });

  it("stays a draft through payment edits until the payments are gone", () => {
    const { db, pay, invoice } = setup();
    const p = pay(1000);
    updateTypedResource(db, "payments", p.sourceId, { amount: 400 });
    expect(invoice().v3Status).toBe("overdue");
    // Editing the invoice itself (no status sent) keeps the marker too.
    updateTypedResource(db, "invoices", invoice().sourceId, { notes: "Thanks" });
    deleteTypedResource(db, "payments", p.sourceId);
    expect(invoice().v3Status).toBe("draft");
  });

  it("is Overdue once the invoice was really sent", async () => {
    const { db, inv, pay, invoice } = setup();
    const p = pay(1000);
    await executeResourceAction(db, "invoices", inv.sourceId, "mark_sent", {});
    deleteTypedResource(db, "payments", p.sourceId);
    expect(invoice().v3Status).toBe("overdue");
  });
});
