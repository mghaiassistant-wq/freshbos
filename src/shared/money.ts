/**
 * Exact money helpers.
 *
 * Amounts are stored as decimal TEXT (e.g. "12.30") for compatibility with the
 * FreshBooks data model. All arithmetic must happen in integer minor units
 * (cents for a 2-decimal currency) so results never depend on binary floating
 * point: `parseMinor("1.005", 2)` is exactly 101 (half-up), whereas
 * `Math.round(1.005 * 100)` is 100 and `(1.005).toFixed(2)` is "1.00".
 *
 * Rounding is half away from zero ("commercial" rounding), which is what
 * FreshBooks and most invoicing tools use.
 */

import { currencyInfo } from "./currencies";

export type MoneyInput = string | number | bigint | null | undefined;

const DECIMAL_RE = /^([+-])?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** Minor-unit exponent for an ISO 4217 currency (JPY → 0, KWD → 3, default 2). */
export function currencyDecimals(currencyCode?: string | null): number {
  if (!currencyCode) return 2;
  try {
    const digits = new Intl.NumberFormat("en", {
      style: "currency",
      currency: currencyCode,
    }).resolvedOptions().maximumFractionDigits;
    return typeof digits === "number" ? digits : 2;
  } catch {
    return 2;
  }
}

/**
 * The decimals Freshbos keeps for an amount in a currency, from the one currency table
 * (src/shared/currencies.ts): 0 for whole-unit currencies (JPY, UGX, and MGA, which Stripe charges in
 * whole units), 3 for three-decimal ones (KWD, BHD, JOD, OMR, TND, IQD, LYD: #460), else 2 (also for
 * an unknown code). The one currency-precision rule for input, storage, document totals, emails,
 * PDFs and the portal.
 */
export function moneyDecimals(currencyCode?: string | null): number {
  return currencyInfo(currencyCode)?.decimals ?? 2;
}

/**
 * The decimals of a currency's "minor" integer amounts (what `*Minor` values count) and of stored
 * amount text: 3 for a three-decimal currency (fils), else 2 (cents; a whole-unit currency is kept
 * in cents too, in steps of 100, so its stored text stays "1235.00").
 */
export function moneyScale(currencyCode?: string | null): number {
  return moneyDecimals(currencyCode) === 3 ? 3 : 2;
}

/** A decimal amount as minor units at the currency's scale (moneyScale): "10.005" KWD → 10005, "10.01" USD → 1001. */
export function currencyMinor(value: MoneyInput, currencyCode?: string | null): number {
  return parseMinor(value, moneyScale(currencyCode));
}

/** Minor units at the currency's scale as stored text: 10005 KWD → "10.005", 1001 USD → "10.01". */
export function formatCurrencyMinor(minor: number | bigint, currencyCode?: string | null): string {
  return formatMinor(minor, moneyScale(currencyCode));
}

/** An amount as stored text in the currency's scale: "10.005" for KWD, "10.01" for USD, "1235.00" for JPY. */
export function storedMoney(value: MoneyInput, currencyCode?: string | null): string {
  return normalizeMoney(value, moneyScale(currencyCode));
}

/** An amount (a float) rounded, half away from zero, to the currency's scale: 3 decimals for KWD, else 2. */
export function roundMoney(value: number, currencyCode?: string | null): number {
  const scale = moneyScale(currencyCode);
  return Number(formatMinor(parseMinor(value, scale), scale));
}

/**
 * An amount in thousandths, whatever its currency: exact for every amount Freshbos stores (2 or 3
 * decimals, #460). For code that only adds, compares and writes back amounts (refunds, portal lists);
 * write the result with fromThousandths. Anything that multiplies or divides (tax, percents) rounds
 * in the currency's own units instead (currencyMinor, roundMinorToCurrency).
 */
export function toThousandths(value: MoneyInput): number {
  return parseMinor(value, 3);
}

/** Thousandths as stored text: at least 2 decimals, a third only when it isn't 0 (10010 → "10.01", 10005 → "10.005"). */
export function fromThousandths(minor: number | bigint): string {
  const text = formatMinor(minor, 3);
  return text.endsWith("0") ? text.slice(0, -1) : text;
}

