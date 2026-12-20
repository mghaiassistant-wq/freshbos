/**
 * GET /api/online-payments/list: the Online Payments list matched to clients and invoices, filtered,
 * sorted and paged on the server, with the overview's totals (#488). And the record filters the
 * invoice page reads its credits, sent emails and audit entries with.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = (
    await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data;
  const other = (
    await app.request("POST", "/api/resources/clients", { organization: "Globex Ltd." })
  ).json.data;
  const invoice = (
    await app.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2025-02-01",
      lines: [{ name: "Work", qty: 1, unitCost: 500 }],
    })
  ).json.data;
  return { app, client, other, invoice };
}

describe("Online Payments list on the server", () => {
  it("pages, filters, sorts and totals stored gateway orders", async () => {
    const { app, client, other, invoice } = await setup();
    const insert = app.sqlite.prepare(
      `INSERT INTO online_payment_orders (source_id, invoice_source_id, client_source_id, gateway,
         charge_id, transaction_date, status, amount, fee_amount, currency_code, raw_json)
       VALUES (?, ?, ?, 'stripe', ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 0; i < 6; i += 1)
      insert.run(
        `ord-${i}`,
        i < 4 ? invoice.sourceId : null,
        i < 4 ? client.sourceId : other.sourceId,
        `ch_${i}`,
        `2025-03-0${i + 1}`,
        i === 5 ? "refunded" : "succeeded",
        "10.00",
        "0.59",
        i === 4 ? "EUR" : "USD",
        JSON.stringify(i === 5 ? { refunded_amount: "10.00", card_type: "visa" } : {}),
      );
    const list = async (qs: string) =>
      (await app.request("GET", `/api/online-payments/list?${qs}`)).json.data;

    const page = await list("limit=4");
    expect(page.total).toBe(6);
    expect(page.rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([
      "ord-5",
      "ord-4",
      "ord-3",
      "ord-2",
    ]);
    expect(page.rows[0]).toMatchObject({
      clientName: "Globex Ltd.",
      normalizedStatus: "Refunded",
      refundedAmount: "10.00",
      cardType: "visa",
    });
    expect(page.rows[2]).toMatchObject({
      clientName: "Acme Inc.",
      invoiceNumber: invoice.invoiceNumber,
    });
    expect(page.summary.statusCounts).toMatchObject({ All: 6, Succeeded: 5, Refunded: 1 });
    expect(page.summary.currencies).toEqual(["EUR", "USD"]);
    // Collected: succeeded only, per currency.
    expect(page.summary.totals).toEqual([
      { currency: "EUR", gross: 10, fees: 0.59, hasFees: true },
      { currency: "USD", gross: 40, fees: 2.36, hasFees: true },
    ]);

    expect((await list("limit=4&offset=4")).rows).toHaveLength(2);
    expect((await list("status=Refunded")).total).toBe(1);
    expect((await list("currency=EUR")).total).toBe(1);
    expect((await list("q=globex")).total).toBe(2);
    expect((await list(`q=${invoice.invoiceNumber}`)).total).toBe(4);
    expect((await list("q=ch_3")).total).toBe(1);
    expect((await list("dateFrom=2025-03-02&dateTo=2025-03-03")).total).toBe(2);
    expect((await list("dir=asc&limit=1")).rows[0].sourceId).toBe("ord-0");
    const all = await list("all=1&currency=USD");
    expect(all.rows).toHaveLength(5);
  });

  it("lists payments with gateway data when no orders are stored", async () => {
    const { app, invoice } = await setup();
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: invoice.sourceId,
      amount: 25,
      date: "2025-03-02",
      type: "Bank Transfer",
    });
    const pay = (
      await app.request("POST", "/api/resources/payments", {
        invoiceSourceId: invoice.sourceId,
        amount: 30,
        date: "2025-03-03",
        type: "Credit Card",
      })
    ).json.data;
    app.sqlite
      .prepare(
        "UPDATE payments SET gateway = 'stripe', transaction_id = 'ch_x' WHERE source_id = ?",
      )
      .run(pay.sourceId);
    const page = (await app.request("GET", "/api/online-payments/list?limit=30")).json.data;
    expect(page.total).toBe(1);
    expect(page.rows[0]).toMatchObject({
      paymentSourceId: pay.sourceId,
      chargeId: "ch_x",
      normalizedStatus: "Succeeded",
      clientName: "Acme Inc.",
    });
  });
});

describe("A record's own rows", () => {
  it("reads only an invoice's sent emails and only a client's credits", async () => {
    const { app, client, other, invoice } = await setup();
    const email = app.sqlite.prepare(
      `INSERT INTO sent_emails (source_id, client_source_id, entity_type, entity_source_id, to_email, subject, status, sent_at, raw_json)
       VALUES (?, ?, 'invoice', ?, 'jane@example.com', 'Invoice', 'sent', '2025-03-01T12:00:00Z', '{}')`,
    );
    email.run("em-1", client.sourceId, invoice.sourceId);
    email.run("em-2", client.sourceId, "another-invoice");
    const credit = app.sqlite.prepare(
      `INSERT INTO credit_notes (source_id, client_source_id, credit_number, amount, remaining_amount, currency_code, date, status, visibility_state, raw_json)
       VALUES (?, ?, ?, '10.00', '10.00', 'USD', '2025-03-01', 'created', 0, '{}')`,
    );
    credit.run("cn-1", client.sourceId, "1");
    credit.run("cn-2", other.sourceId, "2");

    const ids = async (url: string) =>
      ((await app.request("GET", url)).json.data as Array<{ sourceId: string }>).map(
        (r) => r.sourceId,
      );
    expect(await ids(`/api/resources/sentEmails?entitySourceId=${invoice.sourceId}`)).toEqual([
      "em-1",
    ]);
    expect(await ids(`/api/resources/sentEmails?clientSourceId=${client.sourceId}`)).toHaveLength(
      2,
    );
    expect(await ids(`/api/resources/creditNotes?clientSourceId=${client.sourceId}`)).toEqual([
      "cn-1",
    ]);
    const audit = app.sqlite.prepare(
      `INSERT INTO business_resources (endpoint_id, source_id, title, updated_at, raw_json)
       VALUES ('auditLogs', ?, 'Comment', '2025-03-01', ?)`,
    );
    audit.run("al-1", JSON.stringify({ invoiceid: invoice.sourceId }));
    audit.run("al-2", JSON.stringify({ entityType: "invoice", entitySourceId: invoice.sourceId }));
    // Names the invoice's id inside other text only: not about it.
    audit.run("al-3", JSON.stringify({ description: `See ${invoice.sourceId}` }));
    audit.run("al-4", JSON.stringify({ invoiceid: "another-invoice" }));
    expect(
      (await ids(`/api/resources/auditLogs?entitySourceId=${invoice.sourceId}`)).sort(),
    ).toEqual(["al-1", "al-2"]);
  });
});
