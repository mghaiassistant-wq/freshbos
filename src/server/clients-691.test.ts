/**
 * #691: a deleted client can't be invoiced until restored, their recurring templates leave MRR,
 * and a client's email must be an address on every way in. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReport } from "./repositories/reports";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const LINES = [{ name: "Design", qty: 1, unitCost: 100 }];

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = await t.request("POST", "/api/resources/clients", {
    organization: "Acme Inc.",
    email: "jane@example.com",
  });
  expect(client.status).toBe(201);
  return { t, clientSourceId: String(client.json.data.sourceId) };
}

describe("deleted clients (#691)", () => {
  it("refuses new invoices and estimates for a deleted client until it's restored", async () => {
    const { clientSourceId } = await setup();
    const other = await t!.request("POST", "/api/resources/clients", { organization: "Globex" });
    const invoice = await t!.request("POST", "/api/resources/invoices", {
      clientSourceId: other.json.data.sourceId,
      lines: LINES,
    });
    expect(invoice.status).toBe(201);
    expect((await t!.request("DELETE", `/api/resources/clients/${clientSourceId}`)).status).toBe(
      200,
    );

    const inv = await t!.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: LINES,
    });
    expect(inv.status).toBe(409);
    expect(String(inv.json.error)).toMatch(/deleted/);
    const est = await t!.request("POST", "/api/resources/estimates", {
      clientSourceId,
      lines: LINES,
    });
    expect(est.status).toBe(409);
    // Moving an invoice to the deleted client is refused too.
    const move = await t!.request("PUT", `/api/resources/invoices/${invoice.json.data.sourceId}`, {
      clientSourceId,
    });
    expect(move.status).toBe(409);

    // Archived clients can still be invoiced, as in FreshBooks.
    await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { visibilityState: 2 });
    expect(
      (await t!.request("POST", "/api/resources/invoices", { clientSourceId, lines: LINES }))
        .status,
    ).toBe(201);
  });

  it("leaves MRR with a deleted client's recurring template, and returns on restore", async () => {
    const { clientSourceId } = await setup();
    const tpl = await t!.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      frequency: "m",
      lines: [{ name: "Retainer", qty: 1, unit_cost: { amount: "100.00" } }],
      nextDate: "2099-01-01",
    });
    expect(tpl.status, JSON.stringify(tpl.json)).toBe(201);
    const today = new Date().toISOString().slice(0, 10);
    const mrr = () => {
      const report = runReport(t!.db, "recurring-revenue", {
        start: today,
        end: today,
        currency: "USD",
      });
      return report.rows.find((r) => r.kind === "total")!.cells[4];
    };
    expect(mrr()).toBe(100);
    await t!.request("DELETE", `/api/resources/clients/${clientSourceId}`);
    expect(mrr()).toBe(0);
    await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { visibilityState: 0 });
    expect(mrr()).toBe(100);
  });
});

describe("client email (#691)", () => {
  it("refuses an email that isn't an address on create and update", async () => {
    const { clientSourceId } = await setup();
    const bad = await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, {
      email: "not-an-email",
    });
    expect(bad.status).toBe(400);
    const created = await t!.request("POST", "/api/resources/clients", {
      organization: "Initech",
      email: "nope",
    });
    expect(created.status).toBe(400);
    // Clearing it, or a real address, is fine.
    expect(
      (await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { email: "" })).status,
    ).toBe(200);
    expect(
      (
        await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, {
          email: "billing@example.com",
        })
      ).status,
    ).toBe(200);
  });
});