/** Intl options that show an amount with the decimals the currency keeps (¥1,235; KWD 10.005; $5.00). */
export function moneyFractionDigits(currencyCode?: string | null): {
  minimumFractionDigits: number;
  maximumFractionDigits: number;
} {
  const d = moneyDecimals(currencyCode);
  return { minimumFractionDigits: d, maximumFractionDigits: d };
}

/** An amount as a form field's text, in the decimals the currency keeps: "12345" for JPY, "12.50" for USD, "1.250" for KWD. */
export function moneyText(value: MoneyInput, currencyCode?: string | null): string {
  return normalizeMoney(value, moneyDecimals(currencyCode));
}

/** Minor units (moneyScale) per smallest amount in a currency: 100 for JPY, 1 for USD and KWD. */
export function minorStep(currencyCode?: string | null): number {
  return 10 ** (moneyScale(currencyCode) - moneyDecimals(currencyCode));
}

/** Minor units rounded, half away from zero, to an amount the currency can hold (12345.50 JPY → 12346). */
export function roundMinorToCurrency(minor: number, currencyCode?: string | null): number {
  const step = minorStep(currencyCode);
  if (step === 1) return Math.round(minor);
  const units = Math.sign(minor) * Math.round(Math.abs(minor) / step);
  return units * step || 0;
}

/** Divide a bigint by 10^shift, rounding half away from zero. */
function roundShift(value: bigint, shift: number): bigint {
  if (shift <= 0) return value * 10n ** BigInt(-shift);
  const divisor = 10n ** BigInt(shift);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  let q = abs / divisor;
  if ((abs % divisor) * 2n >= divisor) q += 1n;
  return negative ? -q : q;
}

/** Divide two bigints rounding half away from zero. */
function divRound(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new RangeError("Division by zero");
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let q = n / d;
  if ((n % d) * 2n >= d) q += 1n;
  return negative ? -q : q;
}

/**
 * Parse a decimal amount into exact scaled integer units as a bigint, i.e.
 * value × 10^decimals rounded half away from zero. Strings are parsed digit by
 * digit (never through a float). Thousands separators and currency symbols are
 * not accepted; returns null for anything that is not a plain decimal number.
 */
export function parseScaled(value: MoneyInput, decimals = 2): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value * 10n ** BigInt(decimals);
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Shortest round-trip representation: 1.005 → "1.005", so it rounds as a human expects.
    text = String(value);
  } else {
    text = value.trim();
  }
  if (!text) return null;
  const match = DECIMAL_RE.exec(text);
  if (!match) return null;
  const [, sign, intPart = "", fracPart = "", expPart] = match;
  if (!intPart && !fracPart) return null;
  const exponent = expPart ? Number(expPart) : 0;
  const digits = BigInt(`${intPart}${fracPart}` || "0");
  // digits × 10^(exponent - fracPart.length) × 10^decimals
  const scale = exponent - fracPart.length + decimals;
  const scaled = scale >= 0 ? digits * 10n ** BigInt(scale) : roundShift(digits, -scale);
  return sign === "-" ? -scaled : scaled;
}

/** Parse a decimal amount into integer minor units. Invalid/empty input → 0. */
export function parseMinor(value: MoneyInput, decimals = 2): number {
  return Number(parseScaled(value, decimals) ?? 0n);
}

