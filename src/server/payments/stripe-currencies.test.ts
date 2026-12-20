/**
 * #461: an invoice in a currency the connected Stripe account can't charge (KWD on a test account)
 * isn't offered card payment, and no charge path asks Stripe for it.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { autoBillInvoice, storeSavedCard } from "./saved-cards";
import {
  STRIPE_CURRENCIES_REFRESH_MS,
  STRIPE_CURRENCIES_RETRY_MS,
  refreshStripeAccountCurrencies,
  runStripeCurrenciesStep,
  stripeAccountCurrencies,
  stripeCanCharge,
  stripeCurrenciesPendingAt,
  stripeKeyId,
} from "./stripe-currencies";

const WEBHOOK_SECRET = "whsec_currencies";
const KEY = "sk_test_currencies";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

let ip = 0;
const nextIp = () => `10.61.${Math.floor(++ip / 250)}.${ip % 250}`;

/** A mock Stripe: a US account that charges USD and EUR, not KWD. */
function mockStripe(opts: { fail?: boolean; country?: string; currencies?: string[] } = {}) {
  const calls: Array<{ method: string; path: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const { pathname: path } = new URL(String(url));
      const method = init?.method ?? "GET";
      calls.push({ method, path });
      if (opts.fail)
        return Response.json({ error: { message: "Stripe is down" } }, { status: 500 });
      if (path === "/v1/account")
        return Response.json({
          id: "acct_1",
          country: opts.country ?? "US",
          default_currency: "usd",
        });
      const spec = /^\/v1\/country_specs\/([A-Z]{2})$/.exec(path);
      if (spec)
        return Response.json({
          id: spec[1],
          supported_payment_currencies: opts.currencies ?? ["usd", "eur"],
        });
      if (method === "POST" && path === "/v1/checkout/sessions")
        return Response.json({ id: "cs_1", url: "https://checkout.stripe.com/c/cs_1" });
      return Response.json({ error: { message: "Not found" } }, { status: 404 });
    }),
  );
  const charges = () =>
    calls.filter(
      (c) =>
        c.method === "POST" &&
        (c.path === "/v1/checkout/sessions" || c.path === "/v1/payment_intents"),
    );
  return { calls, charges };
}

async function setup(opts: { paypal?: boolean } = {}) {
  const t = createTestApp({ stripeSecretKey: KEY, stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", {
    stripe: true,
    stripePublishableKey: "pk_test_currencies1",
    ...(opts.paypal
      ? {
          paypal: true,
          paypalClientId: "paypal-client",
          paypalClientSecret: "paypal-secret",
          paypalWebhookId: "WH-1",
          paypalSandbox: true,
        }
      : {}),
  });
  t.db
    .insert(schema.clients)
    .values([
      { sourceId: "c-acme", organization: "Acme Inc.", email: "ap@acme.example.com", rawJson: {} },
      {
        sourceId: "c-kw",
        organization: "Globex",
        email: "billing@globex.example.com",
        currencyCode: "KWD",
        rawJson: {},
      },
    ])
    .run();
  const invoice = (sourceId: string, currencyCode: string, clientSourceId = "c-kw") => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        clientSourceId,
        status: "sent",
        v3Status: "sent",
        currencyCode,
        createDate: "2026-11-01",
        amount: "100.000",
        paidAmount: "0",
        outstanding: "100.000",
        rawJson: {},
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };
  const tokens = { kwd: invoice("inv-kwd", "KWD"), usd: invoice("inv-usd", "USD", "c-acme") };
  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const config = { secretKey: KEY, webhookSecret: WEBHOOK_SECRET };
  return { t, tokens, call, config };
}

