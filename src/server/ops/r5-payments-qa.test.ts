/**
 * Round 5 payments QA: impossible payment dates are refused (bug 4), a client's online payment that
 * couldn't start tells the owner why (bug 6), and deleted payments are listed for Restore (bug 5).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { checkoutFailedNotification } from "./domain-activity";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc." }))
    .json.data;
  const invoice = (
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      lines: [{ name: "Work", qty: 1, unitCost: "500.00" }],
    })
  ).json.data;
  return { t, client, invoice };
}

describe("payment dates", () => {
  it("refuses days that don't exist, on create and edit, and keeps leap days", async () => {
    const { t, invoice } = await setup();
    const base = { invoiceSourceId: invoice.sourceId, amount: 1, type: "Cash" };
    for (const date of ["2027-02-29", "2026-11-31", "2026-04-31"]) {
      const res = await t.request("POST", "/api/resources/payments", { ...base, date });
      expect(res.status, date).toBe(400);
      expect(res.json.error, date).toMatch(/isn't a real date/);
    }
    const ok = await t.request("POST", "/api/resources/payments", { ...base, date: "2028-02-29" });
    expect(ok.status).toBe(201);
    expect(ok.json.data.date).toBe("2028-02-29");
    const url = `/api/resources/payments/${ok.json.data.sourceId}`;
    expect((await t.request("PUT", url, { date: "2027-02-29" })).status).toBe(400);
  });
});

describe("deleted payments", () => {
  it("are listed with includeDeleted, as visibilityState 1, and can be restored", async () => {
    const { t, invoice } = await setup();
    const p = (
      await t.request("POST", "/api/resources/payments", {
        invoiceSourceId: invoice.sourceId,
        amount: "100.00",
        type: "Cash",
        date: "2026-12-01",
      })
    ).json.data;
    expect((await t.request("DELETE", `/api/resources/payments/${p.sourceId}`)).status).toBe(200);
    const active = (await t.request("GET", "/api/resources/payments")).json.data;
    expect(active.some((r: { sourceId: string }) => r.sourceId === p.sourceId)).toBe(false);
    const all = (
      await t.request("GET", "/api/resources/payments?includeArchived=true&includeDeleted=true")
    ).json.data;
    const deleted = all.find((r: { sourceId: string }) => r.sourceId === p.sourceId);
    expect(Number(deleted.visibilityState)).toBe(1);
    const restored = await t.request("PUT", `/api/resources/payments/${p.sourceId}`, {
      visibilityState: 0,
    });
    expect(restored.status).toBe(200);
    expect(Number(restored.json.data.visibilityState ?? 0)).toBe(0);
  });
});

describe("checkout failed notification", () => {
  it("says the Stripe account can't take the currency", () => {
    const n = checkoutFailedNotification({
      invoiceNumber: "0000164",
      currencyCode: "KWD",
      message:
        "Stripe: Invalid currency: kwd. Your account currently supports these currencies: usd, cad.",
    });
    expect(n.title).toBe("A client's online payment couldn't be started for invoice 0000164");
    expect(n.message).toMatch(/^Your Stripe account can't take payments in KWD\./);
    expect(n.message).toMatch(/Stripe said: Invalid currency: kwd/);
  });

  it("passes on any other reason, and never leaves the message empty", () => {
    expect(checkoutFailedNotification({ message: "Stripe: No such price" }).message).toBe(
      "Stripe said: No such price",
    );
    expect(checkoutFailedNotification({}).message).toMatch(/Stripe didn't say why/);
  });
});
