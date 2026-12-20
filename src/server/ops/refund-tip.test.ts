// #548: a full refund of a payment that came with a tip gives the tip back too. A USD 100.00 invoice
// paid with a 10.00 tip is charged 110.00: a 100.00 payment and 10.00 of Tips income. A refund comes
// off the payment first; whatever goes past it reverses the Tips income (after any Card Rounding).
// Through the real refund route and signed Stripe webhooks. Fictional data only.
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTypedResource } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const WEBHOOK_SECRET = "whsec_refund_tip";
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

/** An invoice paid through Stripe Checkout with a tip, charged `chargedStripe` in Stripe's units. */
async function paidInvoice(
  currency: string,
  unitCost: string,
  chargedStripe: number,
  tipAmount: string,
) {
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
          tip_amount: tipAmount,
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
      .map((o) => [o.categoryName, o.amount])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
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

const tipIncome = (s: Awaited<ReturnType<typeof paidInvoice>>) =>
  s.t.db
    .select()
    .from(schema.otherIncomes)
    .all()
    .find((o) => o.categoryName === "Tips")!;

describe("refunding a Stripe payment with a tip (#548)", () => {
  it("takes a partial refund off the payment, and a full refund reverses the tip", async () => {
    const s = await paidInvoice("USD", "100.00", 11000, "10.00");
    expect(s.payment().amount).toBe("100.00");
    expect(s.incomes()).toEqual([["Tips", "10.00"]]);
    // The tip names the charge it came from.
    expect((tipIncome(s).rawJson as Record<string, any>).tip).toMatchObject({
      gateway: "Stripe",
      transaction_id: "pi_1",
    });
    const stripe = fakeStripeRefunds("usd");
    expect((await s.t.request("GET", s.path)).json.data).toMatchObject({
      charged: "110.00",
      refundable: "110.00",
    });

    // A partial refund comes off the invoice part: the tip stays, the client still paid it.
    const partial = await s.t.request("POST", s.path, { amount: "30.00" });
    expect(partial.status, JSON.stringify(partial.json)).toBe(200);
    expect(stripe.posts[0].get("amount")).toBe("3000");
    expect(s.payment().amount).toBe("70.00");
    expect(s.invoice().outstanding).toBe("30.00");
    expect(s.incomes()).toEqual([["Tips", "10.00"]]);

    // The rest (80.00): 70.00 off the payment and the 10.00 tip goes back to the client.
    const full = await s.t.request("POST", s.path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(stripe.posts[1].get("amount")).toBe("8000");
    expect(full.json.data).toMatchObject({ refunded: "110.00", refundable: "0.00" });
    expect(s.payment().amount).toBe("0.00");
    expect(s.invoice().outstanding).toBe("100.00");
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
    expect(s.order().status).toBe("refunded");
    expect((tipIncome(s).rawJson as Record<string, any>).tip).toMatchObject({
      transaction_id: "pi_1",
      original_amount: "10.00",
      refunded_amount: "10.00",
    });
    // The tip's change is in the audit trail, through Stripe.
    const incomeAudit = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "audit.otherIncomes.update");
    expect(incomeAudit).toHaveLength(1);
    expect((incomeAudit[0].payloadJson as { actor: string }).actor).toBe("Stripe");

    // Stripe's webhook for the same refunds, delivered twice, changes nothing.
    expect((await s.chargeRefunded()).status).toBe(200);
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.payment().amount).toBe("0.00");
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
  });

  it("reverses the tip for a full refund made in the Stripe dashboard (signed webhook)", async () => {
    const s = await paidInvoice("USD", "100.00", 11000, "10.00");
    const stripe = fakeStripeRefunds("usd");
    stripe.dashboardRefund(11000);
    const res = await s.chargeRefunded();
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.payment().amount).toBe("0.00");
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
    // Delivered again: counted once.
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.payment().amount).toBe("0.00");
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
  });

  it("gives back a partial dashboard refund past the payment out of the tip only", async () => {
    const s = await paidInvoice("USD", "100.00", 11000, "10.00");
    const stripe = fakeStripeRefunds("usd");
    stripe.dashboardRefund(10400);
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.payment().amount).toBe("0.00");
    expect(s.incomes()).toEqual([["Tips", "6.00"]]);
  });

  it("reverses the Card Rounding before the tip (KWD)", async () => {
    // A KWD 24.696 invoice with a 1.000 tip: 25.696, charged 25.700. Recorded as a 24.696 payment,
    // a 1.000 tip and 0.004 of Card Rounding.
    const s = await paidInvoice("KWD", "24.696", 25700, "1.000");
    expect(s.payment().amount).toBe("24.696");
    expect(s.incomes()).toEqual([
      ["Card Rounding", "0.004"],
      ["Tips", "1.000"],
    ]);
    const stripe = fakeStripeRefunds("kwd");
    // 25.000 off: the payment, the rounding and 0.300 of the tip.
    stripe.dashboardRefund(25000);
    expect((await s.chargeRefunded()).status).toBe(200);
    expect(s.payment().amount).toBe("0.000");
    expect(s.incomes()).toEqual([
      ["Card Rounding", "0.000"],
      ["Tips", "0.700"],
    ]);
    // The rest: nothing booked is left.
    const full = await s.t.request("POST", s.path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(stripe.posts[0].get("amount")).toBe("700");
    expect(s.incomes()).toEqual([
      ["Card Rounding", "0.000"],
      ["Tips", "0.000"],
    ]);
  });

  it("gives back a tip booked in locked books on the refund's open date (#712)", async () => {
    const s = await paidInvoice("USD", "100.00", 11000, "10.00");
    const stripe = fakeStripeRefunds("usd");
    // The tip is in locked books; the refund is made today, an open date.
    s.t.db
      .update(schema.otherIncomes)
      .set({ date: "2026-01-01" })
      .where(eq(schema.otherIncomes.sourceId, tipIncome(s).sourceId))
      .run();
    writeSettingsSection(s.t.db, "accounting", { financialLockDate: "2026-06-30" });
    expect((await s.t.request("POST", s.path, { amount: "50.00" })).status).toBe(200);
    const full = await s.t.request("POST", s.path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(stripe.posts).toHaveLength(2);
    expect(s.payment().amount).toBe("0.00");
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
  });

  it("finds a tip booked before it named its charge, by its note", async () => {
    const s = await paidInvoice("USD", "100.00", 11000, "10.00");
    const tip = tipIncome(s);
    const raw = { ...(tip.rawJson as Record<string, unknown>) };
    delete raw.tip;
    s.t.db
      .update(schema.otherIncomes)
      .set({ rawJson: raw })
      .where(eq(schema.otherIncomes.sourceId, tip.sourceId))
      .run();
    expect(tipIncome(s).note).toContain("(Stripe pi_1)");
    fakeStripeRefunds("usd");
    expect((await s.t.request("POST", s.path, {})).status).toBe(200);
    expect(s.incomes()).toEqual([["Tips", "0.00"]]);
  });
});
