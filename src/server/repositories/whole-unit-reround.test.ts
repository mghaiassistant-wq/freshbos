// Open whole-unit invoices made before #459 are re-rounded at startup, so Checkout charges them
// exactly; paid, deleted and locked ones keep their numbers.
import { afterEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { reroundOpenWholeUnitInvoices } from "./whole-unit-reround";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

/** A UGX invoice for 1,234 + 18% VAT, stored as it was before whole-unit rounding: 1,456.12. */
async function oldInvoice(app: ReturnType<typeof createTestApp>, createDate = "2026-12-01") {
  const client = (
    await app.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      currencyCode: "UGX",
    })
  ).json.data;
  const inv = (
    await app.request("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      currencyCode: "UGX",
      status: "sent",
      createDate,
      dueDate: createDate,
      lines: [{ name: "Work", qty: 1, unitCost: "1234", taxName1: "VAT", taxPercent1: 18 }],
    })
  ).json.data;
  app.sqlite
    .prepare("UPDATE invoices SET amount = '1456.12', outstanding = '1456.12' WHERE source_id = ?")
    .run(inv.sourceId);
  app.sqlite
    .prepare("UPDATE invoice_lines SET tax_amount_1 = '222.12' WHERE invoice_source_id = ?")
    .run(inv.sourceId);
  return inv.sourceId as string;
}

const get = async (id: string) =>
  (await t!.request("GET", `/api/resources/invoices/${id}`)).json.data;

it("re-rounds open UGX invoices and their balance, leaving paid and locked ones alone", async () => {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const open = await oldInvoice(t);
  const partly = await oldInvoice(t);
  const pay = await t.request("POST", "/api/resources/payments", {
    invoiceSourceId: partly,
    amount: "500",
    type: "Cash",
    date: "2026-12-02",
  });
  expect(pay.status).toBe(201);
  const locked = await oldInvoice(t, "2025-01-15");
  t.sqlite
    .prepare("UPDATE invoices SET payment_status = 'paid' WHERE source_id = ?")
    .run(await oldInvoice(t));
  await t.request("PUT", "/api/settings/accounting", { financialLockDate: "2025-12-31" });

  const changed = reroundOpenWholeUnitInvoices(t.db);
  expect(changed.sort()).toEqual([open, partly].sort());
  expect((await get(open)).amount).toBe("1456.00");
  expect((await get(open)).outstanding).toBe("1456.00");
  expect((await get(open)).lines[0].taxAmount1).toBe("222.00");
  expect((await get(partly)).outstanding).toBe("956.00");
  expect((await get(partly)).paymentStatus).toBe("partial");
  // Nothing left to do on the next start.
  expect(reroundOpenWholeUnitInvoices(t.db)).toEqual([]);
  expect(
    (
      t.sqlite.prepare("SELECT amount FROM invoices WHERE source_id = ?").get(locked) as {
        amount: string;
      }
    ).amount,
  ).toBe("1456.12");
});
