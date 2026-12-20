// #427 (reported by tommyent): a payment can't be duplicated (a copy of a Stripe payment kept its
// gateway and became a second "online" payment and an Overpayment credit). Fictional data only.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => app.close());

it("refuses to duplicate a payment, online or recorded by hand", async () => {
  const client = (await app.request("POST", "/api/resources/clients", { organization: "Globex" }))
    .json.data;
  const inv = (
    await app.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      lines: [{ name: "Consulting", qty: 1, unitCost: 1000 }],
    })
  ).json.data;
  const pay = (
    await app.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv.sourceId,
      amount: "1000.00",
      date: "2026-03-01",
    })
  ).json.data;
  const res = await app.request(
    "POST",
    `/api/resources/payments/${pay.sourceId}/actions/duplicate`,
    {},
  );
  expect(res.status).toBe(400);
  expect(String(res.json.error)).toMatch(/can't be duplicated/);
  expect(app.db.select().from(schema.payments).all()).toHaveLength(1);
  expect(app.db.select().from(schema.creditNotes).all()).toHaveLength(0);
});