/** Format integer minor units as a fixed-decimal string, e.g. 1234 → "12.34", -5 → "-0.05". */
export function formatMinor(minor: number | bigint, decimals = 2): string {
  const value = typeof minor === "bigint" ? minor : BigInt(Math.round(minor));
  const negative = value < 0n;
  const abs = (negative ? -value : value).toString();
  if (decimals <= 0) return `${negative ? "-" : ""}${abs}`;
  const padded = abs.padStart(decimals + 1, "0");
  const out = `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
  return negative ? `-${out}` : out;
}

/** Normalize any decimal amount to a fixed string with exactly `decimals` places (half-up). */
export function normalizeMoney(value: MoneyInput, decimals = 2): string {
  return formatMinor(parseMinor(value, decimals), decimals);
}

/** Exact sum of decimal amounts, returned as a fixed string. */
export function sumMoney(values: MoneyInput[], decimals = 2): string {
  return formatMinor(
    values.reduce<bigint>((sum, v) => sum + (parseScaled(v, decimals) ?? 0n), 0n),
    decimals,
  );
}

/** Exact `a - b`, returned as a fixed string. */
export function subtractMoney(a: MoneyInput, b: MoneyInput, decimals = 2): string {
  return formatMinor((parseScaled(a, decimals) ?? 0n) - (parseScaled(b, decimals) ?? 0n), decimals);
}

/** Precision used for percentage rates (supports rates like 14.975%). */
const RATE_DECIMALS = 6;

/**
 * Tax on `amountMinor` at `ratePercent` (e.g. "13" or 14.975), in minor units,
 * rounded half away from zero once at the end.
 */
export function percentOfMinor(amountMinor: number, ratePercent: MoneyInput): number {
  const rate = parseScaled(ratePercent, RATE_DECIMALS) ?? 0n;
  if (rate === 0n) return 0;
  return Number(
    divRound(BigInt(Math.round(amountMinor)) * rate, 100n * 10n ** BigInt(RATE_DECIMALS)),
  );
}

/**
 * `amountMinor` plus `percent` of it (a markup), in minor units, rounded half away from zero once:
 * 108.50 + 15% is exactly 124.775, so 12478 cents (never the float 124.77499…).
 */
export function withMarkupMinor(amountMinor: number, percent: MoneyInput): number {
  return Math.round(amountMinor) + percentOfMinor(amountMinor, percent);
}

/**
 * Tax portion already included in a tax-inclusive `grossMinor` at `ratePercent`:
 * gross − gross / (1 + rate/100), rounded half away from zero.
 */
export function inclusiveTaxMinor(grossMinor: number, ratePercent: MoneyInput): number {
  const rate = parseScaled(ratePercent, RATE_DECIMALS) ?? 0n;
  if (rate <= 0n) return 0;
  const gross = BigInt(Math.round(grossMinor));
  const hundred = 100n * 10n ** BigInt(RATE_DECIMALS);
  const net = divRound(gross * hundred, hundred + rate);
  return Number(gross - net);
}

/** Line taxes for one or two tax rates, optionally compounding the second on top of the first. */
export function lineTaxesMinor(
  subtotalMinor: number,
  rate1: MoneyInput,
  rate2: MoneyInput,
  compound = false,
): { tax1: number; tax2: number } {
  const tax1 = percentOfMinor(subtotalMinor, rate1);
  const tax2 = percentOfMinor(compound ? subtotalMinor + tax1 : subtotalMinor, rate2);
  return { tax1, tax2 };
}

/**
 * Unit prices (rates) keep up to this many decimals, e.g. 0.333 or 12.3456. Line amounts and every
 * total are still whole cents: line amount = round2(qty × unit cost), totals are sums of line amounts.
 */
export const UNIT_COST_DECIMALS = 4;
/** Precision used for quantities when computing a line amount. */
export const QTY_DECIMALS = 6;

/**
 * Hourly billable rates (team members, projects, services and the Generate Invoice override) are
 * whole cents, as in FreshBooks, so "1.5 h × $75.56" always multiplies out to the line amount.
 * Invoice and bill line unit prices are separate and keep up to UNIT_COST_DECIMALS.
 */
export const HOURLY_RATE_DECIMALS = 2;

/** Why a typed hourly rate can't be used, or null when it can (blank is fine: no rate). */
export function hourlyRateProblem(value: MoneyInput, label = "the rate"): string | null {
  const text = typeof value === "number" ? String(value) : String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d*(\.\d*)?$/.test(text) || !/\d/.test(text)) return `Enter ${label} as a number.`;
  if ((text.split(".")[1]?.length ?? 0) > HOURLY_RATE_DECIMALS)
    return `Use at most ${HOURLY_RATE_DECIMALS} decimals for ${label}.`;
  return null;
}

/**
 * An hourly rate typed for a team member or a project's team (#602 review): blank is "no rate"
 * (null); otherwise a plain number with at most HOURLY_RATE_DECIMALS decimals, not negative and
 * not above MAX_MONEY_TEXT. `allowZero: false` refuses 0 (use blank to clear). Returns the rate or
 * an error message.
 *
 * `stored` is the rate already saved for this field. A value equal to it is accepted as is, even
 * with more decimals (#680): rates saved before v0.7.2 can have 3 ("75.555"), and an edit that
 * doesn't touch the rate must still save. They are never rounded silently, because the rate prices
 * unbilled time; a new value must follow the rules.
 */
export function checkedHourlyRate(
  value: unknown,
  label = "the rate",
  options: { allowZero?: boolean; stored?: number | null } = {},
): { rate: number | null } | { error: string } {
  if (value === null || value === undefined) return { rate: null };
  if (typeof value === "number" && !Number.isFinite(value))
    return { error: `Enter ${label} as a number.` };
  if (typeof value !== "number" && typeof value !== "string")
    return { error: `Enter ${label} as a number.` };
  const text = typeof value === "number" ? String(value) : value.trim();
  if (!text) return { rate: null };
  if (text.startsWith("-")) return { error: `${capitalize(label)} can't be negative.` };
  if (isStoredRate(text, options.stored)) return { rate: options.stored };
  const problem = hourlyRateProblem(text, label);
  if (problem) return { error: problem };
  const minor = parseMinor(text, HOURLY_RATE_DECIMALS);
  if (minor > MAX_MONEY_MINOR)
    return { error: `${capitalize(label)} can be at most ${MAX_MONEY_TEXT}.` };
  if (minor === 0 && options.allowZero === false)
    return { error: `Enter ${label} above 0, or leave it blank.` };
  return { rate: minor / 10 ** HOURLY_RATE_DECIMALS };
}

