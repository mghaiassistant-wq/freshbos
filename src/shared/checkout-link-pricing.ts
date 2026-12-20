/**
 * The price, tax, tip and total of a checkout link payment, in minor units at the currency's scale
 * (moneyScale: cents, or thousandths for KWD). The server charges this and the checkout page shows
 * it, so the two can't drift apart (#523: the page once rounded tax through a float, a cent low).
 */
import { currencyMinor, formatCurrencyMinor, percentOfMinor, roundMinorToCurrency } from "./money";
import type { MoneyInput } from "./money";
import { stripeCardCharge } from "./gateway-amounts";

export type CheckoutLinkTotals = {
  baseMinor: number;
  taxMinor: number;
  tipMinor: number;
  totalMinor: number;
  /**
   * What Stripe is asked to charge (#523): the total in amounts Stripe can charge exactly (KWD in
   * 0.010s). A tip takes the rounding (`cardTipMinor`); without one, the price and tax are rounded up
   * and `cardRoundingMinor` (less than one step) is shown and recorded as card rounding.
   */
  chargeMinor: number;
  cardTipMinor: number;
  cardRoundingMinor: number;
};

/** Tax is `taxRate` percent of the price, rounded once (half away from zero) to an amount the currency holds. */
export function checkoutLinkTotalsMinor(
  price: MoneyInput,
  taxRate: MoneyInput,
  tip: MoneyInput,
  currency?: string | null,
): CheckoutLinkTotals {
  const baseMinor = roundMinorToCurrency(currencyMinor(price, currency), currency);
  const taxMinor = roundMinorToCurrency(percentOfMinor(baseMinor, taxRate), currency);
  const tipMinor = roundMinorToCurrency(currencyMinor(tip, currency), currency);
  const card = stripeCardCharge(baseMinor + taxMinor, tipMinor, currency);
  return {
    baseMinor,
    taxMinor,
    tipMinor,
    totalMinor: baseMinor + taxMinor + tipMinor,
    chargeMinor: card.chargeMinor,
    cardTipMinor: card.tipMinor,
    cardRoundingMinor: card.roundingMinor,
  };
}

/** Minor units at the currency's scale as a number (for display): 1001 USD → 10.01, 11083 KWD → 11.083. */
export function checkoutMinorNumber(minor: number, currency?: string | null): number {
  return Number(formatCurrencyMinor(minor, currency));
}
