// #712: a refund of an online payment posts on its own date in the cash Profit and Loss, the
// General Ledger, the Balance Sheet and Accounts Aging; the payment (and its tip) stay at what was
// received on their own date, so a past or locked period never changes. Through a signed Stripe
// webhook and Stripe's refunds. Fictional data only.
//
// Hand-checked fixture: a $100.00 invoice paid on d0 with a $10.00 tip ($110.00 charged, a 100.00
// payment and 10.00 of Tips income). $30.00 is refunded on d1 (off the payment), and the other
// $80.00 on d2 ($70.00 off the payment, then the $10.00 tip).
//   cash P&L d0: Sales 100, Other Income 10       (before and after the refunds)
//   cash P&L d1: Sales -30;  d2: Sales -70, Other Income -10;  d0..d2: 0
//   Balance Sheet as of d0: Cash 110, AR 0;  d1: Cash 80, AR 30;  d2: Cash 0, AR 100
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../db/schema";
import { createTypedResource } from "./repositories/resources";
import { runReport } from "./repositories/reports";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const WEBHOOK_SECRET = "whsec_ledger_712";
const DAY = 86_400;
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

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
      email: "ap@acme.example.com",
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
    const kept = (payment().rawJson as { stripe_refunds: Array<{ id: string; date: string }> })
      .stripe_refunds;
    return kept.find((r) => r.id === `re_${refunds.length}`)!.date;
  };
  const report = (kind: string, start: string, end: string, method = "accrual") =>
    runReport(t.db, kind, { currency: "USD", start, end, asOf: end, method });
  const row = (r: ReturnType<typeof report>, label: string) =>
    Number(r.rows.find((x) => x.label === label)?.cells.at(-1) ?? 0);
  /** Cash P&L: Sales and Other Income. */
  const pl = (start: string, end: string) => {
    const r = report("profit-loss", start, end, "cash");
    return { sales: row(r, "Sales"), other: row(r, "Other Income") };
  };
  const tb = (end: string, name: string) =>
    report("trial-balance", "2026-01-01", end)
      .rows.filter((r) => r.label.startsWith(`${name} (`))
      .reduce((n, r) => n + Number(r.cells[1] ?? 0) - Number(r.cells[2] ?? 0), 0);
  const sheet = (end: string) => {
    const bs = report("balance-sheet", "2026-01-01", end);
    return {
      cash: Math.round(tb(end, "Cash") * 100) / 100,
      ar: Math.round(tb(end, "Accounts Receivable") * 100) / 100,
      assets: Number(bs.summaryCards?.find((c) => c.label === "Total Assets")?.value),
      aging: Number(
        report("accounts-aging", "2026-01-01", end).summaryCards?.find(
          (c) => c.label === "Total Outstanding",
        )?.value,
      ),
    };
  };
  return { t, payment, refundInStripe, report, pl, sheet, paidOn: payment().date! };
}

describe("a refund posts on its own date in the books (#712)", () => {
  it("cash P&L, Balance Sheet, aging and the General Ledger keep the payment's date as it was", async () => {
    const s = await setup();
    const d0 = s.paidOn;
    const plBefore = s.pl(d0, d0);
    expect(plBefore).toEqual({ sales: 100, other: 10 });
    const sheetBefore = s.sheet(d0);
    expect(sheetBefore).toEqual({ cash: 110, ar: 0, assets: 110, aging: 0 });

    const d1 = await s.refundInStripe(3000, 40);
    const d2 = await s.refundInStripe(8000, 70);
    expect(d0 < d1 && d1 < d2).toBe(true);
    expect(s.payment().amount).toBe("0.00");

    // The payment's own day is unchanged.
    expect(s.pl(d0, d0)).toEqual(plBefore);
    expect(s.sheet(d0)).toEqual(sheetBefore);
    // Each refund is income given back on its own day.
    expect(s.pl(d1, d1)).toEqual({ sales: -30, other: 0 });
    expect(s.pl(d2, d2)).toEqual({ sales: -70, other: -10 });
    expect(s.pl(d0, d2)).toEqual({ sales: 0, other: 0 });
    // Cash goes out and the invoice is owed again from the refund's date.
    expect(s.sheet(d1)).toEqual({ cash: 80, ar: 30, assets: 110, aging: 30 });
    expect(s.sheet(d2)).toEqual({ cash: 0, ar: 100, assets: 100, aging: 100 });

    // The General Ledger: the payment at 100.00 on d0, the refunds on their own days.
    const gl = JSON.stringify(s.report("general-ledger", d0, d2).rows);
    expect(gl).toContain("Refund of payment");
    const glDay0 = s.report("general-ledger", d0, d0).rows;
    expect(JSON.stringify(glDay0)).not.toContain("Refund of");
    const glDay1 = JSON.stringify(s.report("general-ledger", d1, d1).rows);
    expect(glDay1).toContain("Refund of payment");
    expect(glDay1).not.toContain("Refund of other income");
    expect(JSON.stringify(s.report("general-ledger", d2, d2).rows)).toContain(
      "Refund of other income",
    );
  });
});
