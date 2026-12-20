/**
 * #735: payment terms. The business's default (Settings → Invoices) and a client's own set the due
 * date of new invoices, converted estimates, invoices from time and new recurring templates.
 * Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { addIsoDays } from "../shared/late-payments";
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
  return String(client.json.data.sourceId);
}

const newInvoice = async (body: Record<string, unknown>) => {
  const res = await t!.request("POST", "/api/resources/invoices", { lines: LINES, ...body });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as { createDate: string; dueDate: string };
};
const daysToDue = (inv: { createDate: string; dueDate: string }) =>
  (Date.parse(inv.dueDate.slice(0, 10)) - Date.parse(inv.createDate.slice(0, 10))) / 86_400_000;

describe("payment terms (#735)", () => {
  it("defaults to Net 30, then follows the business's setting and the client's own", async () => {
    const clientSourceId = await setup();
    expect(daysToDue(await newInvoice({ clientSourceId }))).toBe(30);

    const saved = await t!.request("PUT", "/api/settings/invoices", { paymentTermsDays: 15 });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(daysToDue(await newInvoice({ clientSourceId }))).toBe(15);
    const profile = await t!.request("GET", "/api/business-profile");
    expect(profile.json.paymentTermsDays ?? profile.json.data?.paymentTermsDays).toBe(15);

    // The client's own terms win; clearing them goes back to the business's.
    expect(
      (await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { paymentTermsDays: 0 }))
        .status,
    ).toBe(200);
    expect(daysToDue(await newInvoice({ clientSourceId }))).toBe(0);
    await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { paymentTermsDays: null });
    expect(daysToDue(await newInvoice({ clientSourceId }))).toBe(15);

    // A due date sent, or FreshBooks' due_offset_days, still wins.
    expect(
      (await newInvoice({ clientSourceId, createDate: "2026-03-01", dueDate: "2026-03-10" }))
        .dueDate,
    ).toMatch(/^2026-03-10/);
    expect(
      (await newInvoice({ clientSourceId, createDate: "2026-03-01", due_offset_days: 45 })).dueDate,
    ).toMatch(/^2026-04-15/);
    // An issue date sent moves the default due date with it.
    expect(
      (await newInvoice({ clientSourceId, createDate: "2026-03-01" })).dueDate.slice(0, 10),
    ).toBe(addIsoDays("2026-03-01", 15));
  });

  it("refuses terms that aren't 0 to 365 whole days", async () => {
    const clientSourceId = await setup();
    expect(
      (await t!.request("PUT", "/api/settings/invoices", { paymentTermsDays: 400 })).status,
    ).toBe(400);
    expect(
      (await t!.request("PUT", "/api/settings/invoices", { paymentTermsDays: "net" })).status,
    ).toBe(400);
    expect(
      (
        await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, {
          paymentTermsDays: -1,
        })
      ).status,
    ).toBe(400);
  });

  it("converted estimates and new recurring templates use the client's terms", async () => {
    const clientSourceId = await setup();
    await t!.request("PUT", `/api/resources/clients/${clientSourceId}`, { paymentTermsDays: 7 });
    const est = await t!.request("POST", "/api/resources/estimates", {
      clientSourceId,
      lines: LINES,
      status: "sent",
    });
    const conv = await t!.request(
      "POST",
      `/api/resources/estimates/${est.json.data.sourceId}/actions/convert_to_invoice`,
      {},
    );
    expect(conv.status, JSON.stringify(conv.json)).toBe(200);
    const inv = (await t!.request("GET", `/api/resources/invoices/${conv.json.invoiceSourceId}`))
      .json.data;
    expect(daysToDue(inv)).toBe(7);

    const tpl = await t!.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      frequency: "m",
      lines: [{ name: "Retainer", qty: 1, unit_cost: { amount: "100.00" } }],
      nextDate: "2099-01-01",
    });
    expect(tpl.status, JSON.stringify(tpl.json)).toBe(201);
    expect(tpl.json.data.rawJson.due_offset_days).toBe(7);
  });
});