/** True when typed rate text is exactly a positive rate already saved (a legacy 3-decimal one, #680). */
export function isStoredRate(text: string, stored: number | null | undefined): stored is number {
  if (typeof stored !== "number" || !Number.isFinite(stored) || stored <= 0) return false;
  const t = text.trim();
  return /^\d*(\.\d*)?$/.test(t) && /\d/.test(t) && Number(t) === stored;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** An hourly rate as stored: rounded half-up to whole cents, never negative (bad input → 0). */
export function normalizeHourlyRate(value: MoneyInput): number {
  const minor = parseMinor(value, HOURLY_RATE_DECIMALS);
  return minor > 0 ? minor / 10 ** HOURLY_RATE_DECIMALS : 0;
}

/** A unit cost rounded to UNIT_COST_DECIMALS, as a number (0.33333 → 0.3333). */
export function normalizeUnitCost(value: MoneyInput): number {
  return Number(parseScaled(value, UNIT_COST_DECIMALS) ?? 0n) / 10 ** UNIT_COST_DECIMALS;
}

/** A unit cost as stored and shown: at least 2 decimals, up to UNIT_COST_DECIMALS (0.333 → "0.333", 5 → "5.00"). */
export function formatUnitCost(value: MoneyInput): string {
  const fixed = formatMinor(parseScaled(value, UNIT_COST_DECIMALS) ?? 0n, UNIT_COST_DECIMALS);
  return fixed.replace(/(\.\d\d\d*?)0+$/, "$1");
}

/**
 * An item's rate as stored text: a line's unit-cost precision (up to UNIT_COST_DECIMALS, like
 * formatUnitCost), never fewer decimals than the currency's stored scale (moneyScale: "25.50",
 * "1500.00" JPY, "1.500" KWD). An item saved from a line at 0.0055 keeps that exact rate (#688), and
 * Import Items stores what it reads the same way (#763).
 */
export function storedItemRate(value: MoneyInput, currencyCode?: string | null): string {
  const text = formatUnitCost(value);
  const scale = moneyScale(currencyCode);
  const [whole, frac = ""] = text.split(".");
  return frac.length >= scale ? text : `${whole}.${frac.padEnd(scale, "0")}`;
}

/**
 * Why a typed item rate can't be stored, or null when it can: the unit-cost precision (up to
 * UNIT_COST_DECIMALS decimals, as on a document line), whole units for a whole-unit currency (JPY),
 * and the usual maximum (moneyAmountProblem).
 */
export function itemRateProblem(value: MoneyInput, currencyCode?: string | null): string | null {
  const scaled = parseScaled(value, 6);
  if (scaled === null) return "Enter the amount as a number, like 125.50";
  if (moneyDecimals(currencyCode) === 0) return moneyAmountProblem(value, currencyCode);
  if (scaled % 10n ** BigInt(6 - UNIT_COST_DECIMALS) !== 0n)
    return `Enter the rate with no more than ${UNIT_COST_DECIMALS} decimal places`;
  const whole = scaled < 0n ? -scaled / 1_000_000n : scaled / 1_000_000n;
  return moneyAmountProblem(whole.toString(), currencyCode);
}

/**
 * A line amount in minor units: qty × unit cost (unit cost at UNIT_COST_DECIMALS), rounded half away from
 * zero once, to the cent. The one rule every view and the server use.
 */
export function lineAmountMinor(qty: MoneyInput, unitCost: MoneyInput, decimals = 2): number {
  const q = parseScaled(qty, QTY_DECIMALS) ?? 0n;
  const u = parseScaled(unitCost, UNIT_COST_DECIMALS) ?? 0n;
  return Number(divRound(q * u, 10n ** BigInt(QTY_DECIMALS + UNIT_COST_DECIMALS - decimals)));
}

/**
 * qty × unit cost as an amount, rounded once to the decimals the currency keeps, as an invoice line
 * is (document-math): 1.25 h × 10.100 KWD = 12.625, 1.25 h × ¥1,001 = ¥1,251, 1.25 h × $10.10 = $12.63.
 */
export function lineAmountIn(
  qty: MoneyInput,
  unitCost: MoneyInput,
  currencyCode?: string | null,
): number {
  const d = moneyDecimals(currencyCode);
  return lineAmountMinor(qty, unitCost, d) / 10 ** d;
}

/** The group (thousands) and decimal separators a locale uses, e.g. en-US → "," and ".", de-DE → "." and ",". */
function numberSeparators(locale: string): { group: string; decimal: string } {
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(1234567.5);
    return {
      group: parts.find((p) => p.type === "group")?.value ?? ",",
      decimal: parts.find((p) => p.type === "decimal")?.value ?? ".",
    };
  } catch {
    return { group: ",", decimal: "." };
  }
}

