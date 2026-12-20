// Formatting + small data helpers shared across the UI.

import { moneyFractionDigits } from "../../shared/money";
import { fieldDateFormat, normalizeDateFormat } from "../../shared/field-date-format";
import type { DateFormatChoice } from "../../shared/field-date-format";

/**
 * Defaults come from the business profile (see lib/business.ts); never hardcode a locale/currency at call sites.
 * Until the profile loads, the locale is the browser's and no currency is assumed (amounts render as plain numbers).
 */
function browserLocale(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return typeof navigator !== "undefined" && navigator.language ? navigator.language : "en";
  }
}
let DEFAULT_LOCALE = "";
let DEFAULT_CURRENCY = "";
let DEFAULT_DATE_FORMAT: DateFormatChoice = "";
export function setFormatDefaults(opts: {
  locale?: string;
  currency?: string;
  /** Settings → Business → Date Format ("" is Automatic: the locale's numeric date). */
  dateFormat?: string;
}) {
  if (opts.locale) DEFAULT_LOCALE = opts.locale;
  if (opts.currency) DEFAULT_CURRENCY = opts.currency;
  if (opts.dateFormat !== undefined) DEFAULT_DATE_FORMAT = normalizeDateFormat(opts.dateFormat);
}
/** The business's chosen date format, or "" for Automatic. */
export function defaultDateFormat(): DateFormatChoice {
  return DEFAULT_DATE_FORMAT;
}
/** Business base currency (ISO 4217), or "" when not configured/loaded yet. */
export function defaultCurrency() {
  return DEFAULT_CURRENCY;
}
export function defaultLocale() {
  return DEFAULT_LOCALE || browserLocale();
}

function plainNumber(n: number, digits: number, compact = false): string {
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      minimumFractionDigits: compact ? 0 : digits,
      maximumFractionDigits: digits,
      notation: compact ? "compact" : "standard",
    }).format(n);
  } catch {
    return n.toFixed(digits);
  }
}

/**
 * An amount with its currency code after it, FreshBooks style ("$100.00 USD"). A currency the locale
 * writes with its code already ("UGX 3,618,869", "KWD 38.982") isn't given the code twice.
 */
export function moneyWithCode(
  value: number | string | null | undefined,
  currency: string,
  locale?: string,
): string {
  const text = money(value, currency, locale);
  if (!currency || text.includes(currency)) return text;
  // The code says which dollar it is, so the symbol is the short one: "$15,152.00 USD" in English
  // (UK), not "US$15,152.00 USD" (#692).
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return text;
  try {
    const narrow = new Intl.NumberFormat(locale || defaultLocale(), {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      ...moneyFractionDigits(currency),
    }).format(n);
    return narrow.includes(currency) ? narrow : `${narrow} ${currency}`;
  } catch {
    return `${text} ${currency}`;
  }
}

/** Money in the business locale, or in `locale` (e.g. a client's language on their documents). */
export function money(
  value: number | string | null | undefined,
  currency?: string,
  locale?: string,
): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 2);
  try {
    return new Intl.NumberFormat(locale || defaultLocale(), {
      style: "currency",
      currency: code,
      // The decimals the currency keeps: ¥1,235, KWD 10.01 (src/shared/money.ts moneyDecimals).
      ...moneyFractionDigits(code),
    }).format(n);
  } catch {
    // Unknown/invalid currency code: show the number with the code rather than guessing a symbol.
    return `${plainNumber(n, 2)} ${code}`;
  }
}

/** A unit price (rate): like money(), but keeps up to 4 decimals (0.333 → "$0.333"), as stored. */
export function unitPrice(
  value: number | string | null | undefined,
  currency?: string,
  locale?: string,
): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 2);
  try {
    return new Intl.NumberFormat(locale || defaultLocale(), {
      style: "currency",
      currency: code,
      maximumFractionDigits: 4,
    }).format(n);
  } catch {
    return `${plainNumber(n, 2)} ${code}`;
  }
}

