import { describe, expect, it } from "vite-plus/test";
import {
  CURRENCY_CODES,
  currencyDecimalsProblem,
  currencyInfo,
  currencyMinorUnits,
  currencyName,
  isKnownCurrency,
} from "./currencies";
import { paypalDecimals, stripeUnit } from "./gateway-amounts";
import { moneyDecimals } from "./money";

describe("ISO 4217 currencies", () => {
  it("knows current codes and their minor units", () => {
    expect(isKnownCurrency("USD")).toBe(true);
    expect(isKnownCurrency("XYZ")).toBe(false);
    expect(isKnownCurrency("usd")).toBe(false);
    expect(currencyMinorUnits("jpy")).toBe(0);
    expect(currencyMinorUnits("KWD")).toBe(3);
    expect(currencyMinorUnits("EUR")).toBe(2);
    expect(currencyMinorUnits("XYZ")).toBeNull();
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length);
    expect(CURRENCY_CODES.every((c) => /^[A-Z]{3}$/.test(c))).toBe(true);
  });

  it("refuses more decimals than the currency keeps", () => {
    expect(currencyDecimalsProblem("1000.5", "JPY")).toContain("whole numbers");
    expect(currencyDecimalsProblem("1000.00", "JPY")).toBeNull();
    expect(currencyDecimalsProblem(1000, "KRW")).toBeNull();
    expect(currencyDecimalsProblem("10.55", "USD")).toBeNull();
    expect(currencyDecimalsProblem("10.555", "USD")).toContain("at most 2 decimal places");
    expect(currencyDecimalsProblem("10.555", "KWD")).toBeNull();
  });
});

describe("the one currency table (#460)", () => {
  it("covers every currency the app offers, and every country's default currency", async () => {
    const { currencyOptions, countryOptions, defaultCurrencyForCountry } =
      await import("../client/lib/locale-options");
    const { allCurrencyCodes } = await import("../client/pages/reporting/currencies");
    const offered = new Set([
      ...currencyOptions().map((o) => o.value),
      ...allCurrencyCodes(),
      ...countryOptions()
        .map((o) => defaultCurrencyForCountry(o.value))
        .filter(Boolean),
    ]);
    for (const code of offered) expect(currencyInfo(code), code).not.toBeNull();
    expect(currencyOptions().map((o) => o.value)).toEqual([...CURRENCY_CODES]);
  });

  it("gives storage decimals, Stripe's unit and PayPal's decimals for each currency", () => {
    expect(currencyInfo("usd")).toMatchObject({
      decimals: 2,
      stripe: { exponent: 2, precision: 2 },
      paypalDecimals: 2,
    });
    expect(currencyInfo("JPY")).toMatchObject({
      decimals: 0,
      stripe: { exponent: 0, precision: 0 },
      paypalDecimals: 0,
    });
    // Stripe writes UGX ×100 but charges whole units; MGA is whole units at Stripe though ISO says 2.
    expect(currencyInfo("UGX")).toMatchObject({
      decimals: 0,
      stripe: { exponent: 2, precision: 0 },
    });
    expect(currencyInfo("MGA")).toMatchObject({ isoDecimals: 2, decimals: 0 });
    expect(currencyInfo("KWD")).toMatchObject({
      decimals: 3,
      stripe: { exponent: 3, precision: 2 },
      paypalDecimals: 2,
    });
    expect(currencyInfo("HUF")).toMatchObject({ decimals: 2, paypalDecimals: 0 });
    expect(currencyInfo("XYZ")).toBeNull();
    for (const code of CURRENCY_CODES) {
      const info = currencyInfo(code)!;
      expect(moneyDecimals(code), code).toBe(info.decimals);
      expect(stripeUnit(code), code).toEqual(info.stripe);
      expect(paypalDecimals(code), code).toBe(info.paypalDecimals);
    }
  });

  it("names currencies from the runtime's Intl data", () => {
    expect(currencyName("KWD", "en")).toBe("Kuwaiti Dinar");
  });
});