/**
 * Reads an amount the way a person types it in their locale ("1,250.50" in en-US, "1.250,50" in
 * de-DE, "1 250,50" in fr-FR) and returns a plain decimal string ("1250.50"), or null when it isn't a
 * number. Group separators are only accepted in their proper places (every 3 digits), so an
 * ambiguous "1,25" in en-US is refused instead of silently read as 125. A plain "1250.50" is always
 * accepted. Currency symbols and spaces around the number are ignored.
 */
export function parseLocalizedAmount(
  input: string | number | null | undefined,
  locale = "en-US",
): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") return Number.isFinite(input) ? String(input) : null;
  let text = input.trim().replaceAll(/^[^\d+\-.,]+|[^\d.,]+$/g, "");
  if (!text) return null;
  const negative = /^[-−]/.test(text);
  text = text.replace(/^[+\-−]/, "");
  if (/^\d+(\.\d+)?$/.test(text)) return `${negative ? "-" : ""}${text}`;
  const { group, decimal } = numberSeparators(locale);
  // Spaces of any kind are a group separator in locales that group with a space.
  const isSpaceGroup = /\s/.test(group);
  const groupChars = isSpaceGroup
    ? String.raw`[\s\u00a0\u202f]`
    : group.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const decimalChar = decimal.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const grouped = new RegExp(`^(\\d{1,3}(?:${groupChars}\\d{3})+|\\d+)(?:${decimalChar}(\\d+))?$`);
  const m = grouped.exec(text);
  if (!m) return null;
  const intPart = m[1].replaceAll(new RegExp(groupChars, "g"), "");
  return `${negative ? "-" : ""}${intPart}${m[2] !== undefined ? `.${m[2]}` : ""}`;
}