/** Compact money for stat headlines, e.g. $91.7k */
export function moneyCompact(value: number | string | null | undefined, currency?: string): string {
  const n = typeof value === "string" ? Number(value) : (value ?? 0);
  if (!Number.isFinite(n)) return "—";
  const code = currency || DEFAULT_CURRENCY;
  if (!code) return plainNumber(n, 1, true);
  try {
    return new Intl.NumberFormat(defaultLocale(), {
      style: "currency",
      currency: code,
      notation: "compact",
      maximumFractionDigits: 1,
    }).format(n);
  } catch {
    return `${plainNumber(n, 1, true)} ${code}`;
  }
}

/** The calendar date a stored value names: a YYYY-MM-DD date as it is, a timestamp in local time. */
function calendarDate(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value.includes("T") || value.includes(" ") ? value : `${value}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * A date in the business's date format (Settings → Business → Date Format, #586): 03/31/2026,
 * 31/03/2026 or 2026-03-31, or Automatic, the numeric date of the business locale (or of `locale`,
 * e.g. a client's language on their documents). Timestamps show their local calendar date.
 */
export function formatDate(value: string | null | undefined, locale?: string): string {
  if (!value) return "—";
  const iso = calendarDate(value);
  if (!iso) return value;
  return fieldDateFormat(locale || defaultLocale(), DEFAULT_DATE_FORMAT).format(iso);
}

/**
 * A moment (a comment, a post) as its local date in the business's date format and the time of day:
 * "18/12/2026, 3:03 pm" (#692). Text that isn't a time is shown as it is.
 */
export function formatDateTime(value: string | null | undefined, locale?: string): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const loc = locale || defaultLocale();
  let time: string;
  try {
    time = new Intl.DateTimeFormat(loc, { timeStyle: "short" }).format(d);
  } catch {
    time = d.toTimeString().slice(0, 5);
  }
  return `${formatDate(value, loc)}, ${time}`;
}

/**
 * Text that is exactly a date (YYYY-MM-DD), like a report's date cell or a General Ledger row's
 * label, in the business's date format (#692, #761); any other text as it is.
 */
export function formatDateText(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDate(value) : value;
}

/** Same as formatDate (kept for callers that asked for the short numeric date). */
export function formatDateShort(value: string | null | undefined): string {
  return formatDate(value);
}

/** Durations are stored in seconds for time entries. */
export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "0h 00m";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function fullName(first?: string | null, last?: string | null): string {
  return [first, last].filter(Boolean).join(" ").trim();
}

/** Pull a balance array of shape [{ amount: { amount, code } }] into a number. */
export function balanceAmount(raw: unknown): number {
  if (Array.isArray(raw) && raw.length > 0) {
    const first = raw[0] as { amount?: { amount?: string } };
    return Number(first?.amount?.amount ?? 0);
  }
  return 0;
}

/** Currency code of a balance array; falls back to the business currency (or the given fallback). */
export function balanceCurrency(raw: unknown, fallback: string = defaultCurrency()): string {
  if (Array.isArray(raw) && raw.length > 0) {
    const first = raw[0] as { amount?: { code?: string } };
    return first?.amount?.code ?? fallback;
  }
  return fallback;
}

export function titleCase(value: string): string {
  return value
    .replaceAll(/[_-]+/g, " ")
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll(/\b\w/g, (c) => c.toUpperCase());
}

/** The characters as people see them: an emoji (even 👩‍💻) or an accented letter is one (#834). */
function graphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl)
    return Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
      (s) => s.segment,
    );
  return Array.from(text);
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return graphemes(parts[0]).slice(0, 2).join("").toUpperCase();
  return (graphemes(parts[0])[0] + graphemes(parts[parts.length - 1])[0]).toUpperCase();
}

/** A file size for people: "850 B", "12 KB", "3.4 MB". Empty for unknown sizes. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
