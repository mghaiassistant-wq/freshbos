import { describe, expect, it } from "vite-plus/test";
import { checkoutLinkTotalsMinor, checkoutMinorNumber } from "./checkout-link-pricing";
import { moneyText } from "./money";

describe("checkout link totals (#523)", () => {
  it("rounds tax once, exactly, as the server charges it", () => {
    // 8.2 * 7.5 is 61.49999… as a float; the exact tax is 61.5 cents → 62.
    const usd = checkoutLinkTotalsMinor("8.20", 7.5, 0, "USD");
    expect(usd).toMatchObject({ baseMinor: 820, taxMinor: 62, tipMinor: 0, totalMinor: 882 });
    // USD is charged to the cent: Stripe is asked for the total as shown.
    expect(usd).toMatchObject({ chargeMinor: 882, cardTipMinor: 0, cardRoundingMinor: 0 });
    expect(checkoutMinorNumber(usd.totalMinor, "USD")).toBe(8.82);
  });

  it("keeps a three-decimal currency's fils", () => {
    const kwd = checkoutLinkTotalsMinor("10.555", "5", "1.255", "KWD");
    expect(kwd).toMatchObject({
      baseMinor: 10555,
      taxMinor: 528,
      tipMinor: 1255,
      totalMinor: 12338,
    });
    // Stripe charges KWD in 0.010s: the tip takes the rounding (12.338 → 12.340, tip 1.257).
    expect(kwd).toMatchObject({ chargeMinor: 12340, cardTipMinor: 1257, cardRoundingMinor: 0 });
    expect(checkoutMinorNumber(kwd.taxMinor, "KWD")).toBe(0.528);
    expect(checkoutMinorNumber(kwd.totalMinor - kwd.tipMinor, "KWD")).toBe(11.083);
  });

  it("rounds a whole-unit currency's tax to whole units", () => {
    const jpy = checkoutLinkTotalsMinor("1001", 7.5, 0, "JPY");
    expect(checkoutMinorNumber(jpy.taxMinor, "JPY")).toBe(75);
    expect(checkoutMinorNumber(jpy.totalMinor, "JPY")).toBe(1076);
  });
});

describe("checkout link card charge in KWD (#523)", () => {
  it("shows and charges a total Stripe can take: 10.555 @ 5% is 11.090, 0.007 card rounding", () => {
    const kwd = checkoutLinkTotalsMinor("10.555", "5", 0, "KWD");
    expect(kwd.totalMinor).toBe(11083);
    expect(kwd).toMatchObject({ chargeMinor: 11090, cardTipMinor: 0, cardRoundingMinor: 7 });
  });

  it("charges exactly what the page shows for every KWD price and rate pair", () => {
    for (let price = 10_000; price < 10_400; price += 7) {
      for (const rate of [0, 2.5, 5, 7.5, 13, 15]) {
        for (const tip of [0, 1, 1255]) {
          const t = checkoutLinkTotalsMinor(price / 1000, rate, tip / 1000, "KWD");
          expect(t.chargeMinor % 10).toBe(0);
          expect(t.chargeMinor).toBe(
            t.baseMinor + t.taxMinor + t.cardTipMinor + t.cardRoundingMinor,
          );
          expect(t.cardRoundingMinor).toBeLessThan(10);
          expect(t.chargeMinor).toBeGreaterThanOrEqual(t.baseMinor + t.taxMinor);
        }
      }
    }
  });
});

describe("pay page amounts in the currency's decimals (#523)", () => {
  it("sends KWD deposits, partials and tips with three decimals", () => {
    expect(moneyText(24.69 / 2, "KWD")).toBe("12.345");
    expect(moneyText(15.555, "KWD")).toBe("15.555");
    expect(moneyText(1.255, "KWD")).toBe("1.255");
    expect(moneyText(12.5, "USD")).toBe("12.50");
    expect(moneyText(1235, "JPY")).toBe("1235");
  });
});
