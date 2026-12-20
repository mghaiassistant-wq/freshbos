// #546: a refund through Stripe follows the same charge steps as the payment (KWD in 0.010s, UGX and
// ISK in whole units). A partial amount between steps is refused up front, the recorded refund is
// always what Stripe refunded, and a refund past the invoice part gives back the Card Rounding income
// the charge booked. Through the real routes with signed webhooks. Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { chargeStepDecimals, refundAmountProblem } from "../../shared/gateway-amounts";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_refund_step";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

type RefundObj = {
  id: string;
  object: "refund";
  amount: number;
  currency: string;
  payment_intent: string;
  status: string;
  reason: string | null;
  created: number;
  metadata: Record<string, string>;
};

/** Stripe's Refunds API in one currency, with idempotency keys. */
function fakeStripeRefunds(currency: string) {
  const refunds: RefundObj[] = [];
  const posts: URLSearchParams[] = [];
  const byKey = new Map<string, RefundObj>();
  const make = (amount: number, pi: string, metadata: Record<string, string> = {}) => {
    const refund: RefundObj = {
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency,
      payment_intent: pi,
      status: "succeeded",
      reason: null,
      created: 1_800_000_000,
      metadata,
    };
    refunds.push(refund);
    return refund;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      if (method === "POST" && u.pathname === "/v1/refunds") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        posts.push(params);
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? "";
        const refund =
          byKey.get(key) ??
          make(
            Number(params.get("amount")),
            String(params.get("payment_intent")),
            Object.fromEntries(
              [...params]
                .filter(([k]) => k.startsWith("metadata["))
                .map(([k, v]) => [k.slice(9, -1), v]),
            ),
          );
        byKey.set(key, refund);
        return Response.json(refund);
      }
      if (method === "GET" && u.pathname === "/v1/refunds") {
        const pi = u.searchParams.get("payment_intent");
        return Response.json({
          object: "list",
          has_more: false,
          data: refunds.filter((r) => r.payment_intent === pi).reverse(),
        });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return { refunds, posts, dashboardRefund: (amount: number) => make(amount, "pi_1") };
}

/** A KWD (or other) invoice paid through Stripe Checkout, charged `chargedStripe` in Stripe's units. */
async function paidInvoice(currency: string, unitCost: string, chargedStripe: number) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      currencyCode: currency,
    })
  ).json.data;
  const invoiceSourceId = String(
    (
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        currencyCode: currency,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2099-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost }],
      }) as Record<string, unknown>
    ).sourceId,
  );
  const webhook = (event: Record<string, unknown>) => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const paid = await webhook({
    id: "evt_paid",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_1",
        payment_status: "paid",
        amount_total: chargedStripe,
        currency: currency.toLowerCase(),
        payment_intent: "pi_1",
        metadata: {
          freshbos_kind: "invoice",
          freshbos_business: "primary",
          invoice_source_id: invoiceSourceId,
        },
      },
    },
  });
  expect(paid.status, JSON.stringify(paid.json)).toBe(200);
  const payment = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, invoiceSourceId))
      .get()!;
  const invoice = () =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, invoiceSourceId)).get()!;
  const incomes = () =>
    t.db
      .select()
      .from(schema.otherIncomes)
      .all()
      .map((o) => [o.categoryName, o.amount]);
  const order = () =>
    t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.chargeId, "pi_1"))
      .get()!;
  const path = `/api/payments/${payment().sourceId}/refund`;
  let events = 0;
  const chargeRefunded = () =>
    webhook({
      id: `evt_refund_${++events}`,
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", payment_intent: "pi_1" } },
    });
  return { t, payment, invoice, incomes, order, path, chargeRefunded };
}

