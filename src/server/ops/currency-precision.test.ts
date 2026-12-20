/**
 * Whole-unit currencies on the server (R5 payments bug 2, #380): JPY and UGX documents total whole
 * units, and payments, credits and charges in them refuse decimals.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup(currencyCode: string) {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", { organization: "Acme Inc.", currencyCode })
  ).json.data;
  const invoice = (
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode,
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: "1234", taxName1: "VAT", taxPercent1: 18 }],
    })
  ).json.data;
  return { t, client, invoice };
}

describe("whole-unit currencies", () => {
  it("rounds a UGX invoice's tax to whole units, so its total can be charged exactly", async () => {
    const { invoice } = await setup("UGX");
    expect(invoice.currencyCode).toBe("UGX");
    expect(invoice.amount).toBe("1456.00");
  });

  it("keeps cents in USD", async () => {
    const { invoice } = await setup("USD");
    expect(invoice.amount).toBe("1456.12");
  });

  it("refuses a JPY payment with decimals, on create and edit", async () => {
    const { t, invoice } = await setup("JPY");
    expect(invoice.amount).toBe("1456.00");
    const base = { invoiceSourceId: invoice.sourceId, type: "Cash", date: "2026-12-01" };
    const bad = await t.request("POST", "/api/resources/payments", { ...base, amount: "1234.50" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/JPY amounts are whole numbers/);
    const ok = await t.request("POST", "/api/resources/payments", { ...base, amount: "1000" });
    expect(ok.status).toBe(201);
    const url = `/api/resources/payments/${ok.json.data.sourceId}`;
    expect((await t.request("PUT", url, { amount: 100.5 })).status).toBe(400);
    expect((await t.request("PUT", url, { amount: 456 })).status).toBe(200);
  });

  it("re-rounds an invoice moved to JPY", async () => {
    const { t, invoice } = await setup("USD");
    const res = await t.request("PUT", `/api/resources/invoices/${invoice.sourceId}`, {
      currencyCode: "JPY",
    });
    expect(res.status).toBe(200);
    expect(res.json.data.amount).toBe("1456.00");
  });
});
