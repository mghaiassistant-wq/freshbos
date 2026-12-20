/**
 * A payment recorded through the API or MCP is recorded by hand, whatever `gateway` it names
 * (#360, reported by tommyent): only Freshbos' Stripe and PayPal code records online payments.
 * Before, `gateway: "Stripe"` made a payment with no charge behind it that could never be
 * edited, deleted or refunded.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { migrateDatabase } from "../../db/migrations";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("a payment created through the API with a gateway", () => {
  it("is recorded by hand, so it can be edited and deleted", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const call = opCaller(t, {});
    const client = await call("POST", "/api/resources/clients", "resources.create", {
      resource: "clients",
      body: { organization: "Globex", email: "jane@example.com" },
    });
    const inv = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId: client.json.data.sourceId,
        status: "sent",
        createDate: "2024-01-01",
        dueDate: "2024-01-31",
        lines: [{ name: "Work", qty: 1, unitCost: 1000 }],
      },
    });
    const invoiceSourceId = inv.json.data.sourceId as string;
    const created = await call("POST", "/api/resources/payments", "resources.create", {
      resource: "payments",
      body: {
        invoiceSourceId,
        amount: 1000,
        date: "2024-01-10",
        type: "Credit Card",
        gateway: "Stripe",
      },
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.data.sourceId as string;
    expect(created.json.data.gateway ?? null).toBeNull();

    const put = await call("PUT", `/api/resources/payments/${sourceId}`, "resources.update", {
      resource: "payments",
      sourceId,
      body: { amount: 900 },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data.amount).toBe("900.00");

    const del = await call("DELETE", `/api/resources/payments/${sourceId}`, "resources.delete", {
      resource: "payments",
      sourceId,
    });
    expect(del.status, JSON.stringify(del.json)).toBe(200);
    const after = await call("GET", `/api/resources/invoices/${invoiceSourceId}`, "resources.get", {
      resource: "invoices",
      sourceId: invoiceSourceId,
    });
    expect(after.json.data.outstanding).toBe("1000.00");
  });

  it("made before #388 is unlocked by migration 42; a real Stripe payment stays locked", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const call = opCaller(t, {});
    const client = await call("POST", "/api/resources/clients", "resources.create", {
      resource: "clients",
      body: { organization: "Globex", email: "jane@example.com" },
    });
    const inv = await call("POST", "/api/resources/invoices", "resources.create", {
      resource: "invoices",
      body: {
        clientSourceId: client.json.data.sourceId,
        status: "sent",
        createDate: "2024-01-01",
        dueDate: "2024-01-31",
        lines: [{ name: "Work", qty: 1, unitCost: 1000 }],
      },
    });
    const invoiceSourceId = inv.json.data.sourceId as string;
    const pay = async (amount: number) =>
      (
        await call("POST", "/api/resources/payments", "resources.create", {
          resource: "payments",
          body: { invoiceSourceId, amount, date: "2024-01-10", type: "Credit Card" },
        })
      ).json.data.sourceId as string;
    const apiPayment = await pay(100);
    const realPayment = await pay(200);
    // As they were before #388: the API one kept its gateway; the real one has its Stripe order.
    const db = t.sqlite;
    db.prepare(
      `UPDATE payments SET gateway = 'Stripe', raw_json = json_set(raw_json, '$.gateway', 'Stripe') WHERE source_id = ?`,
    ).run(apiPayment);
    db.prepare(
      `UPDATE payments SET gateway = 'Stripe', note = 'Paid online (Stripe pi_test1)' WHERE source_id = ?`,
    ).run(realPayment);
    db.prepare(
      `INSERT INTO online_payment_orders (source_id, payment_source_id, invoice_source_id, gateway, charge_id, amount, currency_code, raw_json)
       VALUES ('stripe-cs_test1', ?, ?, 'Stripe', 'pi_test1', '200.00', 'USD', '{}')`,
    ).run(realPayment, invoiceSourceId);
    const edit = (sourceId: string) =>
      call("PUT", `/api/resources/payments/${sourceId}`, "resources.update", {
        resource: "payments",
        sourceId,
        body: { amount: 50 },
      });
    expect((await edit(apiPayment)).status).toBe(409);

    db.prepare("DELETE FROM schema_migrations WHERE id = 42").run();
    expect(migrateDatabase(db)).toEqual(["42_unlock_api_payments_without_gateway_charge"]);

    const put = await edit(apiPayment);
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.data.amount).toBe("50.00");
    expect(put.json.data.gateway ?? null).toBeNull();
    expect(put.json.data.note).toContain('gateway "Stripe"');
    expect((await edit(realPayment)).status).toBe(409);
    const del = await call("DELETE", `/api/resources/payments/${realPayment}`, "resources.delete", {
      resource: "payments",
      sourceId: realPayment,
    });
    expect(del.status).not.toBe(200);
  });
});