/**
 * The largest amount a payment or a document total can hold (999,999,999.99). Anything above is a
 * typing mistake, and amounts this size still add up exactly in floating point minor units.
 * MAX_MONEY_MINOR is in cents; maxMoneyMinor gives it at a currency's scale.
 */
export const MAX_MONEY_MINOR = 99_999_999_999;
export const MAX_MONEY_TEXT = "999,999,999.99";

/** MAX_MONEY_MINOR in a currency's minor units (moneyScale): 999,999,999.990 KWD is 999999999990. */
export function maxMoneyMinor(currencyCode?: string | null): number {
  return MAX_MONEY_MINOR * 10 ** (moneyScale(currencyCode) - 2);
}

/**
 * Why a money amount someone typed can't be used, or null when it can: not a number, more decimal
 * places than the currency keeps (moneyDecimals: 150.005 USD would be stored as one amount and shown
 * as another; KWD keeps 3, JPY and UGX none), or above MAX_MONEY_MINOR. Sign and zero are left to
 * the caller. Float noise from a JSON number (0.1 + 0.2) isn't an extra decimal.
 */
export function moneyAmountProblem(value: MoneyInput, currencyCode?: string | null): string | null {
  const scaled = parseScaled(value, 6);
  if (scaled === null) return "Enter the amount as a number, like 125.50";
  const decimals = moneyDecimals(currencyCode);
  // JPY, KRW, UGX…: whole units only (R5 payments bug 2), so ¥1,234.50 can't leave a ¥0.50 balance.
  if (decimals === 0 && scaled % 1_000_000n !== 0n)
    return `${currencyCode!.toUpperCase()} amounts are whole numbers: enter the amount with no decimals`;
  if (scaled % 10n ** BigInt(6 - Math.max(2, decimals)) !== 0n)
    return `Enter the amount with no more than ${Math.max(2, decimals)} decimal places`;
  const minor = scaled < 0n ? -scaled / 10_000n : scaled / 10_000n;
  if (minor > BigInt(MAX_MONEY_MINOR)) return `Amounts can be at most ${MAX_MONEY_TEXT}`;
  return null;
}

/**
 * True when an amount's only problem is a fraction in a whole-unit currency (JPY, UGX, ISK…):
 * "0.50" ISK, but not "0.505" ISK or "1.50" USD.
 */
export function isWholeUnitResidue(value: MoneyInput, currencyCode?: string | null): boolean {
  if (moneyDecimals(currencyCode) !== 0) return false;
  return (
    moneyAmountProblem(value, currencyCode) !== null && moneyAmountProblem(value, null) === null
  );
}

/**
 * moneyAmountProblem for an amount that settles a balance (a payment, an applied credit, a refund).
 * Records saved before whole-unit rounding (#459) can leave a fraction in JPY, UGX or ISK (a ¥1,234.50
 * payment leaves ¥8,765.50 due; a 0.50 ISK credit), and that exact residue must still be payable,
 * appliable and refundable or the record is stuck (#508). So a fraction in a whole-unit currency is
 * accepted when it is exactly one of `balances` (what is left to settle); any other amount is
 * checked as usual.
 */
export function settleAmountProblem(
  value: MoneyInput,
  currencyCode: string | null | undefined,
  balances: MoneyInput[],
): string | null {
  const problem = moneyAmountProblem(value, currencyCode);
  if (!problem || !isWholeUnitResidue(value, currencyCode)) return problem;
  const minor = parseMinor(value, 3);
  return balances.some(
    (b) => b !== null && b !== undefined && b !== "" && parseMinor(b, 3) === minor,
  )
    ? null
    : problem;
}

/**
 * The decimals an amount field settling these balances takes: the currency's own, or 2 when one of
 * the balances is a pre-#459 fraction in a whole-unit currency, so it can be typed exactly (#508).
 */
