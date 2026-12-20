/**
 * How dates are written and read (#544, #586): in the business's date format, as digits.
 *
 * Settings → Business → Date Format picks one of FreshBooks' formats (MM/DD/YYYY, DD/MM/YYYY,
 * YYYY-MM-DD), or Automatic: the numeric date of the business's Number & Date Format (a locale),
 * 06/30/2026 for en-US, 30/06/2026 for en-GB, 30.06.2026 for de-DE, 2026-06-30 for en-CA.
 * Date fields, lists, reports, documents, emails and the portal all write dates this way. Dates are
 * still stored (and exported, and sent by the API) as YYYY-MM-DD, and a typed YYYY-MM-DD (or
 * YYYY/M/D) date is always accepted too.
 */
import { isRealIsoDate } from "./iso-date";

type Part = "year" | "month" | "day";

/** The date formats a business can choose (FreshBooks' `date_format` values); "" is Automatic. */
export const DATE_FORMAT_CHOICES = ["mm/dd/yyyy", "dd/mm/yyyy", "yyyy-mm-dd"] as const;
export type DateFormatChoice = (typeof DATE_FORMAT_CHOICES)[number] | "";

/** A stored or imported date format as one of the choices; anything else is Automatic (""). */
export function normalizeDateFormat(value: unknown): DateFormatChoice {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (DATE_FORMAT_CHOICES as readonly string[]).includes(v) ? (v as DateFormatChoice) : "";
}

const CHOSEN: Record<Exclude<DateFormatChoice, "">, { order: [Part, Part, Part]; sep: string }> = {
  "mm/dd/yyyy": { order: ["month", "day", "year"], sep: "/" },
  "dd/mm/yyyy": { order: ["day", "month", "year"], sep: "/" },
  "yyyy-mm-dd": { order: ["year", "month", "day"], sep: "-" },
};

const PATTERN: Record<Part, string> = { year: "YYYY", month: "MM", day: "DD" };

/** A chosen (not Automatic) format: fixed order and separator, whatever the locale. */
function chosenFormat(locale: string, choice: Exclude<DateFormatChoice, "">): FieldDateFormat {
  const { order, sep } = CHOSEN[choice];
  return {
    locale,
    dateFormat: choice,
    order,
    pattern: order.map((p) => PATTERN[p]).join(sep),
    format: (iso) => {
      if (!isRealIsoDate(iso)) return iso;
      const [year, month, day] = iso.split("-");
      const parts: Record<Part, string> = { year, month, day };
      return order.map((p) => parts[p]).join(sep);
    },
  };
}

export type FieldDateFormat = {
  locale: string;
  /** The business's chosen date format, or "" for Automatic (the locale's numeric date). */
  dateFormat: DateFormatChoice;
  /** The order of the parts in this locale's numeric date. */
  order: [Part, Part, Part];
  /** A hint for the empty field, like "MM/DD/YYYY" or "DD.MM.YYYY". */
  pattern: string;
  format: (iso: string) => string;
};

// Direction marks some locales put around numbers.
const MARKS = /[‎‏؜]/g;

const cache = new Map<string, FieldDateFormat>();

/**
 * The business's date format: the chosen `dateFormat` when there is one, else the numeric date
 * format of `locale` (falls back to en-US for an unknown locale).
 */
export function fieldDateFormat(locale: string, dateFormat?: unknown): FieldDateFormat {
  const choice = normalizeDateFormat(dateFormat);
  const cacheKey = `${locale}|${choice}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  if (choice) {
    const result = chosenFormat(locale, choice);
    cache.set(cacheKey, result);
    return result;
  }
  let dtf: Intl.DateTimeFormat;
  try {
    dtf = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      numberingSystem: "latn",
      calendar: "gregory",
      timeZone: "UTC",
    });
  } catch {
    return fieldDateFormat("en-US");
  }
  const parts = dtf.formatToParts(new Date(Date.UTC(2026, 10, 22)));
  const order = parts
    .filter((p) => p.type === "year" || p.type === "month" || p.type === "day")
    .map((p) => p.type as Part);
  if (order.length !== 3 || new Set(order).size !== 3) return fieldDateFormat("en-US");
  const pattern = parts
    .map((p) =>
      p.type === "year" ? "YYYY" : p.type === "month" ? "MM" : p.type === "day" ? "DD" : p.value,
    )
    .join("")
    .replaceAll(MARKS, "")
    .trim();
  const result: FieldDateFormat = {
    locale,
    dateFormat: "",
    order: order as [Part, Part, Part],
    pattern,
    format: (iso) => {
      if (!isRealIsoDate(iso)) return iso;
      const [y, m, d] = iso.split("-").map(Number);
      return dtf
        .format(new Date(Date.UTC(y, m - 1, d)))
        .replaceAll(MARKS, "")
        .trim();
    },
  };
  cache.set(cacheKey, result);
  return result;
}

/** Digits split by separators (/ . - space, a trailing dot): the shape every numeric date has. */
const SHAPE = /^(\d{1,4})[\s./-]+(\d{1,2})[\s./-]+(\d{1,4})\.?$/;

/** The year, month and day a typed date names (not yet checked against the calendar), or null. */
function typedParts(text: string, fmt: FieldDateFormat): [string, string, string] | null {
  const m = SHAPE.exec(text.replaceAll(MARKS, "").trim());
  if (!m) return null;
  const groups = [m[1], m[2], m[3]];
  // Year first (YYYY-MM-DD, or this locale's own year-first order): year, month, day.
  if (groups[0].length === 4) return [groups[0], groups[1], groups[2]];
  if (fmt.order[0] === "year") return null;
  const at = (part: Part) => groups[fmt.order.indexOf(part)];
  const year = at("year");
  if (year.length !== 4 || at("month").length > 2 || at("day").length > 2) return null;
  return [year, at("month"), at("day")];
}

/**
 * A typed date as YYYY-MM-DD when it is a real calendar date, else null. Takes the business's
 * format (06/30/2026 in en-US, 30/06/2026 in en-GB, with or without leading zeros) and YYYY-MM-DD.
 */
export function parseFieldDate(text: string, fmt: FieldDateFormat): string | null {
  const parts = typedParts(text, fmt);
  if (!parts) return null;
  const iso = `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
  return isRealIsoDate(iso) ? iso : null;
}

/** Why typed text isn't a date the field can take, or null when it is one (or is empty). */
export function fieldDateProblem(text: string, fmt: FieldDateFormat): string | null {
  const t = text.trim();
  if (!t || parseFieldDate(t, fmt)) return null;
  if (typedParts(t, fmt)) return `${t} isn't a real date.`;
  const example = fmt.format("2026-03-31");
  return example === "2026-03-31"
    ? "Type the date as YYYY-MM-DD, like 2026-03-31."
    : `Type the date as ${fmt.pattern}, like ${example}, or as YYYY-MM-DD.`;
}

/**
 * A date (YYYY-MM-DD, or the date part of a stored YYYY-MM-DD… timestamp) in the business's date
 * format: what lists, reports, documents and emails show. Anything else is returned as it is.
 */
export function formatBusinessDate(
  value: string | null | undefined,
  locale: string,
  dateFormat?: unknown,
): string {
  if (!value) return "";
  const iso = /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : value;
  return fieldDateFormat(locale, dateFormat).format(iso);
}
