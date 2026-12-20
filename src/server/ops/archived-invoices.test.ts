/**
 * Archived invoices (#217). As in FreshBooks, archiving takes an invoice out of the lists but it
 * still counts in reports: an archived unpaid invoice is still owed. It is read-only until it is
 * unarchived, but a payment can still be recorded on it.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { eq } from "drizzle-orm";
import { invoices } from "../../db/schema";
import { runReport } from "../repositories/reports";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function withArchivedInvoice() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const call = opCaller(t, {});
  const client = await call("POST", "/api/resources/clients", "resources.create", {
    resource: "clients",
    body: { organization: "Acme Inc.", email: "jane@example.com" },
  });
  const clientSourceId = client.json.data.sourceId as string;
  const make = async (amount: number) => {
    const res = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId,
        status: "sent",
        createDate: "2024-01-01",
        dueDate: "2024-01-31",
        lines: [{ name: "Work", qty: 1, unitCost: amount }],
      },
    });
    expect(res.status).toBe(201);
    return res.json.data.sourceId as string;
  };
  const active = await make(100);
  const archived = await make(40);
  const put = (body: Record<string, unknown>, sourceId = archived) =>
    call("PUT", `/api/resources/invoices/${sourceId}`, "resources.update", {
      resource: "invoices",
      sourceId,
      body,
    });
  expect((await put({ visibilityState: 2 })).status).toBe(200);
  return { t, call, put, active, archived, clientSourceId };
}

describe("archived invoices", () => {
  it("still count as owed on the dashboard, the same as in Accounts Aging", async () => {
    const { t, call } = await withArchivedInvoice();
    const dash = await call("GET", "/api/dashboard", "dashboard.summary", {});
    expect(dash.status).toBe(200);
    expect(dash.json.outstandingInvoices.totalOutstanding).toBe(140);
    expect(dash.json.outstandingInvoices.totalOverdue).toBe(140);
    const aging = runReport(t.db, "accounts-aging", {});
    const total = aging.summaryCards?.find((c) => c.label === "Total Outstanding")?.value;
    expect(Number(total)).toBe(140);
  });

  it("keeps the dashboard's invoiced and paid totals consistent with outstanding", async () => {
    const { call } = await withArchivedInvoice();
    const dash = await call("GET", "/api/dashboard", "dashboard.summary", {});
    const usd = dash.json.byCurrency.USD;
    expect(usd.outstanding).toBe(140);
    // Archiving doesn't take an invoice out of what was invoiced.
    expect(usd.invoicedTotal).toBe(140);
    expect(usd.paid).toBe(0);
  });

  it("refuses edits until unarchived, including a save from a stale edit page", async () => {
    const { put } = await withArchivedInvoice();
    const stale = await put({
      lines: [{ name: "Work", qty: 2, unitCost: 40 }],
      notes: "edited",
      visibilityState: 0,
    });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.json)).toMatch(/archived.*Unarchive it first/);

    expect((await put({ visibilityState: 0 })).status).toBe(200);
    expect((await put({ notes: "edited" })).status).toBe(200);
  });

  it("still takes a payment", async () => {
    const { call, archived } = await withArchivedInvoice();
    const pay = await call("POST", "/api/resources/payments", "resources.create", {
      resource: "payments",
      body: { invoiceSourceId: archived, amount: 40, date: "2024-02-01" },
    });
    expect(pay.status).toBe(201);
    const inv = await call("GET", `/api/resources/invoices/${archived}`, "resources.get", {
      resource: "invoices",
      sourceId: archived,
    });
    expect(Number(inv.json.data.outstanding)).toBe(0);
    expect(inv.json.data.visibilityState).toBe(2);
  });

  it("lets a payment on it be edited from the Payments page (#360)", async () => {
    const { call, archived } = await withArchivedInvoice();
    const pay = await call("POST", "/api/resources/payments", "resources.create", {
      resource: "payments",
      body: { invoiceSourceId: archived, amount: 30, date: "2024-02-01" },
    });
    const paymentId = pay.json.data.sourceId as string;
    // The page's invoice list leaves archived invoices out, so the edit reads the invoice itself.
    const list = await call("GET", "/api/resources/invoices", "resources.list", {
      resource: "invoices",
    });
    expect(list.json.data.map((i: { sourceId: string }) => i.sourceId)).not.toContain(archived);
    const inv = await call("GET", `/api/resources/invoices/${archived}`, "resources.get", {
      resource: "invoices",
      sourceId: archived,
    });
    expect(inv.status).toBe(200);
    expect(Number(inv.json.data.outstanding)).toBe(10);
    const loaded = await call("GET", `/api/resources/payments/${paymentId}`, "resources.get", {
      resource: "payments",
      sourceId: paymentId,
    });
    const edit = await call("PUT", `/api/resources/payments/${paymentId}`, "resources.update", {
      resource: "payments",
      sourceId: paymentId,
      body: { amount: "40.00", expectedVersion: loaded.json.version },
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(200);
    const after = await call("GET", `/api/resources/invoices/${archived}`, "resources.get", {
      resource: "invoices",
      sourceId: archived,
    });
    expect(Number(after.json.data.outstanding)).toBe(0);
  });

  it("refuses Send, Mark as Sent and the share link until unarchived (#242)", async () => {
    const { t, call, clientSourceId } = await withArchivedInvoice();
    const created = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId,
        createDate: "2024-01-01",
        lines: [{ name: "Work", qty: 1, unitCost: 25 }],
      },
    });
    const draft = created.json.data.sourceId as string;
    expect(
      (await t.request("PUT", `/api/resources/invoices/${draft}`, { visibilityState: 2 })).status,
    ).toBe(200);
    for (const action of ["mark_sent", "share_link", "send_by_email"]) {
      const res = await t.request("POST", `/api/resources/invoices/${draft}/actions/${action}`, {
        clientSourceId,
      });
      expect(res.status, action).toBe(409);
      expect(JSON.stringify(res.json), action).toMatch(/archived.*Unarchive it first/);
    }
    const row = t.db.select().from(invoices).where(eq(invoices.sourceId, draft)).get();
    expect(row?.status).toBe("draft");
    expect(row?.visibilityState).toBe(2);

    // Unarchived, it can be marked sent again.
    expect(
      (await t.request("PUT", `/api/resources/invoices/${draft}`, { visibilityState: 0 })).status,
    ).toBe(200);
    expect(
      (await t.request("POST", `/api/resources/invoices/${draft}/actions/mark_sent`, {})).status,
    ).toBe(200);
  });

  it("Accounts Aging leaves out the same invoices the dashboard does (#242)", async () => {
    const { t, call, active } = await withArchivedInvoice();
    // Sent, but its v3 status still says draft: not a receivable on the dashboard, nor in Aging.
    t.db.update(invoices).set({ v3Status: "draft" }).where(eq(invoices.sourceId, active)).run();
    const dash = await call("GET", "/api/dashboard", "dashboard.summary", {});
    expect(dash.json.outstandingInvoices.totalOutstanding).toBe(40);
    const aging = runReport(t.db, "accounts-aging", {});
    const total = aging.summaryCards?.find((c) => c.label === "Total Outstanding")?.value;
    expect(Number(total)).toBe(40);
  });
});
