/**
 * How each payment gateway wants an amount written, per currency, in one place. Freshbos keeps
 * amounts as decimals; Stripe takes an integer in the currency's "minor unit" and PayPal a decimal
 * string, and both have currencies that break the ISO 4217 rules.
 *
 * Stripe (https://docs.stripe.com/currencies):
 * - Zero-decimal currencies: the amount is the charge, not ×100 (500 JPY → `500`).
 * - Special cases: ISK and UGX "transitioned to a zero-decimal currency, but backwards
 *   compatibility requires you to represent it as a two-decimal value, where the decimal amount is
 *   always `00`" (5 UGX → `500`), and fractions can't be charged. So they are NOT in the
 *   zero-decimal set, and are rounded to whole units before ×100.
 * - Three-decimal currencies (BHD, JOD, KWD, OMR, TND): ×1000, and the last digit must be 0
 *   (5.124 KWD is charged as `5120`).
 * - HUF and TWD are two-decimal for charges (only payouts are whole units), so they are plain ×100.
 *
 * PayPal (https://developer.paypal.com/api/rest/reference/currency-codes/): HUF, JPY and TWD
 * "do not support decimals. If you pass a decimal amount, an error occurs."
 */
import { currencyInfo } from "./currencies";
import type { MoneyInput } from "./money";
import { formatCurrencyMinor, formatMinor, moneyDecimals, moneyScale, parseMinor } from "./money";

export type GatewayUnit = {
  /** Digits after the decimal point in the integer the gateway takes (JPY 0, USD 2, KWD 3). */
  exponent: number;
  /** Decimals that can actually be charged (ISK/UGX 0 though written ×100; KWD 2 as the last digit is 0). */
  precision: number;
};

/** How Stripe writes amounts in a currency, from the currency table (src/shared/currencies.ts). */
export function stripeUnit(currency: string): GatewayUnit {
  return currencyInfo(currency)?.stripe ?? { exponent: 2, precision: 2 };
}

/**
 * An amount as Stripe's integer `amount`, computed exactly (no float multiplication), rounded half
 * away from zero to what the currency can be charged in.
 */
export function toStripeAmount(amount: MoneyInput, currency: string): number {
  const { exponent, precision } = stripeUnit(currency);
  return parseMinor(amount, precision) * 10 ** (exponent - precision);
}

/**
 * An amount in Stripe's integer exactly, without rounding it to what Stripe can charge: for the
 * lines of a Checkout Session, whose total alone must be on the step (#668: Stripe refuses an ISK
 * session whose total isn't divisible by 100, and accepts lines that aren't).
 */
export function toStripeAmountExact(amount: MoneyInput, currency: string): number {
  return parseMinor(amount, stripeUnit(currency).exponent);
}

/**
 * The smallest amount Stripe charges in each currency, in major units
 * (https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts). Others need about USD 0.50
 * after conversion; and every charge must also be worth about 0.50 in the account's own currency,
 * which only Stripe knows (its amount_too_small refusal, mapped to a clear message, #764).
 */
const STRIPE_MINIMUM_CHARGE: Record<string, string> = {
  USD: "0.50",
  AED: "2.00",
  AUD: "0.50",
  BGN: "1.00",
  BRL: "0.50",
  CAD: "0.50",
  CHF: "0.50",
  CZK: "15.00",
  DKK: "2.50",
  EUR: "0.50",
  GBP: "0.30",
  HKD: "4.00",
  HUF: "175.00",
  INR: "0.50",
  JPY: "50",
  MXN: "10.00",
  MYR: "2.00",
  NOK: "3.00",
  NZD: "0.50",
  PLN: "2.00",
  RON: "2.00",
  SEK: "3.00",
  SGD: "0.50",
  THB: "10.00",
};

/** Stripe's smallest charge in a currency, in minor units at its scale (moneyScale): JPY 50 → 5000. */
export function stripeMinimumChargeMinor(currency?: string | null): number {
  const min = STRIPE_MINIMUM_CHARGE[(currency ?? "").toUpperCase()] ?? "0.50";
  return parseMinor(min, moneyScale(currency));
}