describe("the Stripe account's currencies", () => {
  it("are read from the account's country spec, cached with when, and refreshed daily", async () => {
    const s = await setup();
    const stripe = mockStripe();
    const now = Date.UTC(2026, 11, 19);
    expect(stripeCurrenciesPendingAt(s.t.db, s.config, now)).toBe(now);
    expect(stripeCanCharge(s.t.db, s.config, "KWD")).toBe(true); // unknown: not blocked

    await runStripeCurrenciesStep(s.t.db, s.config, now);
    expect(stripe.calls.map((c) => c.path)).toEqual(["/v1/account", "/v1/country_specs/US"]);
    expect(stripeAccountCurrencies(s.t.db, s.config)).toMatchObject({
      keyId: stripeKeyId(s.config),
      country: "US",
      currencies: ["EUR", "USD"],
      fetchedAt: now,
      error: null,
    });
    expect(stripeCanCharge(s.t.db, s.config, "usd")).toBe(true);
    expect(stripeCanCharge(s.t.db, s.config, "KWD")).toBe(false);
    expect(stripeCurrenciesPendingAt(s.t.db, s.config, now + 1)).toBe(
      now + STRIPE_CURRENCIES_REFRESH_MS,
    );

    // A different key: the cached list isn't this account's, so it's unknown until read again.
    const other = { ...s.config, secretKey: "sk_test_another" };
    expect(stripeCanCharge(s.t.db, other, "KWD")).toBe(true);
    expect(stripeCurrenciesPendingAt(s.t.db, other, now)).toBe(now);
    // The raw key is never stored.
    expect(JSON.stringify(s.t.db.select().from(schema.businessSettings).all())).not.toContain(
      "sk_test_currencies",
    );
  });

  it("don't block payment when Stripe can't be reached, and are tried again in an hour", async () => {
    const s = await setup();
    mockStripe({ fail: true });
    const now = Date.UTC(2026, 11, 19);
    const result = await refreshStripeAccountCurrencies(s.t.db, s.config, now);
    expect(result.currencies).toBeNull();
    expect(result.error).toMatch(/Stripe is down/);
    expect(stripeCanCharge(s.t.db, s.config, "KWD")).toBe(true);
    expect(stripeCurrenciesPendingAt(s.t.db, s.config, now)).toBe(now + STRIPE_CURRENCIES_RETRY_MS);
  });

  it("are read again on the account.updated webhook", async () => {
    const s = await setup();
    const stripe = mockStripe({ country: "GB", currencies: ["gbp", "kwd"] });
    const event = { id: "evt_acct", type: "account.updated", data: { object: { id: "acct_1" } } };
    const raw = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await s.t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(stripe.calls.map((c) => c.path)).toContain("/v1/country_specs/GB");
    expect(stripeAccountCurrencies(s.t.db, s.config)).toMatchObject({
      country: "GB",
      currencies: ["GBP", "KWD", "USD"],
    });
  });

  it("can't be written through the settings API", async () => {
    const s = await setup();
    mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    const put = await s.t.request("PUT", "/api/settings/payments", {
      stripeAccount: { keyId: stripeKeyId(s.config), currencies: ["KWD"] },
    });
    expect(put.status).toBe(200);
    expect(stripeAccountCurrencies(s.t.db, s.config)?.currencies).toEqual(["EUR", "USD"]);
  });
});

