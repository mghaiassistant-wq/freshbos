import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createStripeRefund,
  expireStripeCheckoutSession,
  fromStripeAmount,
  getStripeCheckoutSession,
  STRIPE_API_BASE,
  stripeApiBase,
  createStripeCheckoutSession,
  stripeCheckoutLocale,
  toStripeAmount,
  verifyStripeSignature,
} from "./stripe";

describe("stripe amounts", () => {
  it("converts to the smallest unit exactly", () => {
    expect(toStripeAmount(0.29, "usd")).toBe(29);
    expect(toStripeAmount(1.005, "USD")).toBe(101);
    expect(toStripeAmount("19.99", "EUR")).toBe(1999);
    expect(toStripeAmount(1500, "JPY")).toBe(1500);
    expect(fromStripeAmount(1999, "usd")).toBe(19.99);
    expect(fromStripeAmount(1500, "jpy")).toBe(1500);
  });
});

describe("verifyStripeSignature", () => {
  const secret = "whsec_test_only";
  const body = JSON.stringify({ id: "evt_1" });
  const sign = (t: number, payload = body) =>
    createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");

  it("accepts a valid signature and rejects tampering, wrong secrets and stale timestamps", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(now)}`, secret)).toBe(true);
    expect(await verifyStripeSignature(body, `t=${now},v1=00,v1=${sign(now)}`, secret)).toBe(true);
    expect(await verifyStripeSignature(`${body} `, `t=${now},v1=${sign(now)}`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, `t=${now},v1=${sign(now)}`, "whsec_other")).toBe(
      false,
    );
    expect(await verifyStripeSignature(body, `t=${now - 600},v1=${sign(now - 600)}`, secret)).toBe(
      false,
    );
    expect(await verifyStripeSignature(body, `t=${now},v1=zz`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, null, secret)).toBe(false);
  });
});

describe("stripeCheckoutLocale", () => {
  it("opens Checkout in the client's document language, with Stripe's regional variants", () => {
    expect(stripeCheckoutLocale({ language: "fr", locale: "fr-FR" })).toBe("fr");
    expect(stripeCheckoutLocale({ language: "fr", locale: "fr-CA" })).toBe("fr-CA");
    expect(stripeCheckoutLocale({ language: "en", locale: "en-GB" })).toBe("en-GB");
    expect(stripeCheckoutLocale({ language: "en", locale: "en-US" })).toBe("en");
    expect(stripeCheckoutLocale({ language: "es", locale: "es-MX" })).toBe("es-419");
    expect(stripeCheckoutLocale({ language: "es", locale: "es-ES" })).toBe("es");
    expect(stripeCheckoutLocale({ language: "pt", locale: "pt-BR" })).toBe("pt-BR");
    expect(stripeCheckoutLocale({ language: "nb", locale: "nb-NO" })).toBe("nb");
    expect(stripeCheckoutLocale({ language: "hr", locale: "hr-HR" })).toBe("hr");
  });

  it("leaves anything else to Stripe", () => {
    expect(stripeCheckoutLocale(null)).toBeNull();
    expect(stripeCheckoutLocale({ language: "xx", locale: "xx" })).toBeNull();
  });
});

describe("stripeApiBase", () => {
  it("is the real Stripe in production, whatever STRIPE_API_BASE_URL says", () => {
    expect(stripeApiBase({ production: true, stripeApiBase: "http://localhost:4392" })).toBe(
      STRIPE_API_BASE,
    );
    expect(stripeApiBase({ production: false })).toBe(STRIPE_API_BASE);
    expect(stripeApiBase({ production: false, stripeApiBase: "javascript:alert(1)" })).toBe(
      STRIPE_API_BASE,
    );
  });

  it("is the override's origin in development", () => {
    expect(stripeApiBase({ production: false, stripeApiBase: "http://localhost:4392/x" })).toBe(
      "http://localhost:4392",
    );
  });
});

describe("Stripe requests go to the configured API base", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends every kind of call (form posts, stripeCall, retrieve, expire) to apiBase", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        urls.push(String(input));
        const path = new URL(String(input)).pathname;
        const body = path.startsWith("/v1/refunds")
          ? { id: "re_1", amount: 500, currency: "usd", status: "succeeded" }
          : { id: "cs_1", url: "http://localhost:4392/pay/cs_1", status: "open" };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const config = {
      secretKey: "sk_test_x",
      webhookSecret: null,
      apiBase: "http://localhost:4392",
    };
    await createStripeCheckoutSession(config, {
      amount: 10,
      currency: "USD",
      productName: "Invoice 1",
      successUrl: "http://localhost/ok",
      cancelUrl: "http://localhost/no",
      metadata: {},
    });
    await getStripeCheckoutSession(config, "cs_1");
    await expireStripeCheckoutSession(config, "cs_1");
    await createStripeRefund(config, {
      paymentIntentId: "pi_1",
      amount: 5,
      currency: "USD",
      reason: null,
      idempotencyKey: "k",
      metadata: {},
    });
    expect(urls).toHaveLength(4);
    for (const url of urls) expect(url.startsWith("http://localhost:4392/v1/")).toBe(true);

    urls.length = 0;
    await getStripeCheckoutSession({ secretKey: "sk_test_x", webhookSecret: null }, "cs_1");
    expect(urls[0]).toMatch(/^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/cs_1/);
  });
});