describe("refund amounts in the gateway's steps (shared)", () => {
  it("refuses a partial amount between steps, never the full refundable amount", () => {
    // KWD on Stripe: 0.010 steps.
    expect(refundAmountProblem(1005, 24700, "KWD")).toBe(
      "Stripe refunds KWD in steps of 0.010: enter an amount in those steps, or refund the full payment.",
    );
    expect(refundAmountProblem(1010, 24700, "KWD")).toBeNull();
    // The full refundable amount, whatever it is, is what was charged.
    expect(refundAmountProblem(24705, 24705, "KWD")).toBeNull();
    // HUF: cents on Stripe, whole units on PayPal.
    expect(refundAmountProblem(1050, 10100, "HUF")).toBeNull();
    expect(refundAmountProblem(1050, 10100, "HUF", "paypal")).toBe(
      "PayPal refunds HUF in steps of 1: enter an amount in those steps, or refund the full payment.",
    );
    // UGX: Stripe takes whole units only.
    expect(refundAmountProblem(150, 1000, "UGX")).toContain("Stripe refunds UGX in steps of 1");
    expect(refundAmountProblem(100, 1000, "USD")).toBeNull();
    expect(refundAmountProblem(1, 1000, "USD")).toBeNull();
  });

  it("types the refund amount with the decimals the gateway refunds in", () => {
    expect(chargeStepDecimals("KWD")).toBe(2);
    expect(chargeStepDecimals("USD")).toBe(2);
    expect(chargeStepDecimals("JPY")).toBe(0);
    expect(chargeStepDecimals("UGX")).toBe(0);
    expect(chargeStepDecimals("HUF")).toBe(2);
    expect(chargeStepDecimals("HUF", "paypal")).toBe(0);
  });
});

describe("refunding a KWD card payment (#546)", () => {
  it("refuses KWD 1.005 up front, refunds 10.000, and a full refund gives back the Card Rounding", async () => {
    // A KWD 24.696 invoice, charged 24.700: a 24.696 payment and 0.004 of Card Rounding (#523).
    const s = await paidInvoice("KWD", "24.696", 24700);
    expect(s.payment().amount).toBe("24.696");
    expect(s.incomes()).toEqual([["Card Rounding", "0.004"]]);
    const stripe = fakeStripeRefunds("kwd");

    const info = await s.t.request("GET", s.path);
    expect(info.json.data).toMatchObject({ charged: "24.70", refundable: "24.70" });

    // Between Stripe's steps: refused before Stripe is asked, instead of Stripe refunding 1.010.
    const refused = await s.t.request("POST", s.path, { amount: "1.005" });
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({
      code: "invalid_amount",
      error:
        "Stripe refunds KWD in steps of 0.010: enter an amount in those steps, or refund the full payment.",
    });
    expect(stripe.posts).toHaveLength(0);

    // In steps: refunded exactly, off the invoice part. The rounding stays: the client still paid it.
    const partial = await s.t.request("POST", s.path, { amount: "10.000" });
    expect(partial.status, JSON.stringify(partial.json)).toBe(200);
    expect(stripe.posts[0].get("amount")).toBe("10000");
    expect(partial.json.refund).toMatchObject({ amount: "10.00", status: "succeeded" });
    expect(s.payment().amount).toBe("14.696");
    expect(s.invoice().outstanding).toBe("10.000");
    expect(s.incomes()).toEqual([["Card Rounding", "0.004"]]);

    // The rest: Stripe refunds 14.700, the payment drops to 0 and the 0.004 Card Rounding income is
    // reversed, as the client got it back. Charged 24.700, refunded 24.700, nothing left booked.
    const full = await s.t.request("POST", s.path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(stripe.posts[1].get("amount")).toBe("14700");
    expect(full.json.data).toMatchObject({ refunded: "24.70", refundable: "0.00" });
    expect(s.payment().amount).toBe("0.000");
    expect(s.invoice().outstanding).toBe("24.696");
    expect(s.incomes()).toEqual([["Card Rounding", "0.000"]]);
    expect(s.order().status).toBe("refunded");
    const income = s.t.db.select().from(schema.otherIncomes).get()!;
    expect((income.rawJson as Record<string, any>).card_rounding).toMatchObject({
      transaction_id: "pi_1",
      original_amount: "0.004",
      refunded_amount: "0.004",
    });
    // The income's change is in the audit trail, through Stripe.
    const incomeAudit = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "audit.otherIncomes.update");
    expect(incomeAudit).toHaveLength(1);

    // Stripe's webhook for the same refunds changes nothing.
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.payment().amount).toBe("0.000");
    expect(s.incomes()).toEqual([["Card Rounding", "0.000"]]);
  });

  it("reverses the rounding for a full refund made in the Stripe dashboard (signed webhook)", async () => {
    const s = await paidInvoice("KWD", "24.696", 24700);
    const stripe = fakeStripeRefunds("kwd");
    stripe.dashboardRefund(24700);
    const res = await s.chargeRefunded();
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.payment().amount).toBe("0.000");
    expect(s.incomes()).toEqual([["Card Rounding", "0.000"]]);
    // Delivered again: counted once.
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.incomes()).toEqual([["Card Rounding", "0.000"]]);
    expect(s.order().status).toBe("refunded");
  });
});
