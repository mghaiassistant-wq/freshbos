/**
 * The one currency table (#460): every currency Freshbos offers, with its ISO 4217 minor units, the
 * decimals Freshbos keeps (input, storage, display, emails, PDFs), and how Stripe and PayPal want
 * amounts written. money.ts (moneyDecimals), gateway-amounts.ts, the inputs and the validators all
 * read it. Shared by the API and the client. A static list,
 * so every runtime agrees (Intl.supportedValuesOf("currency") differs between engines and includes
 * long-withdrawn codes). Fund codes (BOV, CLF, USN, …) are left out: nobody is paid in them.
 *
 * Source: https://www.six-group.com/en/products-services/financial-information/data-standards.html
 * (ISO 4217 list one). A few recently withdrawn codes stay, so older books in them still validate.
 */

/** Currencies with no minor unit: amounts are whole units (ISO 4217 exponent 0). */
const ZERO_DECIMAL = [
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
];

/** Currencies with three decimals (ISO 4217 exponent 3). */
const THREE_DECIMAL = ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"];

/** Every other current currency (exponent 2), plus recently withdrawn ones (BGN, HRK, SLL, VEF, ZWL). */
const TWO_DECIMAL =
  `AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP
  BYN BZD CAD CDF CHF CNY COP CRC CUC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP
  GMD GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD
  MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN
  QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY
  TTD TWD TZS UAH USD UYU UZS VED VEF VES WST XCD XCG YER ZAR ZMW ZWG ZWL`
    .split(/\s+/)
    .filter(Boolean);

/**
 * Stripe's zero-decimal currencies (the amount is the charge, not ×100): https://docs.stripe.com/currencies.
 * MGA is one though ISO gives it 2 decimals.
 */
const STRIPE_ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
/**
 * ISK and UGX "transitioned to a zero-decimal currency, but backwards compatibility requires you to
 * represent it as a two-decimal value, where the decimal amount is always 00" (5 UGX → 500).
 */
const STRIPE_WHOLE_UNITS_AS_TWO_DECIMAL = new Set(["ISK", "UGX"]);
/** Stripe's three-decimal currencies: ×1000, and the last digit must be 0 (5.124 KWD → 5120). */
const STRIPE_THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);
/** PayPal: HUF, JPY and TWD "do not support decimals" (https://developer.paypal.com/api/rest/reference/currency-codes/). */
const PAYPAL_NO_DECIMALS = new Set(["HUF", "JPY", "TWD"]);
/**
 * The currencies PayPal takes payments in (https://developer.paypal.com/api/rest/reference/currency-codes/).
 * Any other (KWD, UGX, …) fails at PayPal with "Currency code is not currently supported", so it isn't offered.
 */
const PAYPAL_CURRENCIES = new Set(
  "AUD BRL CAD CNY CZK DKK EUR HKD HUF ILS JPY MYR MXN TWD NZD NOK PHP PLN GBP SGD SEK CHF THB USD".split(
    " ",
  ),
);

/** True when PayPal can take a payment in this currency (any case). */
export function paypalSupportsCurrency(code: string | null | undefined): boolean {
  return PAYPAL_CURRENCIES.has(
    String(code ?? "")
      .trim()
      .toUpperCase(),
  );
}

export type CurrencyInfo = {
  code: string;
  /** ISO 4217 minor units (JPY 0, USD 2, KWD 3). */
  isoDecimals: number;
  /**
   * The decimals Freshbos keeps for amounts in it: ISO's, except that a currency Stripe charges in
   * whole units only (MGA) is whole units too, so what is owed can always be charged exactly.
   */
  decimals: number;
  /** Stripe's integer amount: `exponent` digits after the point, of which `precision` can be charged. */
  stripe: { exponent: number; precision: number };
  /** Decimals PayPal accepts in an amount `value`. */
  paypalDecimals: number;
};

function info(code: string, isoDecimals: number): CurrencyInfo {
  const stripe = STRIPE_ZERO_DECIMAL.has(code)
    ? { exponent: 0, precision: 0 }
    : STRIPE_WHOLE_UNITS_AS_TWO_DECIMAL.has(code)
      ? { exponent: 2, precision: 0 }
      : STRIPE_THREE_DECIMAL.has(code)
        ? { exponent: 3, precision: 2 }
        : { exponent: 2, precision: 2 };
  return {
    code,
    isoDecimals,
    decimals: stripe.precision === 0 ? 0 : isoDecimals,
    stripe,
    paypalDecimals: PAYPAL_NO_DECIMALS.has(code) ? 0 : Math.min(2, isoDecimals),
  };
}

const TABLE = new Map<string, CurrencyInfo>([
  ...ZERO_DECIMAL.map((c) => [c, info(c, 0)] as const),
  ...TWO_DECIMAL.map((c) => [c, info(c, 2)] as const),
  ...THREE_DECIMAL.map((c) => [c, info(c, 3)] as const),
]);

/** Every currency code Freshbos accepts, sorted. */
export const CURRENCY_CODES: readonly string[] = [...TABLE.keys()].sort();

/** The table entry for a currency code (any case), or null for an unknown code. */
export function currencyInfo(code: string | null | undefined): CurrencyInfo | null {
  if (!code) return null;
  return TABLE.get(code.toUpperCase()) ?? null;
}

/** A currency's name in a locale ("Kuwaiti Dinar"), from the runtime's Intl data; the code if it has none. */
export function currencyName(code: string, locale?: string): string {
  try {
    return (
      new Intl.DisplayNames(locale ? [locale] : undefined, { type: "currency" }).of(code) ?? code
    );
  } catch {
    return code;
  }
}

/** True for a known ISO 4217 currency code (upper case, like "USD"). */
export function isKnownCurrency(code: unknown): code is string {
  return typeof code === "string" && TABLE.has(code);
}

/** ISO 4217 minor units of a known currency (JPY 0, USD 2, KWD 3), or null for an unknown code. */
export function currencyMinorUnits(code: string): number | null {
  return currencyInfo(code)?.isoDecimals ?? null;
}

/** The API's message for a currency code it doesn't know. */
export function unknownCurrencyMessage(code: string): string {
  return `${code} isn't a currency code Freshbos knows. Use an ISO 4217 code, such as USD or EUR.`;
}

/**
 * Why an amount can't be written in a currency, or null when it can: more decimals than the
 * currency keeps (1000.5 JPY doesn't exist; KWD keeps 3, most currencies 2).
 */
export function currencyDecimalsProblem(amount: string | number, code: string): string | null {
  const decimals = currencyInfo(code)?.decimals ?? 2;
  const text = String(amount).trim();
  const fraction = (/\.(\d*)$/.exec(text)?.[1] ?? "").replace(/0+$/, "");
  if (fraction.length <= Math.max(decimals, decimals === 0 ? 0 : 2)) return null;
  return decimals === 0
    ? `${code.toUpperCase()} amounts are whole numbers, with no decimals`
    : `${code.toUpperCase()} amounts have at most ${decimals} decimal places`;
}