/** The payment gateways that charge an invoice online. */
export type ChargeGateway = "stripe" | "paypal";

/**
 * Minor units (moneyScale: cents, or thousandths for KWD) between two amounts Stripe can charge
 * exactly in a currency: 10 for KWD, BHD… (0.010: the last digit is 0), 100 for JPY, UGX and ISK
 * (whole units), else 1. Anything in between is rounded by Stripe (toStripeAmount).
 */
export function stripeChargeStepMinor(currency?: string | null): number {
  const { precision } = stripeUnit(currency ?? "");
  return 10 ** Math.max(0, moneyScale(currency) - precision);
}

/**
 * Minor units between two amounts PayPal can charge exactly in a currency: 100 for HUF and TWD,
 * which PayPal takes in whole units while Freshbos keeps cents (#535), else 1 (toPayPalValue).
 */
export function paypalChargeStepMinor(currency?: string | null): number {
  return 10 ** Math.max(0, moneyScale(currency) - paypalDecimals(currency ?? ""));
}

/** The charge step of a gateway in a currency (stripeChargeStepMinor, paypalChargeStepMinor). */
export function chargeStepMinor(
  currency?: string | null,
  gateway: ChargeGateway = "stripe",
): number {
  return gateway === "paypal" ? paypalChargeStepMinor(currency) : stripeChargeStepMinor(currency);
}

/** True when Stripe (or PayPal) can charge exactly this amount (minor units at the currency's scale). */
export function isStripeChargeable(
  minor: number,
  currency?: string | null,
  gateway: ChargeGateway = "stripe",
): boolean {
  return minor % chargeStepMinor(currency, gateway) === 0;
}

/**
 * The step a card (or PayPal) payment in this currency is charged in, as text for a message ("0.010"
 * for KWD, "1" for JPY), or null when every amount Freshbos keeps can be charged exactly.
 */
export function stripeChargeStepText(
  currency?: string | null,
  gateway: ChargeGateway = "stripe",
): string | null {
  const step = chargeStepMinor(currency, gateway);
  if (step === 1) return null;
  const text = formatCurrencyMinor(step, currency);
  return text.replace(/\.0+$/, "");
}

/**
 * What a card payment charges in Stripe (#523), or a PayPal payment in PayPal (#535): the invoice
 * part `amountMinor`, rounded UP to an amount the gateway can charge (so a full payment always
 * settles the balance), and a tip. A tip takes the rounding: the total is rounded (half up) to a
 * chargeable amount and the tip is what's left above the invoice part, so the invoice is paid exactly
 * what was chosen and no fraction becomes an overpayment credit. Without a tip, `roundingMinor` is
 * what the charge is above the invoice part: less than one step, recorded as Card Rounding income
 * when the payment arrives. All amounts are minor units at the currency's scale (thousandths for KWD).
 */
export function stripeCardCharge(
  amountMinor: number,
  tipMinor: number,
  currency?: string | null,
  gateway: ChargeGateway = "stripe",
): { chargeMinor: number; tipMinor: number; roundingMinor: number } {
  const step = chargeStepMinor(currency, gateway);
  const settles = Math.ceil(amountMinor / step) * step;
  if (tipMinor <= 0)
    return { chargeMinor: settles, tipMinor: 0, roundingMinor: settles - amountMinor };
  const rounded = Math.floor((amountMinor + tipMinor + step / 2) / step) * step;
  const chargeMinor = Math.max(settles, rounded);
  const tip = chargeMinor - amountMinor;
  return { chargeMinor, tipMinor: tip, roundingMinor: 0 };
}

/** Stripe's integer `amount` back as a decimal amount in the currency. */
export function fromStripeAmount(amount: number, currency: string): number {
  const { exponent } = stripeUnit(currency);
  return Number(formatMinor(amount, exponent));
}

/** Decimals PayPal accepts in an amount `value` for a currency. */
export function paypalDecimals(currency: string): number {
  return currencyInfo(currency)?.paypalDecimals ?? 2;
}

/**
 * An amount in Freshbos' minor units for the currency (moneyScale: cents, or thousandths for KWD) as
 * PayPal's `value` string: "12.50", or "1250" for JPY (rounded half away from zero to whole units).
 */
