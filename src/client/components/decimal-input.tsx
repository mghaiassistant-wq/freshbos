/**
 * A text field for a decimal number: a rate, quantity, amount or percent (#269).
 *
 * `<input type="number">` reports an empty value while the text is partial ("-", "1e"), so a form
 * that parses on every change resets the field to 0 and the next keys are appended to that ("030",
 * "0100"). It also takes scientific notation ("2e10") and changes on the scroll wheel and arrow keys.
 * This field keeps what the person typed as its own text, accepts only digits, "." and "," and,
 * where negatives are allowed, one leading `-`, and caps the digits at what the server stores:
 * 999,999,999.99 for amounts, 4 decimals for a unit price (src/shared/money.ts). It is
 * `inputmode="decimal"`, so phones still show the number keypad.
 *
 * "," and "." are read the way the business locale writes numbers (readDecimal), typed or pasted:
 * "1,234.50" is 1234.50, never 1.2345. When the field is left it shows the number that is stored
 * ("1,234.50" → "1234.50"), and a key or paste it can't take is said, not silently dropped.
 *
 * Nothing typed or pasted is dropped or changed into another number (R5 bug 1, #827): the field
 * keeps exactly what the person entered, and text that isn't a number the field takes ("abc",
 * "12.345" in a 2-decimal field, "1.234" on its way to "1.234,56") is red with the reason under it
 * and marked `data-refused`, so Save, Send and Charge stop there (src/client/lib/refused-amount.ts)
 * until it is corrected. A dropped key would make a different number ("1.234,56" typed as "1.23"),
 * and that number would be saved.
 *
 * A money field (`currency` given, #663) shows the amount formatted in that currency when it isn't
 * focused, the way FreshBooks does: "$10.00", "10,00 €" for a comma-decimal locale, "KWD 10.000",
 * keeping extra decimals that were typed ("$10.1234"). Focused, it shows the plain number to edit
 * ("10.00"). A currency symbol typed or pasted around the number ("$10", "10 €") is dropped.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { InputHTMLAttributes } from "react";
import { flushSync } from "react-dom";
import { defaultLocale } from "../lib/format";
import { moneyDecimals } from "../../shared/money";

// useLayoutEffect warns during SSR; the attributes it sets only matter in the browser.
const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Adds or removes `id` in an aria-describedby list, keeping everyone else's ids (a Field's hint
 * and error are set on the same control).
 */
export function withDescription(current: string | null, id: string, on: boolean): string {
  const ids = (current ?? "").split(" ").filter((t) => t && t !== id);
  if (on) ids.push(id);
  return ids.join(" ");
}

export type DecimalSeparator = "." | ",";

export type DecimalRules = {
  /** Allow one leading "-" (a negative line, a write-off). */
  allowNegative?: boolean;
  /** Digits after the separator (2 for money, 4 for a unit price, 0 for whole numbers). */
  maxDecimals?: number;
  /** Digits before it (9 for money: 999,999,999.99). */
  maxIntegerDigits?: number;
  /** The business locale's decimal separator (default "."). */
  decimalSeparator?: DecimalSeparator;
};

/** The decimal separator of a locale: "." for en-US, "," for de-DE or fr-CA. */
export function localeDecimalSeparator(locale?: string | null): DecimalSeparator {
  const key = locale || "";
  const cached = separators.get(key);
  if (cached) return cached;
  let sep: DecimalSeparator = ".";
  try {
    const part = new Intl.NumberFormat(locale || undefined)
      .formatToParts(1.5)
      .find((p) => p.type === "decimal");
    sep = part?.value === "," ? "," : ".";
  } catch {
    // An unknown locale reads "." as the decimal.
  }
  separators.set(key, sep);
  return sep;
}
const separators = new Map<string, DecimalSeparator>();