describe("a currency the Stripe account can't charge", () => {
  it("isn't offered card payment in the portal, with the reason", async () => {
    const s = await setup();
    const stripe = mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);

    const kwd = (await s.call("GET", `/api/public/invoices/${s.tokens.kwd}`)).json.data;
    expect(kwd.onlinePayment).toMatchObject({
      available: false,
      providers: [],
      cardUnavailable: {
        code: "currency_unsupported",
        currency: "KWD",
        message:
          "Online payment isn't available for KWD invoices. Contact the business to pay another way.",
      },
    });
    expect(kwd.checkoutEnabled).toBe(false);

    const usd = (await s.call("GET", `/api/public/invoices/${s.tokens.usd}`)).json.data;
    expect(usd.onlinePayment).toMatchObject({
      available: true,
      providers: ["stripe"],
      cardUnavailable: null,
    });

    // Checkout is refused before Stripe is asked.
    const res = await s.call("POST", `/api/public/invoices/${s.tokens.kwd}/checkout`, {});
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "currency_unsupported", currency: "KWD" });
    expect(stripe.charges()).toEqual([]);
  });

  it("still offers PayPal when it is on and takes the currency, but not for KWD, which PayPal can't take", async () => {
    const s = await setup({ paypal: true });
    // The account charges USD and EUR only: not CHF, which PayPal takes.
    mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    s.t.db
      .insert(schema.invoices)
      .values({
        sourceId: "inv-chf",
        invoiceNumber: "INV-CHF",
        clientSourceId: "c-acme",
        status: "sent",
        v3Status: "sent",
        currencyCode: "CHF",
        createDate: "2026-11-01",
        amount: "100.00",
        paidAmount: "0",
        outstanding: "100.00",
        rawJson: {},
      })
      .run();
    const chfToken = getOrCreatePublicToken(s.t.sqlite, "invoice", "inv-chf");
    const chf = (await s.call("GET", `/api/public/invoices/${chfToken}`)).json.data;
    expect(chf.onlinePayment).toMatchObject({
      available: true,
      providers: ["paypal"],
      cardUnavailable: null,
    });
    // KWD: neither Stripe (this account) nor PayPal can take it, so there's no Pay button, and the
    // client is told to pay another way (not PayPal's "try again later" 502).
    const kwd = (await s.call("GET", `/api/public/invoices/${s.tokens.kwd}`)).json.data;
    expect(kwd.onlinePayment).toMatchObject({
      available: false,
      providers: [],
      cardUnavailable: { code: "currency_unsupported", currency: "KWD" },
    });
    const paid = await s.call("POST", `/api/public/invoices/${s.tokens.kwd}/paypal`, {});
    expect(paid.status).toBe(409);
    expect(paid.json.code).toBe("currency_unsupported");
  });

  it("doesn't offer the portal's saved card to a client in a currency the account can't charge", async () => {
    const s = await setup();
    mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    const cookie = (client: string, email: string) =>
      `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(
        createClientPortalSession(s.t.sqlite, client, email).token,
      )}`;
    const kw = await s.call(
      "GET",
      "/api/portal/saved-card",
      undefined,
      cookie("c-kw", "billing@globex.example.com"),
    );
    expect(kw.json.canAdd).toBe(false);
    const acme = await s.call(
      "GET",
      "/api/portal/saved-card",
      undefined,
      cookie("c-acme", "ap@acme.example.com"),
    );
    expect(acme.json.canAdd).toBe(true);
  });

  it("isn't payable from the client portal's invoice list or its multi-invoice checkout", async () => {
    const s = await setup();
    const stripe = mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    const cookie = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(
      createClientPortalSession(s.t.sqlite, "c-kw", "billing@globex.example.com").token,
    )}`;
    const docs = (await s.call("GET", "/api/portal/documents", undefined, cookie)).json.data;
    const row = docs.invoices.find((i: { token: string }) => i.token === s.tokens.kwd);
    expect(row).toMatchObject({ payable: false, unpayableReason: "currency_unsupported" });

    const res = await s.call(
      "POST",
      "/api/portal/checkout",
      { invoices: [{ token: s.tokens.kwd }] },
      cookie,
    );
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("currency_unsupported");
    expect(stripe.charges()).toEqual([]);
  });

  it("isn't charged by AutoPay or Charge card", async () => {
    const s = await setup();
    const stripe = mockStripe();
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    storeSavedCard(s.t.db, "c-kw", {
      customerId: "cus_kw",
      paymentMethodId: "pm_kw",
      brand: "visa",
      last4: "4242",
      expMonth: 4,
      expYear: 2031,
    });
    const events: Array<{ action: string; data: any }> = [];
    const result = await autoBillInvoice(s.t.db, s.config, "inv-kwd", {
      recordEvent: (action, _source, data) => {
        events.push({ action, data });
      },
    });
    expect(result).toEqual({ status: "skipped", reason: "currency-unsupported" });
    expect(events[0]).toMatchObject({ action: "invoice.autobill_failed" });
    expect(events[0].data.message).toMatch(/can't take payments in KWD/);

    const info = (await s.t.request("GET", "/api/invoices/inv-kwd/charge")).json.data;
    expect(info.available).toBe(false);
    expect(info.reason).toMatch(/can't take payments in KWD/);
    for (const useSavedMethod of [true, false]) {
      const res = await s.t.request("POST", "/api/invoices/inv-kwd/charge", {
        requestId: `req-currency-${useSavedMethod}`,
        useSavedMethod,
      });
      expect(res.status).toBe(409);
      expect(res.json.error).toMatch(/can't take payments in KWD/);
    }
    expect(stripe.charges()).toEqual([]);
  });

  it("is listed in Settings → Payments with the open invoices and clients in it", async () => {
    const s = await setup();
    mockStripe();
    expect((await s.t.request("GET", "/api/settings")).json.payments.stripeCurrencyWarning).toBe(
      null,
    );
    await refreshStripeAccountCurrencies(s.t.db, s.config);
    const payments = (await s.t.request("GET", "/api/settings")).json.payments;
    expect(payments.stripeCurrencyWarning).toEqual({
      currencies: ["KWD"],
      openInvoices: 1,
      clients: 1,
    });
    expect(payments.stripeCurrencies).toMatchObject({ country: "US", currencies: ["EUR", "USD"] });
    expect(payments.stripeAccount).toBeUndefined();
  });
});
