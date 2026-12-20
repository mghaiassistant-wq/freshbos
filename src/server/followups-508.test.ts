// #508 (reported by tommyent): an overpayment credit can't be duplicated; whole-unit amounts saved
// with a fraction before #459 can still be settled exactly; time entries stored as objects
// ({ id }) count toward Profitability and a project's billed amount. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import { recomputeProjectTotals } from "./repositories/resources";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => app.close());

async function ok(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  expect(r.status, `${method} ${path}: ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json.data ?? r.json;
}

async function client(currencyCode: string) {
  return (await ok("POST", "resources/clients", { organization: "Acme Inc.", currencyCode }))
    .sourceId as string;
}

async function invoice(clientSourceId: string, currencyCode: string, unitCost: string) {
  return (
    await ok("POST", "resources/invoices", {
      clientSourceId,
      currencyCode,
      status: "sent",
      createDate: "2026-12-01",
      dueDate: "2026-12-01",
      lines: [{ name: "Work", qty: 1, unitCost }],
    })
  ).sourceId as string;
}

const invoiceRow = (id: string) =>
  app.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;

describe("#508 duplicate on an overpayment credit", () => {
  it("is refused, and the trial balance is unchanged", async () => {
    const c = await client("USD");
    const inv = await invoice(c, "USD", "1000");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1100.00",
      date: "2026-12-02",
    });
    const credits = app.db.select().from(schema.creditNotes).all();
    expect(credits).toHaveLength(1);
    const range = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
    const before = runReport(app.db, "trial-balance", range).rows;

    const res = await app.request(
      "POST",
      `/api/resources/creditNotes/${credits[0].sourceId}/actions/duplicate`,
      {},
    );
    expect(res.status).toBe(400);
    expect(String(res.json.error)).toMatch(/can't be duplicated/);
    expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(1);
    expect(runReport(app.db, "trial-balance", range).rows).toEqual(before);
  });

  it("refuses a prepayment too: it is money received once, like a payment", async () => {
    const c = await client("USD");
    const prepayment = await ok("POST", "resources/creditNotes", {
      clientSourceId: c,
      amount: 100,
      currencyCode: "USD",
      date: "2026-12-01",
      description: "Deposit",
      credit_type: "prepayment",
    });
    const range = { start: "2026-01-01", end: "2026-12-31", currency: "USD" };
    const before = runReport(app.db, "trial-balance", range).rows;

    const res = await app.request(
      "POST",
      `/api/resources/creditNotes/${prepayment.sourceId}/actions/duplicate`,
      {},
    );
    expect(res.status).toBe(400);
    expect(String(res.json.error)).toMatch(/Prepayments can't be duplicated/);
    expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(1);
    expect(runReport(app.db, "trial-balance", range).rows).toEqual(before);
  });

  it("still duplicates an ordinary credit note", async () => {
    const c = await client("USD");
    const cn = await ok("POST", "resources/creditNotes", {
      clientSourceId: c,
      currencyCode: "USD",
      date: "2026-12-01",
      lines: [{ name: "Goodwill", qty: 1, unitCost: 50 }],
    });
    const res = await app.request(
      "POST",
      `/api/resources/creditNotes/${cn.sourceId}/actions/duplicate`,
      {},
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(2);
  });
});

describe("#508 whole-unit amounts saved with a fraction before #459", () => {
  it("lets a UGX invoice's 0.12 residue be paid exactly, but not another fraction", async () => {
    const c = await client("UGX");
    const inv = await invoice(c, "UGX", "1456");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1456",
      date: "2026-12-02",
    });
    // As the old code left it: total 1,456.12, paid 1,456, 0.12 due.
    app.sqlite
      .prepare(
        "UPDATE invoices SET amount = '1456.12', outstanding = '0.12', payment_status = 'partial' WHERE source_id = ?",
      )
      .run(inv);
    const other = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: "0.10",
      date: "2026-12-03",
    });
    expect(other.status).toBe(400);
    expect(String(other.json.error)).toMatch(/whole numbers/);
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "0.12",
      date: "2026-12-03",
    });
    expect(Number(invoiceRow(inv).outstanding)).toBe(0);
    expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(0);
  });

  it("settles a JPY invoice left 8,765.50 due by a 1,234.50 payment, and keeps that payment on edit", async () => {
    const c = await client("JPY");
    const inv = await invoice(c, "JPY", "10000");
    const pay = await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1234",
      date: "2026-12-02",
    });
    app.sqlite
      .prepare("UPDATE payments SET amount = '1234.50' WHERE source_id = ?")
      .run(pay.sourceId);
    app.sqlite
      .prepare(
        "UPDATE invoices SET paid_amount = '1234.50', outstanding = '8765.50' WHERE source_id = ?",
      )
      .run(inv);
    // An edit that sends every field back, the amount unchanged, is saved.
    const full = (await ok("GET", `resources/payments/${pay.sourceId}`)) as Record<string, unknown>;
    await ok("PUT", `resources/payments/${pay.sourceId}`, {
      amount: full.amount,
      date: full.date,
      type: full.type,
      note: "Bank transfer",
      invoiceSourceId: inv,
    });
    // A changed amount must still be whole yen.
    const changed = await app.request("PUT", `/api/resources/payments/${pay.sourceId}`, {
      amount: "1234.75",
    });
    expect(changed.status).toBe(400);
    // The exact balance is accepted, leaving nothing due and no credit.
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "8765.50",
      date: "2026-12-03",
    });
    expect(Number(invoiceRow(inv).outstanding)).toBe(0);
    expect(invoiceRow(inv).paymentStatus).toBe("paid");
    expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(0);
  });

  it("applies and refunds an ISK credit's 0.50 residue exactly", async () => {
    const c = await client("ISK");
    const inv = await invoice(c, "ISK", "1000");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1001",
      date: "2026-12-02",
    });
    const [credit] = app.db.select().from(schema.creditNotes).all();
    expect(Number(credit.amount)).toBe(1);
    // As the old code left it: a 0.50 ISK overpayment credit.
    app.sqlite
      .prepare(
        "UPDATE credit_notes SET amount = '0.50', remaining_amount = '0.50' WHERE source_id = ?",
      )
      .run(credit.sourceId);
    app.sqlite
      .prepare("UPDATE payments SET amount = '1000.50' WHERE invoice_source_id = ?")
      .run(inv);

    // Applying the 0.50 to a whole 100 ISK invoice would leave 99.50 due, and checkout would then
    // charge 100 and make a new 0.50 credit: the fraction would move, not close. Refused, with
    // the amount given and with the default amount alike, pointing to Refund.
    const whole = await invoice(c, "ISK", "100");
    for (const body of [{ amount: "0.50" }, {}]) {
      const moved = await app.request(
        "POST",
        `/api/resources/invoices/${whole}/actions/apply_credit`,
        { creditNoteSourceId: credit.sourceId, ...body },
      );
      expect(moved.status, JSON.stringify(moved.json)).toBe(400);
      expect(String(moved.json.error)).toMatch(/Refund the credit's remaining 0\.50 ISK/);
    }
    expect(Number(invoiceRow(whole).outstanding)).toBe(100);

    // Applied to an invoice with the same fraction due, both sides close: accepted.
    const inv2 = await invoice(c, "ISK", "500");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv2,
      amount: "499",
      date: "2026-12-03",
    });
    app.sqlite
      .prepare("UPDATE invoices SET amount = '499.50', outstanding = '0.50' WHERE source_id = ?")
      .run(inv2);
    const applied = await app.request(
      "POST",
      `/api/resources/invoices/${inv2}/actions/apply_credit`,
      { creditNoteSourceId: credit.sourceId, amount: "0.50" },
    );
    expect(applied.status, JSON.stringify(applied.json)).toBe(200);
    expect(Number(invoiceRow(inv2).outstanding)).toBe(0);

    // A second residue credit can be refunded exactly; another fraction is still refused.
    const inv3 = await invoice(c, "ISK", "100");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv3,
      amount: "101",
      date: "2026-12-05",
    });
    const credit2 = app.db
      .select()
      .from(schema.creditNotes)
      .all()
      .find((cn) => cn.sourceId !== credit.sourceId)!;
    app.sqlite
      .prepare(
        "UPDATE credit_notes SET amount = '0.50', remaining_amount = '0.50' WHERE source_id = ?",
      )
      .run(credit2.sourceId);
    app.sqlite
      .prepare("UPDATE payments SET amount = '100.50' WHERE invoice_source_id = ?")
      .run(inv3);
    const wrong = await app.request(
      "POST",
      `/api/resources/creditNotes/${credit2.sourceId}/actions/refund_credit`,
      { amount: "0.25", date: "2026-12-06" },
    );
    expect(wrong.status).toBe(400);
    const refunded = await app.request(
      "POST",
      `/api/resources/creditNotes/${credit2.sourceId}/actions/refund_credit`,
      { amount: "0.50", date: "2026-12-06" },
    );
    expect(refunded.status, JSON.stringify(refunded.json)).toBe(200);
  });
});

describe("#508 time entries stored as objects", () => {
  it("count toward Profitability and the project's billed amount", async () => {
    const c = await client("USD");
    app.db
      .insert(schema.projects)
      .values({
        sourceId: "p-web",
        title: "Website",
        clientSourceId: c,
        active: true,
        projectType: "hourly_rate",
        billingMethod: "project_rate",
        rateAmount: "300",
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "t-1",
        projectSourceId: "p-web",
        clientSourceId: c,
        duration: 3600,
        startedAt: "2026-03-02T10:00:00",
        localStartedAt: "2026-03-02T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
    app.db
      .insert(schema.expenses)
      .values({
        sourceId: "x-1",
        projectSourceId: "p-web",
        clientSourceId: c,
        vendor: "Example Supplier",
        amount: "100.00",
        currencyCode: "USD",
        date: "2026-03-01",
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
      })
      .run();
    const inv = (
      await ok("POST", "resources/invoices", {
        clientSourceId: c,
        currencyCode: "USD",
        status: "sent",
        createDate: "2026-03-05",
        dueDate: "2026-03-05",
        lines: [
          { name: "Design", qty: 1, unitCost: 300, modernTimeEntries: ["t-1"] },
          { name: "Hosting", qty: 1, unitCost: 100, expenseSourceId: "x-1" },
        ],
      })
    ).sourceId as string;
    // As an import can store them: objects, not ids.
    app.sqlite
      .prepare(
        `UPDATE invoice_lines SET modern_time_entries_json = '[{"id":"t-1"}]' WHERE invoice_source_id = ? AND modern_time_entries_json != '[]'`,
      )
      .run(inv);
    app.sqlite
      .prepare("UPDATE time_entries SET invoice_source_id = ? WHERE source_id = 't-1'")
      .run(inv);

    const r = runReport(app.db, "profitability-summary", {
      start: "2026-01-01",
      end: "2026-12-31",
      currency: "USD",
    });
    expect(r.rows.find((row) => row.label === "Website")?.cells[2]).toBe(400);

    recomputeProjectTotals(app.db, "p-web");
    const project = app.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.sourceId, "p-web"))
      .get()!;
    expect(Number(project.billedAmount)).toBe(300);
  });
});

describe("#508 a pre-#459 fraction closes instead of moving", () => {
  it("won't move a ¥8,765.50 balance's fraction onto a whole ¥10,000 credit", async () => {
    const c = await client("JPY");
    const inv = await invoice(c, "JPY", "10000");
    const pay = await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1234",
      date: "2026-12-02",
    });
    // As the old code left it: a ¥1,234.50 payment, ¥8,765.50 due.
    app.sqlite
      .prepare("UPDATE payments SET amount = '1234.50' WHERE source_id = ?")
      .run(pay.sourceId);
    app.sqlite
      .prepare(
        "UPDATE invoices SET paid_amount = '1234.50', outstanding = '8765.50' WHERE source_id = ?",
      )
      .run(inv);
    const credit = await ok("POST", "resources/creditNotes", {
      clientSourceId: c,
      amount: 10000,
      currencyCode: "JPY",
      date: "2026-12-02",
      description: "Deposit",
      credit_type: "prepayment",
    });
    // The exact balance would leave the credit at ¥1,234.50: refused, pointing to an exact payment.
    const moved = await app.request("POST", `/api/resources/invoices/${inv}/actions/apply_credit`, {
      creditNoteSourceId: credit.sourceId,
      amount: "8765.50",
    });
    expect(moved.status).toBe(400);
    expect(String(moved.json.error)).toMatch(/payment of exactly 8765\.50 JPY/);
    // The default amount is the whole ¥8,765, leaving the credit whole and the 0.50 on the invoice…
    await ok("POST", `resources/invoices/${inv}/actions/apply_credit`, {
      creditNoteSourceId: credit.sourceId,
    });
    expect(Number(invoiceRow(inv).outstanding)).toBe(0.5);
    const after = app.db
      .select()
      .from(schema.creditNotes)
      .where(eq(schema.creditNotes.sourceId, credit.sourceId))
      .get()!;
    expect(Number(after.remainingAmount)).toBe(1235);
    // …where an exact payment closes it.
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "0.50",
      date: "2026-12-03",
    });
    expect(Number(invoiceRow(inv).outstanding)).toBe(0);
  });
});

describe("#508 a payment funded by a credit follows Apply Credit's rules", () => {
  /** A 0.50 ISK overpayment credit, as the old code could leave it. */
  async function iskResidueCredit(c: string) {
    const inv = await invoice(c, "ISK", "1000");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1001",
      date: "2026-12-02",
    });
    const [credit] = app.db.select().from(schema.creditNotes).all();
    app.sqlite
      .prepare(
        "UPDATE credit_notes SET amount = '0.50', remaining_amount = '0.50' WHERE source_id = ?",
      )
      .run(credit.sourceId);
    app.sqlite
      .prepare("UPDATE payments SET amount = '1000.50' WHERE invoice_source_id = ?")
      .run(inv);
    return credit.sourceId;
  }

  it("won't fund a 0.50 payment on a whole 100 ISK invoice from a 0.50 ISK credit", async () => {
    const c = await client("ISK");
    const credit = await iskResidueCredit(c);
    const whole = await invoice(c, "ISK", "100");
    for (const body of [{ amount: "0.50" }, {}]) {
      const res = await app.request("POST", "/api/resources/payments", {
        invoiceSourceId: whole,
        creditNoteSourceId: credit,
        fromCredit: true,
        type: "Credit",
        date: "2026-12-03",
        ...body,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(String(res.json.error)).toMatch(/Refund the credit's remaining 0\.50 ISK/);
    }
    expect(Number(invoiceRow(whole).outstanding)).toBe(100);

    // On an invoice with the same 0.50 due, both sides close: accepted.
    const inv2 = await invoice(c, "ISK", "500");
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv2,
      amount: "499",
      date: "2026-12-03",
    });
    app.sqlite
      .prepare("UPDATE invoices SET amount = '499.50', outstanding = '0.50' WHERE source_id = ?")
      .run(inv2);
    await ok("POST", "resources/payments", {
      invoiceSourceId: inv2,
      creditNoteSourceId: credit,
      fromCredit: true,
      type: "Credit",
      amount: "0.50",
      date: "2026-12-04",
    });
    expect(Number(invoiceRow(inv2).outstanding)).toBe(0);
  });

  it("won't fund ¥8,765.50 from a ¥10,000 credit, and defaults to the whole ¥8,765", async () => {
    const c = await client("JPY");
    const inv = await invoice(c, "JPY", "10000");
    const pay = await ok("POST", "resources/payments", {
      invoiceSourceId: inv,
      amount: "1234",
      date: "2026-12-02",
    });
    app.sqlite
      .prepare("UPDATE payments SET amount = '1234.50' WHERE source_id = ?")
      .run(pay.sourceId);
    app.sqlite
      .prepare(
        "UPDATE invoices SET paid_amount = '1234.50', outstanding = '8765.50' WHERE source_id = ?",
      )
      .run(inv);
    const credit = await ok("POST", "resources/creditNotes", {
      clientSourceId: c,
      amount: 10000,
      currencyCode: "JPY",
      date: "2026-12-02",
      description: "Deposit",
      credit_type: "prepayment",
    });
    const base = {
      invoiceSourceId: inv,
      creditNoteSourceId: credit.sourceId,
      fromCredit: true,
      type: "Credit",
      date: "2026-12-03",
    };
    const moved = await app.request("POST", "/api/resources/payments", {
      ...base,
      amount: "8765.50",
    });
    expect(moved.status).toBe(400);
    expect(String(moved.json.error)).toMatch(/payment of exactly 8765\.50 JPY/);
    const applied = await ok("POST", "resources/payments", base);
    expect(Number(applied.amount?.amount ?? applied.amount)).toBe(8765);
    expect(Number(invoiceRow(inv).outstanding)).toBe(0.5);
    const after = app.db
      .select()
      .from(schema.creditNotes)
      .where(eq(schema.creditNotes.sourceId, credit.sourceId))
      .get()!;
    expect(Number(after.remainingAmount)).toBe(1235);
  });
});