type Reading = {
  negative: boolean;
  /** The digits before the decimal separator, thousands separators removed. */
  int: string;
  /** The digits after it, or null when there is no decimal separator. */
  frac: string | null;
  /** False when thousands separators are misplaced ("1,23.5", "1.2.3"). */
  grouped: boolean;
};

/** Thousands groups: 1 to 3 digits, then groups of 3 (the last may still be being typed). */
function validGroups(parts: string[], typing: boolean): boolean {
  return parts.every((p, i) =>
    i === 0
      ? /^\d{1,3}$/.test(p)
      : i === parts.length - 1 && typing
        ? /^\d{0,3}$/.test(p)
        : /^\d{3}$/.test(p),
  );
}

/**
 * The text as a number, with "," and "." read as the business locale writes them:
 * - both appear: the last one is the decimal separator and the other groups thousands
 *   ("1,234.50" and "1.234,50" are both 1234.50);
 * - one appears more than once: it groups thousands ("1,234,567");
 * - one appears once: it is the decimal separator, except the locale's thousands separator followed
 *   by exactly three digits ("1,234" is 1234 in English, 1.234 in German; "12,5" is 12.5 in both).
 * In a whole-number field (`whole`, a JPY amount) the locale's thousands separator only groups:
 * "1,2" is the start of "1,234", not 1.2.
 * Null when the text has anything but digits, separators and a leading "-".
 */
export function readDecimal(
  text: string,
  decimalSeparator: DecimalSeparator = ".",
  typing = true,
  whole = false,
): Reading | null {
  const negative = text.startsWith("-");
  const body = negative ? text.slice(1) : text;
  if (!/^[\d.,]*$/.test(body)) return null;
  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  if (lastDot < 0 && lastComma < 0) return { negative, int: body, frac: null, grouped: true };
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? "." : ",";
    const group = decimal === "." ? "," : ".";
    const at = body.lastIndexOf(decimal);
    const head = body.slice(0, at);
    const frac = body.slice(at + 1);
    const grouped = body.indexOf(decimal) === at && validGroups(head.split(group), false);
    return { negative, int: head.replaceAll(/[.,]/g, ""), frac, grouped };
  }
  const sep = lastDot >= 0 ? "." : ",";
  const parts = body.split(sep);
  if (parts.length > 2)
    return { negative, int: parts.join(""), frac: null, grouped: validGroups(parts, typing) };
  if (whole && sep !== decimalSeparator)
    return { negative, int: parts.join(""), frac: null, grouped: validGroups(parts, typing) };
  const [head = "", tail = ""] = parts;
  if (sep !== decimalSeparator && tail.length === 3 && /^[1-9]\d{0,2}$/.test(head))
    return { negative, int: head + tail, frac: null, grouped: true };
  return { negative, int: head, frac: tail, grouped: true };
}

/** The number in the field's text: "" and a lone "-" or separator are 0; "12,5" is 12.5. */
export function parseDecimalText(
  text: string,
  decimalSeparator: DecimalSeparator = ".",
  whole = false,
): number {
  const r = readDecimal(text.trim(), decimalSeparator, false, whole);
  if (!r) return 0;
  const n = Number(`${r.negative ? "-" : ""}${r.int || "0"}.${r.frac || "0"}`);
  // "-" and "-0" are 0, not -0.
  return Number.isFinite(n) && n !== 0 ? n : 0;
}

/** Why a reading breaks the rules, or null when it fits them. */
function ruleProblem(r: Reading, rules: DecimalRules): string | null {
  const { allowNegative = false, maxDecimals = 2, maxIntegerDigits = 9 } = rules;
  if (r.negative && !allowNegative) return "This amount can't be negative.";
  if (r.int.length > maxIntegerDigits)
    return `Up to ${maxIntegerDigits} digits before the decimal point.`;
  if (r.frac !== null && maxDecimals === 0) return "Enter a whole number.";
  if (r.frac !== null && r.frac.length > maxDecimals)
    return `Up to ${maxDecimals} ${maxDecimals === 1 ? "decimal" : "decimals"}.`;
  return null;
}