export function toPayPalValue(minor: number, currency: string): string {
  const decimals = paypalDecimals(currency);
  return formatMinor(parseMinor(formatMinor(minor, moneyScale(currency)), decimals), decimals);
}

/**
 * Stripe's balance transaction `exchange_rate` as a rate between whole units. Stripe's rate converts
 * its integer amounts (101,884 JPY × 0.891506 = 90,830 CAD cents), so currencies with different
 * Stripe exponents need the difference applied: 1 JPY = 0.00891506 CAD.
 */
export function stripeMajorRate(exchangeRate: number, from: string, to: string): number {
  return exchangeRate * 10 ** (stripeUnit(from).exponent - stripeUnit(to).exponent);
}

/**
 * A Stripe fee filled by converting it from the account's settlement currency (#476): Stripe's own
 * figures, kept in an online payment order's raw JSON (`stripe_fee`, status "converted"), as a note
 * for the approximate fee shown in the payment's currency. Null for any other order.
 */
export function stripeConvertedFeeNote(
  raw: unknown,
  paymentCurrency?: string | null,
): string | null {
  if (!raw || typeof raw !== "object") return null;
  const sf = (raw as Record<string, unknown>).stripe_fee;
  if (!sf || typeof sf !== "object") return null;
  const { status, currency, fee, net, exchange_rate } = sf as Record<string, unknown>;
  if (status !== "converted" || typeof currency !== "string") return null;
  const cur = currency.toUpperCase();
  const amount = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v)
      ? `${formatMinor(v, stripeUnit(cur).exponent)} ${cur}`
      : null;
  const parts = [
    `Approximate: Stripe charged the fee in ${cur}`,
    amount(fee) ? `fee ${amount(fee)}` : null,
    amount(net) ? `net ${amount(net)}` : null,
  ].filter(Boolean);
  const major =
    typeof exchange_rate === "number" && exchange_rate > 0 && paymentCurrency
      ? stripeMajorRate(exchange_rate, paymentCurrency, cur)
      : null;
  const rate =
    major !== null && paymentCurrency
      ? `, converted at 1 ${paymentCurrency.toUpperCase()} = ${Number(major.toPrecision(6))} ${cur}`
      : "";
  return `${parts.join(", ")}${rate}.`;
}

export function gatewayPayments(gateway: ChargeGateway): string {
  return gateway === "paypal" ? "PayPal payments" : "Card payments";
}

/**
 * Decimals an amount is typed with when the gateway can only take it in its steps (#546): 2 for KWD
 * on Stripe (0.010 steps), 0 for HUF and TWD on PayPal (whole units), else the currency's own.
 */
export function chargeStepDecimals(
  currency?: string | null,
  gateway: ChargeGateway = "stripe",
): number {
  const step = chargeStepMinor(currency, gateway);
  return Math.max(0, moneyScale(currency) - Math.round(Math.log10(step)));
}

/**
 * Why the gateway can't refund exactly this partial amount (#546), or null. Stripe refunds KWD in
 * steps of 0.010 (it would round a 1.005 refund to 1.010) and JPY in whole yen; PayPal refuses
 * decimals in HUF, JPY and TWD. A refund of everything still refundable is always fine: it's what
 * was charged, less refunds made in the same steps. Minor units at the currency's scale.
 */
export function refundAmountProblem(
  amountMinor: number,
  refundableMinor: number,
  currency: string,
  gateway: ChargeGateway = "stripe",
): string | null {
  const step = chargeStepMinor(currency, gateway);
  if (step === 1 || amountMinor === refundableMinor || amountMinor % step === 0) return null;
  const code = currency.toUpperCase();
  return `${gateway === "paypal" ? "PayPal" : "Stripe"} refunds ${code} in steps of ${stripeChargeStepText(code, gateway)}: enter an amount in those steps, or refund the full payment.`;
}

/**
 * The largest tip a client can add to an online payment, in the currency's major units. The portal
 * says so before paying, and the server refuses more (#701).
 */
export const MAX_TIP = 1_000_000;

/** Who a refusal is shown to: the client paying online, or staff charging a card (#545). */
export type CardStepAudience = "client" | "staff";

