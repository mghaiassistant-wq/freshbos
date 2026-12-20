/**
 * Invoice management (#245, reported by tommyent): duplicates keep the invoice's payment settings,
 * Assign to Project only takes the invoice's own client's projects, and a sent invoice written off
 * as bad debt (total 0, nothing outstanding) counts as paid.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTestApp } from "../test-utils";
import { createTypedResource, getResource, updateTypedResource } from "./resources";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const PAST = "2000-01-31";

function setup() {
  t = createTestApp();
  t.db
    .insert(schema.businessSettings)
    .values({ businessSourceId: "b1", companyName: "Acme Inc.", baseCurrency: "USD", rawJson: {} })
    .run();
  return t.db;
}

type Db = ReturnType<typeof setup>;
const any = (v: unknown) => v as Record<string, any>;
const create = (db: Db, resource: string, body: Record<string, unknown>) =>
  any(createTypedResource(db, resource as never, body));
const invoice = (db: Db, id: string) => any(getResource(db, "invoices", id));

describe("duplicate keeps the invoice's payment settings", () => {
  it("stores the online and partial payment choices a duplicate sends", () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const body = {
      clientSourceId: c.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
      onlinePaymentsEnabled: false,
      allowPartialPayments: true,
      lateReminders: [],
    };
    const copy = create(db, "invoices", body);
    expect(copy.rawJson.onlinePaymentsEnabled).toBe(false);
    expect(copy.rawJson.allowPartialPayments).toBe(true);
    expect(copy.lateRemindersJson ?? null).toBeNull();
  });
});

describe("Assign to Project", () => {
  function twoClients(db: Db) {
    const acme = create(db, "clients", { organization: "Acme Inc." });
    const globex = create(db, "clients", { organization: "Globex Corp." });
    const acmeProject = create(db, "projects", {
      title: "Acme site",
      clientSourceId: acme.sourceId,
    });
    const globexProject = create(db, "projects", {
      title: "Globex site",
      clientSourceId: globex.sourceId,
    });
    const inv = create(db, "invoices", {
      clientSourceId: acme.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    return { acme, globex, acmeProject, globexProject, inv };
  }

  it("links the invoice to its own client's project", () => {
    const db = setup();
    const { acmeProject, inv } = twoClients(db);
    updateTypedResource(db, "invoices", inv.sourceId, { projectSourceId: acmeProject.sourceId });
    expect(invoice(db, inv.sourceId).rawJson.projectSourceId).toBe(acmeProject.sourceId);
  });

  it("refuses another client's project, on update and on create", () => {
    const db = setup();
    const { acme, globexProject, inv } = twoClients(db);
    expect(() =>
      updateTypedResource(db, "invoices", inv.sourceId, {
        projectSourceId: globexProject.sourceId,
      }),
    ).toThrow(/another client/);
    expect(invoice(db, inv.sourceId).rawJson.projectSourceId ?? null).toBeNull();
    expect(() =>
      create(db, "invoices", {
        clientSourceId: acme.sourceId,
        projectSourceId: globexProject.sourceId,
        lines: [{ name: "Work", qty: 1, unitCost: 1 }],
      }),
    ).toThrow(/another client/);
  });

  it("still lets the link be removed", () => {
    const db = setup();
    const { acmeProject, inv } = twoClients(db);
    updateTypedResource(db, "invoices", inv.sourceId, { projectSourceId: acmeProject.sourceId });
    updateTypedResource(db, "invoices", inv.sourceId, { projectSourceId: "" });
    expect(invoice(db, inv.sourceId).rawJson.projectSourceId ?? null).toBeNull();
  });
});

describe("Mark as Bad Debt", () => {
  it("a sent invoice brought to 0 by a Bad Debt line is paid, not overdue", () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const inv = create(db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: "2000-01-01",
      dueDate: PAST,
      lines: [{ name: "Work", qty: 1, unitCost: 250 }],
    });
    expect(inv.v3Status).toBe("overdue");
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [
        { name: "Work", qty: 1, unitCost: 250 },
        { name: "Bad Debt", qty: 1, unitCost: -250 },
      ],
    });
    const after = invoice(db, inv.sourceId);
    expect(after.amount).toBe("0.00");
    expect(after.outstanding).toBe("0.00");
    expect(after.paymentStatus).toBe("paid");
    expect(after.v3Status).toBe("paid");
    expect(after.status).toBe("paid");
  });

  it("a partly paid invoice whose rest is written off is paid", () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const inv = create(db, "invoices", {
      clientSourceId: c.sourceId,
      status: "sent",
      createDate: "2000-01-01",
      dueDate: PAST,
      lines: [{ name: "Work", qty: 1, unitCost: 250 }],
    });
    create(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: c.sourceId,
      amount: "100.00",
      date: "2000-01-15",
    });
    updateTypedResource(db, "invoices", inv.sourceId, {
      lines: [
        { name: "Work", qty: 1, unitCost: 250 },
        { name: "Bad Debt", qty: 1, unitCost: -150 },
      ],
    });
    const after = invoice(db, inv.sourceId);
    expect(after.amount).toBe("100.00");
    expect(after.paymentStatus).toBe("paid");
  });

  it("a draft that comes to 0 stays a draft", () => {
    const db = setup();
    const c = create(db, "clients", { organization: "Acme Inc." });
    const inv = create(db, "invoices", {
      clientSourceId: c.sourceId,
      lines: [{ name: "Free", qty: 1, unitCost: 0 }],
    });
    expect(invoice(db, inv.sourceId).v3Status).toBe("draft");
    expect(invoice(db, inv.sourceId).paymentStatus).toBe("unpaid");
  });
});
