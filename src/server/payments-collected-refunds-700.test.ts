// #700: Payments Collected is cash basis, as in FreshBooks. A refund made on a later day shows as
// money going out on that day; the payment (and its tip) stay on their own date at what was
// received, so a past period's total doesn't change. Through a signed Stripe webhook, Stripe's
// refunds and the real report route. Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTypedResource } from "./repositories/resources";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_collected_700";
const DAY = 86_400;
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type Row = { kind: string; label: string; cells: Array<string | number> };
type ReportJson = { rows: Row[]; summaryCards: Array<{ label: string; value: number }> };

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "payment-options", { allowTips: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: "USD",
    })
  ).json.data;
  const invoiceSourceId = String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        currencyCode: "USD",
        status: "sent",
        createDate: "2026-01-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: "100.00" }],
      }) as Record<string, unknown>
    ).sourceId,
  );
  let events = 0;
  const webhook = (type: string, object: Record<string, unknown>) => {
    const event = { id: `evt_${++events}`, type, data: { object } };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  // $100.00 invoice paid with a $10.00 tip: a 100.00 payment and 10.00 of Tips income.
  const paid = await webhook("checkout.session.completed", {
    id: "cs_1",
    payment_status: "paid",
    amount_total: 11000,
    currency: "usd",
    payment_intent: "pi_1",
    metadata: {
      freshbos_kind: "invoice",
      freshbos_business: "primary",
      invoice_source_id: invoiceSourceId,
      tip_amount: "10.00",
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const payment = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;

  // Stripe's refunds for pi_1, made in the Stripe dashboard on later days.
  const refunds: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/refunds")
        return Response.json({ object: "list", has_more: false, data: [...refunds].reverse() });
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  const refundInStripe = async (amount: number, daysLater: number) => {
    refunds.push({
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency: "usd",
      payment_intent: "pi_1",
      status: "succeeded",
      reason: null,
      created: Math.floor(Date.now() / 1000) + daysLater * DAY,
      metadata: {},
    });
    const res = await webhook("charge.refunded", {
      id: "ch_1",
      object: "charge",
      payment_intent: "pi_1",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // The day the refund was recorded on (the business's timezone).
    const kept = (payment().rawJson as { stripe_refunds: Array<{ id: string; date: string }> })
      .stripe_refunds;
    return kept.find((r) => r.id === `re_${refunds.length}`)!.date;
  };
  const report = async (start: string, end: string, paymentFor = "") => {
    const res = await t.request(
      "GET",
      `/api/reports/payments-collected?start=${start}&end=${end}&currency=USD${paymentFor ? `&paymentFor=${paymentFor}` : ""}`,
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const json = res.json as ReportJson;
    const card = (label: string) => json.summaryCards.find((c) => c.label === label)?.value;
    return {
      total: card("Total Collected"),
      count: card("Payment Count"),
      refunded: card("Refunded"),
      // Date, Payment For, Method, Amount.
      lines: json.rows
        .filter((r) => r.kind === "line")
        .map((r) => [r.label, r.cells[1], r.cells[3], r.cells[5]]),
    };
  };
  return { t, payment, refundInStripe, report, paidOn: payment().date! };
}

describe("Payments Collected shows a refund on the refund's date (#700)", () => {
  it("keeps the payment's day and lists partial and full refunds on their own days", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    const before = await s.report(d0, d0);
    expect(before.total).toBe(110);
    expect(before.count).toBe(2);

    // A partial refund two days later comes off the invoice part.
    const d1 = await s.refundInStripe(3000, 2);
    expect(d1 > d0).toBe(true);
    expect(s.payment().amount).toBe("70.00");
    // The payment's own day is unchanged: 100.00 + the 10.00 tip.
    expect(await s.report(d0, d0)).toEqual(before);
    const day1 = await s.report(d1, d1);
    expect(day1.lines).toEqual([[d1, "Invoice", "Refund", -30]]);
    expect(day1.total).toBe(-30);
    expect(day1.count).toBe(0);
    expect(day1.refunded).toBe(30);

    // The rest, later: 70.00 off the payment and the 10.00 tip goes back too.
    const d2 = await s.refundInStripe(8000, 5);
    expect(s.payment().amount).toBe("0.00");
    expect(await s.report(d0, d0)).toEqual(before);
    const day2 = await s.report(d2, d2);
    expect(day2.lines).toEqual(
      expect.arrayContaining([
        [d2, "Invoice", "Refund", -70],
        [d2, "Other Income", "Refund", -10],
      ]),
    );
    expect(day2.total).toBe(-80);

    // Over the whole range: received, then given back.
    const all = await s.report(d0, d2);
    expect(all.total).toBe(0);
    expect(all.count).toBe(2);
    expect(all.refunded).toBe(110);
    expect(all.lines).toHaveLength(5);

    // Payment For filters the refund lines with their payment or income.
    expect((await s.report(d0, d2, "invoice")).total).toBe(0);
    expect((await s.report(d0, d2, "invoice")).lines).toHaveLength(3);
    expect((await s.report(d2, d2, "other-income")).lines).toEqual([
      [d2, "Other Income", "Refund", -10],
    ]);
  });

  it("shows a full refund made the same day as the payment and the refund line", async () => {
    const s = await setup();
    const d = await s.refundInStripe(11000, 0);
    const r = await s.report(s.paidOn, d);
    expect(r.total).toBe(0);
    expect(r.count).toBe(2);
    expect(r.lines).toEqual(
      expect.arrayContaining([
        [s.paidOn, "Invoice", "Credit Card", 100],
        [d, "Invoice", "Refund", -100],
        [d, "Other Income", "Refund", -10],
      ]),
    );
  });

  it("writes the refunded payment's and income's dates in the business's date format (#761)", async () => {
    const s = await setup();
    await s.t.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" });
    const d = await s.refundInStripe(11000, 0);
    const res = await s.t.request(
      "GET",
      `/api/reports/payments-collected?start=${s.paidOn}&end=${d}&currency=USD`,
    );
    const notes = (res.json as ReportJson).rows
      .flatMap((r) => r.cells)
      .filter((c): c is string => typeof c === "string" && c.startsWith("Refund of"));
    const [y, m, day] = s.paidOn.split("-");
    expect(notes.sort()).toEqual([
      `Refund of Tips received ${day}/${m}/${y}`,
      `Refund of the ${day}/${m}/${y} payment`,
    ]);
  });

  it("leaves a refunded payment edited by hand since as it is now", async () => {
    const s = await setup();
    await s.refundInStripe(3000, 0);
    // Its amount no longer matches what the refunds left (70.00).
    s.t.db
      .update(schema.payments)
      .set({ amount: "60.00" })
      .where(eq(schema.payments.sourceId, s.payment().sourceId))
      .run();
    const r = await s.report(s.paidOn, "2099-12-31");
    expect(r.lines.filter((l) => l[2] === "Refund")).toEqual([]);
    expect(r.total).toBe(70);
  });
});