/**
 * A balance split into the part the gateway can charge (whole steps, ¥8,765) and the fraction it
 * can't (¥0.50). Minor units at the currency's scale.
 */
export function splitCardStep(
  balanceMinor: number,
  code: string,
  gateway: ChargeGateway = "stripe",
): { wholeMinor: number; fractionMinor: number } {
  const step = chargeStepMinor(code, gateway);
  const wholeMinor = Math.floor(balanceMinor / step) * step;
  return { wholeMinor, fractionMinor: balanceMinor - wholeMinor };
}

/** The whole units of a split balance as text, without empty decimals ("8765 JPY", not "8765.00"). */
export function wholeStepText(wholeMinor: number, code: string): string {
  return `${formatCurrencyMinor(wholeMinor, code).replace(/\.0+$/, "")} ${code}`;
}

/**
 * Why a balance a card can't settle exactly can't be paid online: below the smallest amount a card is
 * charged in (KWD 0.005, a pre-#459 ¥0.50), or a whole-unit currency's balance with a fraction
 * (¥8,765.50). Staff settle a balance below one step by recording it as a payment. A whole-unit
 * fraction is settled the other way round (#545): charge the whole units by card first, then record
 * the fraction as a payment, since a JPY, ISK or UGX payment of a fraction is refused while more
 * than the fraction is still owed. Clients are told to contact the business; staff get those steps.
 */
export function belowCardStepMessage(
  balanceMinor: number,
  code: string,
  gateway: ChargeGateway = "stripe",
  audience: CardStepAudience = "client",
): string {
  const amount = `${formatCurrencyMinor(balanceMinor, code)} ${code}`;
  const payer = gateway === "paypal" ? "PayPal" : "a card";
  const online = gateway === "paypal" ? "with PayPal" : "online";
  if (balanceMinor < chargeStepMinor(code, gateway)) {
    const why = `The ${amount} left on this invoice is less than the smallest amount ${payer} can be charged in ${code} (${stripeChargeStepText(code, gateway)})`;
    return audience === "staff"
      ? `${why}, so it can't be charged. Record it as a payment to settle the invoice.`
      : `${why}, so it can't be paid ${online}. Please contact the business to settle it.`;
  }
  const why = `The ${amount} left on this invoice includes a fraction of a unit, which ${payer} can't be charged in ${code}`;
  if (audience === "client")
    return `${why}, so it can't be paid ${online}. Please contact the business to settle it.`;
  const { wholeMinor, fractionMinor } = splitCardStep(balanceMinor, code, gateway);
  return `${why}. Charge the whole ${wholeStepText(wholeMinor, code)} first, then record the ${formatCurrencyMinor(fractionMinor, code)} ${code} left as a payment.`;
}

/**
 * Why Stripe can't be asked to charge this amount of an invoice (#523, #508), or null: a partial
 * amount between steps (KWD 10.005), or a whole balance below one step (a pre-#459 ¥0.50, which
 * would come back as a new fraction of credit). The full balance between steps is fine: it is charged
 * rounded up (stripeCardCharge).
 */
export function cardAmountProblem(
  amountMinor: number,
  outstandingMinor: number,
  currency: string,
  gateway: ChargeGateway = "stripe",
  audience: CardStepAudience = "client",
): { status: 400 | 409; code: string; message: string } | null {
  const step = chargeStepMinor(currency, gateway);
  if (step === 1 || amountMinor % step === 0) return null;
  if (amountMinor !== outstandingMinor)
    return {
      status: 400,
      code: "invalid_amount",
      message: `${gatewayPayments(gateway)} in ${currency} are charged in steps of ${stripeChargeStepText(currency, gateway)}: enter an amount in those steps, or pay the full balance.`,
    };
  // A whole-unit currency's fraction (only from before #459) can't be card rounding either: those
  // currencies keep no fractions, so it would come back as a new fraction of credit.
  if (amountMinor < step || moneyDecimals(currency) === 0)
    return {
      status: 409,
      code: "below_card_minimum",
      message: belowCardStepMessage(amountMinor, currency, gateway, audience),
    };
  return null;
}
