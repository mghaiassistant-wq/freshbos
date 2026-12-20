/**
 * GET /api/payments/list: the Invoice Payments and Checkout Link Payments lists filtered, sorted and
 * paged on the server (src/shared/payment-list.ts), each row with its client's name and invoice number.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("Payments list on the server", () => {
  it("pages, searches, filters and sorts invoice payments", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const inv = (
        await app.request("POST", "/api/resources/invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          createDate: "2025-02-01",
          lines: [{ name: "Work", qty: 1, unitCost: 500 }],
        })
      ).json.data;
      const pay = await app.request("POST", "/api/resources/payments", {
        invoiceSourceId: inv.sourceId,
        amount: 10 + i,
        date: `2025-03-0${i + 1}`,
        type: i % 2 ? "Check" : "Bank Transfer",
        note: i === 3 ? "Paid through the checkout link" : "",
      });
      made.push(pay.json.data.sourceId);
    }
    await app.request("DELETE", `/api/resources/payments/${made[6]}`);

    const list = async (qs: string) =>
      (await app.request("GET", `/api/payments/list?${qs}`)).json.data;
    const page = await list("limit=4");
    expect(page.total).toBe(6);
    expect(page.rows).toHaveLength(4);
    expect(page.rows[0]).toMatchObject({
      clientName: "Acme Inc.",
      invoiceNumber: expect.any(String),
    });
    // Newest payment date first.
    expect(page.rows.map((r: { date: string }) => r.date)).toEqual([
      "2025-03-06",
      "2025-03-05",
      "2025-03-04",
      "2025-03-03",
    ]);
    expect((await list("method=Check")).total).toBe(3);
    expect((await list("q=checkout")).total).toBe(1);
    expect((await list("checkout=1")).total).toBe(1);
    expect((await list("dateFrom=2025-03-03&dateTo=2025-03-04")).total).toBe(2);
    expect((await list("view=deleted")).rows.map((r: { sourceId: string }) => r.sourceId)).toEqual([
      made[6],
    ]);
    const byAmount = await list("sort=amount&dir=asc&limit=2");
    expect(byAmount.rows.map((r: { amount: string }) => Number(r.amount))).toEqual([10, 11]);
    const every = await list("all=1");
    expect(every.rows).toHaveLength(6);
    expect(every.rows[0]).toMatchObject({
      note: expect.any(String),
      gatewayName: expect.any(String),
    });
  });

  it("accepts Other payments and lists stored older payment types for the filter", async () => {
    t = createTestApp();
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    const app = t;
    const client = (
      await app.request("POST", "/api/resources/clients", { organization: "Acme Inc." })
    ).json.data;
    const inv = (
      await app.request("POST", "/api/resources/invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2025-02-01",
        lines: [{ name: "Work", qty: 1, unitCost: 500 }],
      })
    ).json.data;

    const otherPay = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: 100,
      date: "2025-03-10",
      type: "Other",
      note: "Zelle",
    });
    expect(otherPay.status).toBe(201);
    expect(otherPay.json.data).toMatchObject({ type: "Other", note: "Zelle" });

    const visaPay = await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: 50,
      date: "2025-03-11",
      type: "VISA",
    });
    expect(visaPay.status).toBe(201);

    const list = async (qs: string) =>
      (await app.request("GET", `/api/payments/list?${qs}`)).json.data;
    const filteredOther = await list("method=Other");
    expect(filteredOther.total).toBe(1);
    expect(filteredOther.rows[0]).toMatchObject({ type: "Other", note: "Zelle" });
    // Stored methods come from all visible payments, so filtering by Other still offers VISA.
    expect(filteredOther.methods).toEqual(["Other", "VISA"]);

    const filteredVisa = await list("method=VISA");
    expect(filteredVisa.total).toBe(1);
    expect(filteredVisa.rows[0]).toMatchObject({ type: "VISA" });
  });
});