/** The plain form of a reading: "-1234.50" (no thousands separators, "." for the decimals). */
function plain(r: Reading): string {
  return `${r.negative ? "-" : ""}${r.int}${r.frac !== null ? `.${r.frac}` : ""}`;
}

/**
 * Pasted text as a plain number: no spaces, currency symbols or codes ("$1,234.50", "USD 99.99"), an
 * accounting negative "(50.00)" as -50.00, and thousands separators read as typed text is. Null when
 * it has anything else (letters, "e").
 */
function readPasted(
  raw: string,
  decimalSeparator: DecimalSeparator,
  whole: boolean,
): Reading | null {
  let text = raw.replaceAll(/[\s\p{Sc}']/gu, "").replaceAll(/^[A-Z]{3}|[A-Z]{3}$/g, "");
  const parens = /^\((.*)\)$/.exec(text);
  if (parens) text = `-${parens[1]}`;
  if (text.startsWith("-") && /^-[A-Z]{3}/.test(text)) text = `-${text.slice(4)}`;
  const r = readDecimal(text, decimalSeparator, false, whole);
  return r && r.grouped && (r.int || r.frac) ? r : null;
}

/**
 * Text without a currency symbol typed around the number: "$10" → "10", "-$5" and "$-5" → "-5",
 * "10 €" → "10", "CA$1" → "1". Anything else is left as it is.
 */
export function withoutTypedCurrency(text: string): string {
  return text.replace(/^(-?)\s*[A-Za-z]{0,2}\p{Sc}\s*(-?)/u, "$1$2").replace(/\s*\p{Sc}\s*$/u, "");
}

export type DecimalChange = {
  /** What the field shows now: what was typed, or pasted text cleaned up when it is a number. */
  text: string;
  /** Why the text isn't a number the field takes, to tell the person. Saving stops while it's set. */
  refused?: string;
  /** A pasted number refused only for its rules ("75.555" where 2 decimals are allowed), as plain text. */
  pastedNumber?: string;
};

/** What to type instead, in the field's own separators: "Type a number like 1,234.50." */
function example(sep: DecimalSeparator): string {
  return sep === "," ? "1.234,50" : "1,234.50";
}

/**
 * Why `text` isn't a number the field takes, or null when it is (or is empty). `typing` allows the
 * last thousands group to be partly typed ("1,23" on its way to "1,234").
 */
export function decimalTextProblem(
  text: string,
  rules: DecimalRules = {},
  typing = false,
): string | null {
  const sep = rules.decimalSeparator ?? ".";
  const r = readDecimal(text.trim(), sep, typing, rules.maxDecimals === 0);
  if (!r) return `Enter a number, like ${example(sep)}.`;
  const problem = ruleProblem(r, rules);
  if (problem) return problem;
  if (!r.grouped) return `Check the separators: thousands go in groups of 3, like ${example(sep)}.`;
  return null;
}

/**
 * The field after a change. The text is always what the person typed (a currency symbol typed
 * around it dropped), or pasted text cleaned up ("$1,234.50" → "1234.50") when it is a number:
 * never a different number. `refused` says why it can't be saved as it is.
 */
export function decimalChange(
  next: string,
  prev: string,
  rules: DecimalRules = {},
  /** Unused: kept for callers of the earlier signature. */
  _blocked: string | null = null,
  /** The browser said this change is a paste (a paste can add a single character: 75.55 → 75.555). */
  pastedNow = false,
): DecimalChange {
  const sep = rules.decimalSeparator ?? ".";
  const whole = rules.maxDecimals === 0;
  const pasted = pastedNow || next.length - prev.length >= 2;
  if (!pasted) {
    // A currency symbol typed before or after the number ("$10", "-$5", "10 €") is dropped, like a
    // pasted one (#663): the field shows the number without it.
    const bare = withoutTypedCurrency(next);
    if (bare !== next) {
      if (bare === prev) return { text: prev };
      next = bare;
    }
    const refused = decimalTextProblem(next, rules, true);
    return refused ? { text: next, refused } : { text: next };
  }
  const r = readPasted(next, sep, whole);
  // Not a number: kept as pasted, refused, so it can't be saved as some other number (#827).
  if (!r) return { text: next, refused: `Enter a number, like ${example(sep)}.` };
  const problem = ruleProblem(r, rules);
  return problem
    ? { text: plain(r), refused: problem, pastedNumber: plain(r) }
    : { text: plain(r) };
}

/** What the field shows after a change (decimalChange without the reason). */
export function acceptDecimalText(next: string, prev: string, rules: DecimalRules = {}): string {
  return decimalChange(next, prev, rules).text;
}

/**
 * The stored number's plain text when the field is left: "030" → "30", "12," → "12", "-" → "",
 * ",5" → "0.5", "1,234.50" → "1234.50".
 */
export function tidyDecimalText(
  text: string,
  decimalSeparator: DecimalSeparator = ".",
  whole = false,
): string {
  const r = readDecimal(text.trim(), decimalSeparator, false, whole);
  if (!r) return text;
  if (!r.int && !r.frac) return "";
  const intText = r.int.replace(/^0+(?=\d)/, "") || "0";
  const out = r.frac ? `${intText}.${r.frac}` : intText;
  return /^0(\.0*)?$/.test(out) ? out : (r.negative ? "-" : "") + out;
}

/** Plain text ("1234.5") as the field shows it in the business locale ("1234,5" where "," is the decimal). */
function shown(plainText: string, decimalSeparator: DecimalSeparator): string {
  return decimalSeparator === "," && /^-?\d*\.\d*$/.test(plainText)
    ? plainText.replace(".", ",")
    : plainText;
}

/** How a stored value is first shown: a number as plain decimals (never "1e-7"), a string as is. */
export function decimalTextOf(
  value: number | string | null | undefined,
  maxDecimals = 2,
  blankZero = false,
  decimalSeparator: DecimalSeparator = ".",
): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return shown(value, decimalSeparator);
  if (!Number.isFinite(value) || (blankZero && value === 0)) return "";
  const s = String(value);
  return shown(s.includes("e") ? String(Number(value.toFixed(maxDecimals))) : s, decimalSeparator);
}

/** The decimals a money field always shows: the currency's (2 for USD, 3 for KWD), capped by the field's. */
function moneyMinDecimals(currency: string, maxDecimals: number): number {
  return Math.min(moneyDecimals(currency), maxDecimals);
}

/**
 * How a money field shows its text when it isn't focused (#663): the amount formatted in `currency`
 * and `locale` ("$1,234.50", "1.234,50 €", "KWD 10.000", "¥1,235"), with the currency's decimals and
 * any extra ones that were typed ("$10.1234"). `symbol: false` leaves the symbol out ("1,234.50"),
 * for a field that shows it beside the input. Empty text stays empty; text that isn't a number
 * (a refused key) is shown as it is.
 */
export function formatMoneyText(
  text: string,
  currency: string,
  {
    locale = defaultLocale(),
    maxDecimals = 2,
    symbol = true,
    decimalSeparator = ".",
  }: {
    locale?: string;
    maxDecimals?: number;
    symbol?: boolean;
    decimalSeparator?: DecimalSeparator;
  } = {},
): string {
  const tidy = tidyDecimalText(text, decimalSeparator, maxDecimals === 0);
  if (!tidy || !/^-?\d+(\.\d*)?$/.test(tidy)) return text;
  const typedDecimals = tidy.split(".")[1]?.length ?? 0;
  const min = moneyMinDecimals(currency, maxDecimals);
  const max = Math.min(20, Math.max(min, typedDecimals));
  const opts: Intl.NumberFormatOptions = {
    minimumFractionDigits: min,
    maximumFractionDigits: max,
  };
  try {
    return new Intl.NumberFormat(
      locale || undefined,
      symbol ? { ...opts, style: "currency", currency } : opts,
    ).format(Number(tidy));
  } catch {
    try {
      return new Intl.NumberFormat(locale || undefined, opts).format(Number(tidy));
    } catch {
      return text;
    }
  }
}

/**
 * The plain text a money field shows when it is focused (#663): the number with at least the
 * currency's decimals, in the locale's decimal separator ("10" → "10.00", "10,00" with ","), with no
 * thousands separators or symbol.
 */
export function moneyEditText(
  text: string,
  currency: string,
  maxDecimals = 2,
  decimalSeparator: DecimalSeparator = ".",
): string {
  const tidy = tidyDecimalText(text, decimalSeparator, maxDecimals === 0);
  if (!tidy || !/^-?\d+(\.\d*)?$/.test(tidy)) return text;
  const min = moneyMinDecimals(currency, maxDecimals);
  const [int, frac = ""] = tidy.split(".");
  const padded = min > 0 || frac ? `${int}.${frac.padEnd(min, "0")}` : int;
  return shown(padded, decimalSeparator);
}

type InputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type" | "inputMode" | "defaultValue"
>;

export type DecimalInputProps = InputProps &
  DecimalRules & {
    /** The current value: a number, or the text a form keeps as a string. */
    value: number | string | null | undefined;
    /** The new value, as a number and as normalized text ("12,5" → "12.5"). */
    onValueChange: (value: number, text: string) => void;
    /** Show an empty field for 0 (with a placeholder) instead of "0". */
    blankZero?: boolean;
    /**
     * Keep a pasted number the rules refuse ("77.777" in a 2-decimal field) in the field, refused
     * with the reason, instead of the text before the paste (on by default: #701, #717). The number
     * is reported as pasted, so totals that depend on it still show; the field stays invalid until
     * it is corrected. `false` puts the text before the paste back.
     */
    keepRefusedPaste?: boolean;
    /** Why the field's text is refused (a paste or key it can't take), or null once corrected. */
    onRefusedChange?: (reason: string | null) => void;
    /**
     * The currency of a money field (#663): when it isn't focused it shows the amount formatted
     * ("$10.00"). Leave it out for a quantity, percent, count or hours.
     */
    currency?: string | null;
    /** Leave the currency symbol out of the formatted amount ("1,234.50"): the symbol is shown beside it. */
    hideCurrencySymbol?: boolean;
  };

export function DecimalInput({
  value,
  onValueChange,
  allowNegative,
  maxDecimals: maxDecimalsProp,
  maxIntegerDigits,
  blankZero,
  keepRefusedPaste: _keepRefusedPaste,
  onRefusedChange,
  currency,
  hideCurrencySymbol,
  onBlur,
  onKeyDown,
  onFocus,
  ...rest
}: DecimalInputProps) {
  // A money field takes the decimals its currency keeps (3 for KWD, none for JPY) unless it says
  // otherwise (4 for a unit price), like the server (src/shared/money.ts moneyAmountProblem).
  const maxDecimals = maxDecimalsProp ?? (currency ? moneyDecimals(currency) : 2);
  const locale = defaultLocale();
  const decimalSeparator = localeDecimalSeparator(locale);
  const rules = { allowNegative, maxDecimals, maxIntegerDigits, decimalSeparator };
  const whole = maxDecimals === 0;
  const [text, setText] = useState(() =>
    decimalTextOf(value, maxDecimals, blankZero, decimalSeparator),
  );
  const input = useRef<HTMLInputElement>(null);
  // A money field is formatted while it isn't focused (#663); the text it edits stays plain.
  const [focused, setFocused] = useState(false);
  // Why the field's text can't be saved (#827): it isn't a number, breaks the rules ("77.777" in a
  // 2-decimal field) or has misplaced separators. Worked out from the text, so it can't go stale.
  const invalid = decimalTextProblem(text, rules, focused);
  // Tells the parent when the refusal starts or ends (a Pay button stays off while it is set).
  const reportRefused = useRef(onRefusedChange);
  useEffect(() => {
    reportRefused.current = onRefusedChange;
  }, [onRefusedChange]);
  useEffect(() => {
    reportRefused.current?.(invalid);
  }, [invalid]);
  // A new value from outside (an item picked, a mode switched) replaces the text; the value this
  // field just reported (the same number) doesn't, so "-", "0." and "030" stay as typed, and
  // neither does text that isn't a number yet.
  useEffect(() => {
    const outside = typeof value === "string" ? parseDecimalText(value, ".") : (value ?? 0);
    setText((current) => {
      if (parseDecimalText(current, decimalSeparator, whole) === outside) return current;
      return decimalTextOf(value, maxDecimals, blankZero, decimalSeparator);
    });
  }, [value, maxDecimals, blankZero, decimalSeparator]);
  const refusedId = useId();
  const shownText =
    currency && !focused && !invalid
      ? formatMoneyText(text, currency, {
          locale,
          maxDecimals,
          symbol: !hideCurrencySymbol,
          decimalSeparator,
        })
      : text;
  // After every render: describe the field by the refusal while there is one, keep its custom
  // validity (a form won't submit), and keep an aria-invalid that a surrounding Field set.
  useIsoLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const described = withDescription(el.getAttribute("aria-describedby"), refusedId, !!invalid);
    if (described) el.setAttribute("aria-describedby", described);
    else el.removeAttribute("aria-describedby");
    el.setCustomValidity(invalid ?? "");
    if (el.dataset.fieldInvalid) el.setAttribute("aria-invalid", "true");
  });
  return (
    <>
      <input
        {...rest}
        ref={input}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={shownText}
        aria-invalid={invalid ? true : rest["aria-invalid"]}
        title={invalid ?? rest.title}
        // Why the field can't be saved as it is: Save, Send and Charge stop here (lib/refused-amount).
        data-refused={invalid ?? undefined}
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          // A money field shows the plain number to edit: "$1,234.50" → "1234.50", "$10" → "10.00".
          // It changes now, inside the focus event, and the whole amount is selected, ready to type
          // over: Tab or a script's select-all made before the focus isn't lost to the new text, and a
          // click still puts the caret where it lands.
          if (currency) {
            const el = e.currentTarget;
            const edit = invalid
              ? text
              : moneyEditText(text, currency, maxDecimals, decimalSeparator);
            flushSync(() => {
              setFocused(true);
              if (edit !== text) setText(edit);
            });
            if (el.value !== shownText) el.select();
          } else setFocused(true);
          onFocus?.(e);
        }}
        onChange={(e) => {
          const pastedNow = (e.nativeEvent as Partial<InputEvent>).inputType === "insertFromPaste";
          const change = decimalChange(e.target.value, text, rules, null, pastedNow);
          const next =
            change.pastedNumber !== undefined
              ? shown(change.pastedNumber, decimalSeparator)
              : change.text;
          if (next === text) return;
          setText(next);
          const tidy = tidyDecimalText(next, decimalSeparator, whole);
          onValueChange(parseDecimalText(next, decimalSeparator, whole), tidy || next);
        }}
        onBlur={(e) => {
          setFocused(false);
          // Shows the number that is stored: "1,234.50" → "1234.50", "030" → "30". Text that isn't
          // a number the field takes stays as it is, refused.
          if (!decimalTextProblem(text, rules, false)) {
            const tidy = tidyDecimalText(text, decimalSeparator, whole);
            const display = shown(tidy, decimalSeparator);
            if (display !== text) {
              setText(display);
              onValueChange(parseDecimalText(display, decimalSeparator, whole), tidy);
            }
          }
          onBlur?.(e);
        }}
      />
      {invalid ? (
        <span className="decimal-refused" id={refusedId} role="alert">
          {invalid}
        </span>
      ) : null}
    </>
  );
}
