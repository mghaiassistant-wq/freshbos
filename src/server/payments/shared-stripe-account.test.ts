/**
 * Two businesses on one install sharing one Stripe account (#826): Stripe sends every event to every
 * endpoint on the account, so each business must record only its own payments. Every Stripe object
 * Freshbos makes names its business in metadata; an event for another business is ignored, and one
 * that names no business is recorded only when it provably matches a record here.
 */
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { getOrCreatePublicToken } from "../services/auth-store";
import { writeSettingsSection } from "../settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { parsePayPalCustomId, paypalCustomId } from "../paypal";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  vi.unstubAllGlobals();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });
const SECRET = "whsec_shared";

async function setUp(app: App, email: string, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner: { ...TEST_OWNER, email } },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

/** Acme (business #1) and Globex, both connected to the same Stripe account. */
async function sharedAccount() {
  const acme = createTestApp({ stripeSecretKey: "sk_test_shared", stripeWebhookSecret: SECRET });
  apps.push(acme);
  await setUp(acme, TEST_OWNER.email, TEST_BUSINESS.name);
  writeSettingsSection(acme.db, "payments", { stripe: true });
  const globex = createSecondBusiness(acme, "Globex Ltd.");
  apps.push(globex);
  await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
  expect(
    (
      await globex.request("PUT", "/api/settings/payments", {
        stripe: true,
        stripeSecretKey: "sk_test_shared",
        stripeWebhookSecret: SECRET,
      })
    ).status,
  ).toBe(200);
  // The same invoice id in both, different clients and currencies (#826's repro).
  const invoice = (app: App, clientSourceId: string, values: Record<string, unknown>) => {
    app.db
      .insert(schema.clients)
      .values({ sourceId: clientSourceId, organization: "Client", rawJson: {}, ...values })
      .run();
    app.db
      .insert(schema.invoices)
      .values({
        sourceId: "2",
        invoiceNumber: "0000002",
        clientSourceId,
        status: "sent",
        createDate: "2026-11-01",
        paidAmount: "0",
        amount: "87.65",
        outstanding: "87.65",
        rawJson: {},
        currencyCode: String(values.currencyCode),
      })
      .run();
    return getOrCreatePublicToken(app.sqlite, "invoice", "2");
  };
  const acmeToken = invoice(acme, "c-a", { email: "ap@acme.example.com", currencyCode: "USD" });
  const globexToken = invoice(globex, "c-g", {
    email: "ap@globex.example.com",
    currencyCode: "EUR",
  });
  const webhook = (app: App, path: string, object: Record<string, unknown>) => {
    const event = {
      id: `evt_${++ipCounter}`,
      type: "checkout.session.completed",
      data: { object },
    };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    return app.request("POST", path, event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
      Cookie: "",
    });
  };
  const paymentsOf = (app: App) =>
    app.db.select().from(schema.payments).where(eq(schema.payments.invoiceSourceId, "2")).all();
  const credits = (app: App) => app.db.select().from(schema.creditNotes).all();
  const globexPath = `/api/webhooks/stripe/${globex.businessId}`;
  return { acme, globex, acmeToken, globexToken, webhook, paymentsOf, credits, globexPath };
}

describe("two businesses sharing a Stripe account (#826)", () => {
  it("every Checkout Session names its business", async () => {
    const s = await sharedAccount();
    const posted: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
          posted.push(new URLSearchParams(String(init.body)));
          return Response.json({ id: "cs_g1", url: "https://checkout.stripe.com/c/cs_g1" });
        }
        return Response.json({}, { status: 404 });
      }),
    );
    const res = await s.globex.request(
      "POST",
      `/api/public/invoices/${s.globexToken}/checkout`,
      {},
      ip(),
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const tag = posted[0].get("metadata[freshbos_business]");
    expect(tag).toBeTruthy();
    expect(tag).not.toBe("primary");
    expect(posted[0].get("payment_intent_data[metadata][freshbos_business]")).toBe(tag);
  });

  it("business #1 ignores the other business's paid session; the other records it", async () => {
    const s = await sharedAccount();
    const globexTag = s.globex.services.businessDoName!;
    const session = {
      id: "cs_globex_1",
      payment_status: "paid",
      amount_total: 8765,
      currency: "eur",
      payment_intent: "pi_globex_1",
      customer_details: { email: "ap@globex.example.com", name: "Jane Doe" },
      metadata: { freshbos_kind: "invoice", invoice_source_id: "2", freshbos_business: globexTag },
    };
    // Stripe sends it to every endpoint on the account.
    expect((await s.webhook(s.acme, "/api/webhooks/stripe", session)).status).toBe(200);
    expect(s.paymentsOf(s.acme)).toHaveLength(0);
    expect(s.credits(s.acme)).toHaveLength(0);
    expect((await s.webhook(s.acme, s.globexPath, session)).status).toBe(200);
    expect(s.paymentsOf(s.globex).map((p) => p.amount)).toEqual(["87.65"]);
  });

  it("a session naming no business is recorded only when it matches a record here", async () => {
    const s = await sharedAccount();
    // Made before sessions named their business: EUR, another client: not business #1's invoice #2.
    const legacy = {
      id: "cs_legacy_1",
      payment_status: "paid",
      amount_total: 8765,
      currency: "eur",
      payment_intent: "pi_legacy_1",
      customer_details: { email: "ap@globex.example.com", name: "Jane Doe" },
      metadata: { freshbos_kind: "invoice", invoice_source_id: "2" },
    };
    expect((await s.webhook(s.acme, "/api/webhooks/stripe", legacy)).status).toBe(200);
    expect(s.paymentsOf(s.acme)).toHaveLength(0);
    expect(s.credits(s.acme)).toHaveLength(0);
    // One business #1's invoice remembers: recorded.
    s.acme.db
      .update(schema.invoices)
      .set({ rawJson: { stripe_checkout: { id: "cs_legacy_2" } } })
      .where(eq(schema.invoices.sourceId, "2"))
      .run();
    const own = {
      ...legacy,
      id: "cs_legacy_2",
      currency: "usd",
      payment_intent: "pi_legacy_2",
      customer_details: { email: "ap@acme.example.com", name: "Jane Doe" },
    };
    expect((await s.webhook(s.acme, "/api/webhooks/stripe", own)).status).toBe(200);
    expect(s.paymentsOf(s.acme).map((p) => p.amount)).toEqual(["87.65"]);
  });

  it("PayPal orders name their business too", () => {
    const id = paypalCustomId("2", "business:biz_globex");
    expect(parsePayPalCustomId(id)).toEqual({
      invoiceSourceId: "2",
      business: "business:biz_globex",
    });
    expect(parsePayPalCustomId("2")).toEqual({ invoiceSourceId: "2", business: null });
  });
});
