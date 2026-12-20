import { describe, expect, it } from "vite-plus/test";
import {
  fromStripeAmount,
  stripeMinimumChargeMinor,
  stripeUnit,
  toPayPalValue,
  toStripeAmount,
} from "./gateway-amounts";

describe("Stripe amounts (docs.stripe.com/currencies)", () => {
  it("multiplies two-decimal currencies by 100, exactly", () => {
    expect(toStripeAmount(0.29, "usd")).toBe(29);
    expect(toStripeAmount("1.005", "USD")).toBe(101);
    expect(fromStripeAmount(1999, "usd")).toBe(19.99);
    // HUF and TWD are whole units only for payouts; charges are two-decimal.
    expect(toStripeAmount("10.45", "HUF")).toBe(1045);
    expect(toStripeAmount("800.45", "TWD")).toBe(80045);
  });

  it("sends zero-decimal currencies as is, rounded to whole units", () => {
    expect(toStripeAmount(500, "JPY")).toBe(500);
    expect(toStripeAmount("1500.50", "jpy")).toBe(1501);
    expect(toStripeAmount("5000", "KRW")).toBe(5000);
    expect(fromStripeAmount(1500, "jpy")).toBe(1500);
  });

  it("sends ISK and UGX ×100 with 00 decimals, as Stripe's special cases require (#366)", () => {
    expect(toStripeAmount(5, "UGX")).toBe(500);
    expect(fromStripeAmount(500, "UGX")).toBe(5);
    expect(toStripeAmount(5000000, "ugx")).toBe(500000000);
    expect(toStripeAmount(5, "ISK")).toBe(500);
    expect(fromStripeAmount(500, "isk")).toBe(5);
    // Fractions can't be charged: rounded to whole units, still ending in 00.
    expect(toStripeAmount("5.49", "UGX")).toBe(500);
    expect(toStripeAmount("5.50", "ISK")).toBe(600);
  });

  it("sends three-decimal currencies ×1000 with a last digit of 0", () => {
    for (const code of ["BHD", "JOD", "KWD", "OMR", "TND"])
      expect(stripeUnit(code)).toEqual({ exponent: 3, precision: 2 });
    expect(toStripeAmount("5.12", "KWD")).toBe(5120);
    expect(toStripeAmount("5.124", "KWD")).toBe(5120);
    expect(toStripeAmount("5.125", "BHD")).toBe(5130);
    expect(fromStripeAmount(5120, "kwd")).toBe(5.12);
  });
});

describe("PayPal values (developer.paypal.com currency codes)", () => {
  it("writes two decimals, and none for HUF, JPY and TWD", () => {
    expect(toPayPalValue(1250, "USD")).toBe("12.50");
    expect(toPayPalValue(125000, "JPY")).toBe("1250");
    expect(toPayPalValue(125050, "jpy")).toBe("1251");
    expect(toPayPalValue(104549, "HUF")).toBe("1045");
    expect(toPayPalValue(80000, "TWD")).toBe("800");
  });
});

describe("stripeMinimumChargeMinor (#764)", () => {
  it("is Stripe's smallest charge, at the currency's scale", () => {
    expect(stripeMinimumChargeMinor("JPY")).toBe(5000);
    expect(stripeMinimumChargeMinor("USD")).toBe(50);
    expect(stripeMinimumChargeMinor("HKD")).toBe(400);
    expect(stripeMinimumChargeMinor("GBP")).toBe(30);
    // Others: about 0.50.
    expect(stripeMinimumChargeMinor("KWD")).toBe(500);
  });
});