export function settleDecimals(
  currencyCode: string | null | undefined,
  balances: MoneyInput[],
): number {
  const decimals = moneyDecimals(currencyCode);
  if (decimals !== 0) return decimals;
  return balances.some(
    (b) => b !== null && b !== undefined && b !== "" && isWholeUnitResidue(b, currencyCode),
  )
    ? 2
    : 0;
}

/**
 * A balance as the text an amount field starts with: in the currency's decimals (moneyText), or
 * exactly when it is a pre-#459 fraction in a whole-unit currency (0.50 ISK, not 1) (#508).
 */
export function settleAmountText(value: MoneyInput, currencyCode?: string | null): string {
  const text = moneyText(value, currencyCode);
  return parseMinor(text, 3) === parseMinor(value, 3) ? text : normalizeMoney(value, 2);
}

/**
 * Applying a credit moves money between two balances, so a pre-#459 fraction in a whole-unit
 * currency (a 0.50 ISK credit, a ¥8,765.50 balance) must close rather than move (#508): a fraction
 * is accepted only when it leaves both the credit's remaining amount and the invoice's outstanding
 * whole (or settled). Applying 0.50 ISK to a whole 100 ISK invoice would leave 99.50 due, and a
 * whole ¥10,000 credit applied to ¥8,765.50 would be left at ¥1,234.50, so both are refused and
 * point to what settles the fraction exactly. Whole amounts are checked as usual.
 */
export function applyCreditAmountProblem(
  value: MoneyInput,
  currencyCode: string | null | undefined,
  creditRemaining: MoneyInput,
  invoiceOutstanding: MoneyInput,
): string | null {
  const problem = moneyAmountProblem(value, currencyCode);
  if (!problem || !isWholeUnitResidue(value, currencyCode)) return problem;
  const unit = parseMinor(1, 3);
  const minor = parseMinor(value, 3);
  const creditLeft = parseMinor(creditRemaining, 3) - minor;
  const invoiceLeft = parseMinor(invoiceOutstanding, 3) - minor;
  if (creditLeft >= 0 && invoiceLeft >= 0 && creditLeft % unit === 0 && invoiceLeft % unit === 0)
    return null;
  return wholeUnitApplyHint(currencyCode, creditRemaining, invoiceOutstanding) ?? problem;
}

/** What settles a pre-#459 fraction exactly instead of applying it, or null when neither side has one. */
function wholeUnitApplyHint(
  currencyCode: string | null | undefined,
  creditRemaining: MoneyInput,
  invoiceOutstanding: MoneyInput,
): string | null {
  const show = (v: MoneyInput) =>
    `${normalizeMoney(v, 2)}${currencyCode ? ` ${currencyCode}` : ""}`;
  if (isWholeUnitResidue(creditRemaining, currencyCode))
    return `${currencyCode ?? "This currency"} amounts are whole numbers: applying this credit's fraction would move it to the invoice. Refund the credit's remaining ${show(creditRemaining)} instead, or apply a whole amount.`;
  if (isWholeUnitResidue(invoiceOutstanding, currencyCode))
    return `${currencyCode ?? "This currency"} amounts are whole numbers: applying the invoice's fraction would move it to the credit. Record a payment of exactly ${show(invoiceOutstanding)} instead, or apply a whole amount.`;
  return null;
}

/**
 * The amount (in thousandths) Apply Credit starts at: the most of the credit the invoice can take,
 * cut down to a whole amount in a whole-unit currency when the full amount would move a pre-#459
 * fraction to the other side (#508). 0 when no amount can be applied without doing so.
 */
export function applyCreditDefaultThousandths(
  currencyCode: string | null | undefined,
  creditRemaining: MoneyInput,
  invoiceOutstanding: MoneyInput,
): number {
  const max = Math.max(
    0,
    Math.min(parseMinor(creditRemaining, 3), parseMinor(invoiceOutstanding, 3)),
  );
  if (max <= 0) return 0;
  const text = formatMinor(max, 3);
  if (applyCreditAmountProblem(text, currencyCode, creditRemaining, invoiceOutstanding) === null)
    return max;
  const unit = parseMinor(1, 3);
  return moneyDecimals(currencyCode) === 0 ? max - (max % unit) : max;
}
