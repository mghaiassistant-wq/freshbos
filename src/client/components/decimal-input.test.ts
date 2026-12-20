// The decimal field used for rates, quantities and amounts (#269).
import { describe, expect, it } from "vite-plus/test";
import type { DecimalRules } from "./decimal-input";
import {
  acceptDecimalText,
  decimalChange,
  decimalTextOf,
  formatMoneyText,
  localeDecimalSeparator,
  moneyEditText,
  parseDecimalText,
  tidyDecimalText,
  withDescription,
  withoutTypedCurrency,
} from "./decimal-input";

const RATE = { allowNegative: true, maxDecimals: 4, maxIntegerDigits: 9 };
const MONEY = { maxDecimals: 2, maxIntegerDigits: 9 };

/** Types `keys` one at a time into a field showing `start`, as the field does; `blocked` is why it can't be saved. */
function typed(keys: string, rules: DecimalRules = RATE, start = "") {
  let text = start;
  let blocked: string | null = null;
  for (const k of keys) {
    const change = decimalChange(text + k, text, rules);
    blocked = change.refused ?? null;
    text = change.text;
  }
  return { text, blocked };
}
function type(keys: string, rules: DecimalRules = RATE, start = "") {
  return typed(keys, rules, start).text;
}

describe("acceptDecimalText", () => {
  it("keeps a partial negative instead of resetting it to 0", () => {
    expect(type("-100")).toBe("-100");
    expect(parseDecimalText(type("-"))).toBe(0);
    // Kept, but refused: a negative where it isn't allowed (#827).
    expect(typed("-", MONEY)).toEqual({ text: "-", blocked: "This amount can't be negative." });
  });

  it("keeps scientific notation and other letters as typed, refused (#827)", () => {
    expect(typed("2e10")).toEqual({ text: "2e10", blocked: "Enter a number, like 1,234.50." });
    expect(decimalChange("2e10", "", RATE)).toEqual({
      text: "2e10",
      refused: "Enter a number, like 1,234.50.",
    });
    expect(decimalChange("abc", "5", RATE).text).toBe("abc");
    expect(decimalChange("abc", "5", RATE).refused).toMatch(/Enter a number/);
  });

  it("takes one separator, a dot or a comma, and says when there are too many decimals", () => {
    expect(typed("12.34567")).toEqual({ text: "12.34567", blocked: "Up to 4 decimals." });
    expect(type("12,5")).toBe("12,5");
    expect(parseDecimalText("12,5")).toBe(12.5);
    expect(typed("1.2.3").blocked).toMatch(/separators/);
    expect(typed("9.999", MONEY)).toEqual({ text: "9.999", blocked: "Up to 2 decimals." });
  });

  it("says when there are more than 9 digits before the separator", () => {
    expect(typed("1234567890").blocked).toBe("Up to 9 digits before the decimal point.");
    expect(typed("999999999.99", MONEY)).toEqual({ text: "999999999.99", blocked: null });
  });

  it("a minus only goes first", () => {
    expect(decimalChange("10-", "10", RATE).refused).toMatch(/Enter a number/);
    expect(acceptDecimalText("-10", "10", RATE)).toBe("-10");
  });

  it("cleans pasted amounts with currency symbols and thousands separators", () => {
    expect(acceptDecimalText("$1,234.50", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText("1.234,50 €", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText(" 1 000 ", "", MONEY)).toBe("1000");
    // Typed in English, "1,000" is a thousand (a lone comma before three digits groups them).
    expect(parseDecimalText(type("1,000", MONEY))).toBe(1000);
    expect(acceptDecimalText("-$200.00", "", RATE)).toBe("-200.00");
  });

  it("cleans pasted currency codes and accounting negatives, and keeps a refused paste", () => {
    expect(acceptDecimalText("USD 99.99", "", MONEY)).toBe("99.99");
    expect(acceptDecimalText("-$20", "", RATE)).toBe("-20");
    expect(acceptDecimalText("(50.00)", "", RATE)).toBe("-50.00");
    expect(decimalChange("(50.00)", "", MONEY)).toEqual({
      text: "-50.00",
      refused: "This amount can't be negative.",
      pastedNumber: "-50.00",
    });
    // Not a number: kept as pasted, refused (#827), never saved as 0.
    expect(decimalChange("2e10", "", RATE, null, true)).toEqual({
      text: "2e10",
      refused: "Enter a number, like 1,234.50.",
    });
    expect(decimalChange("abc", "0.00", MONEY, null, true).text).toBe("abc");
  });

  it("keeps a pasted number refused for its decimals (#701)", () => {
    // Pasted over 75.55: one character longer, so only the browser's inputType says it's a paste.
    expect(decimalChange("75.555", "75.55", MONEY, null, true)).toEqual({
      text: "75.555",
      refused: "Up to 2 decimals.",
      pastedNumber: "75.555",
    });
    expect(decimalChange("$75.555", "", MONEY).pastedNumber).toBe("75.555");
  });
});

describe("thousands separators, typed (R4 bug 1)", () => {
  it('reads "1,234.50" typed key by key as 1234.50, never 1.23', () => {
    const text = type("1,234.50", MONEY);
    expect(text).toBe("1,234.50");
    expect(parseDecimalText(text)).toBe(1234.5);
    expect(tidyDecimalText(text)).toBe("1234.50");
    expect(parseDecimalText(type("1,234,567.891"))).toBe(1234567.891);
  });

  it("takes the last of two separators as the decimal one, in any locale", () => {
    expect(parseDecimalText("1.234,50", ",")).toBe(1234.5);
    expect(parseDecimalText("1.234,50", ".")).toBe(1234.5);
    expect(parseDecimalText("1,234.50", ",")).toBe(1234.5);
  });

  it("reads a lone separator by the business locale", () => {
    // English: a comma before exactly three digits groups thousands; otherwise it's the decimal.
    expect(parseDecimalText("1,234", ".")).toBe(1234);
    expect(parseDecimalText("12,5", ".")).toBe(12.5);
    expect(parseDecimalText("0,500", ".")).toBe(0.5);
    // German: the comma is the decimal, and a dot before three digits groups thousands.
    expect(parseDecimalText("1,234", ",")).toBe(1.234);
    expect(parseDecimalText("1.234", ",")).toBe(1234);
    expect(parseDecimalText("1.5", ",")).toBe(1.5);
    const de = { ...RATE, decimalSeparator: "," as const };
    expect(parseDecimalText(type("1.234,5", de), ",")).toBe(1234.5);
  });

  it("never drops a digit: text it can't take is kept and refused with the reason", () => {
    expect(decimalChange("9.999", "9.99", MONEY)).toEqual({
      text: "9.999",
      refused: "Up to 2 decimals.",
    });
    expect(decimalChange("-", "", MONEY).refused).toBe("This amount can't be negative.");
    // A letter is kept too, with the reason.
    expect(decimalChange("9e", "9", MONEY)).toEqual({
      text: "9e",
      refused: "Enter a number, like 1,234.50.",
    });
    // Deleting from a stored value with more decimals than the field takes is still allowed.
    expect(acceptDecimalText("12.34", "12.345", MONEY)).toBe("12.34");
    expect(acceptDecimalText("1.345", "12.345", MONEY)).toBe("1.345");
  });

  it("shows a stored number with the locale's decimal separator", () => {
    expect(decimalTextOf(1.234, 4, false, ",")).toBe("1,234");
    expect(parseDecimalText(decimalTextOf(1.234, 4, false, ","), ",")).toBe(1.234);
    expect(decimalTextOf("7.10", 2, false, ",")).toBe("7,10");
    expect(localeDecimalSeparator("de-DE")).toBe(",");
    expect(localeDecimalSeparator("en-US")).toBe(".");
  });
});

describe("tidyDecimalText and decimalTextOf", () => {
  it("tidies the text when the field is left", () => {
    expect(tidyDecimalText("030")).toBe("30");
    expect(tidyDecimalText("12,")).toBe("12");
    expect(tidyDecimalText("-")).toBe("");
    expect(tidyDecimalText(",5")).toBe("0.5");
    expect(tidyDecimalText("-0")).toBe("0");
    expect(tidyDecimalText("-12.50")).toBe("-12.50");
  });

  it("shows a stored number without exponent notation", () => {
    expect(decimalTextOf(12.5)).toBe("12.5");
    expect(decimalTextOf(0.0000001, 4)).toBe("0");
    expect(decimalTextOf(0, 2, true)).toBe("");
    expect(decimalTextOf("7.10")).toBe("7.10");
  });
});

describe("what is typed is kept, never another number (R5 bug 1, #827)", () => {
  const WHOLE = { maxDecimals: 0, maxIntegerDigits: 9 };
  const SMALL = { maxDecimals: 2, maxIntegerDigits: 3 };

  it("keeps the keys typed, and says why it can't be saved", () => {
    // Each case: what was typed, the rules, why it can't be saved.
    const cases: [string, DecimalRules, RegExp][] = [
      ["12.345", MONEY, /Up to 2 decimals/],
      ["-5", MONEY, /negative/],
      ["1,234.50", WHOLE, /whole number/],
      ["1,234.50", SMALL, /Up to 3 digits/],
      ["1,00.00", MONEY, /separators/],
      ["12,34.5", MONEY, /separators/],
      ["2e10", RATE, /Enter a number/],
    ];
    for (const [keys, rules, reason] of cases) {
      const r = typed(keys, rules);
      expect(r.text, keys).toBe(keys);
      expect(r.blocked, keys).toMatch(reason);
    }
  });

  it('reads "1.234,56" typed key by key in an English locale as 1234.56, never 1.23 (#827)', () => {
    const r = typed("1.234,56", MONEY);
    expect(r).toEqual({ text: "1.234,56", blocked: null });
    expect(parseDecimalText(r.text)).toBe(1234.56);
    expect(tidyDecimalText(r.text)).toBe("1234.56");
    // On the way, "1.234" is refused (3 decimals), so it can't be saved as 1.23 or 1.234.
    expect(typed("1.234", MONEY).blocked).toBe("Up to 2 decimals.");
    // In German the same keys are a thousand and a bit too.
    const de = { ...MONEY, decimalSeparator: "," as const };
    expect(typed("1.234,56", de)).toEqual({ text: "1.234,56", blocked: null });
    expect(parseDecimalText("1.234,56", ",")).toBe(1234.56);
    expect(typed("1,234.56", de)).toEqual({ text: "1,234.56", blocked: null });
    expect(parseDecimalText("1,234.56", ",")).toBe(1234.56);
  });

  it("a whole-number field (JPY) takes thousands separators but no decimals", () => {
    expect(typed("12,345", WHOLE)).toEqual({ text: "12,345", blocked: null });
    expect(parseDecimalText("12,345", ".", true)).toBe(12345);
    expect(tidyDecimalText("1,234", ".", true)).toBe("1234");
    expect(typed("100.5", WHOLE)).toEqual({ text: "100.5", blocked: "Enter a whole number." });
    expect(decimalChange("1,234.5", "", WHOLE).refused).toBe("Enter a whole number.");
  });

  it("is fine again once corrected", () => {
    const { text } = typed("12.345", MONEY);
    expect(decimalChange("12.34", text, MONEY)).toEqual({ text: "12.34" });
    expect(decimalChange("7", text, MONEY)).toEqual({ text: "7" });
    expect(decimalChange("1,234.50", "", MONEY)).toEqual({ text: "1234.50" });
  });

  it("allowed values type through", () => {
    expect(typed("1,234.50", MONEY)).toEqual({ text: "1,234.50", blocked: null });
    expect(typed("-5", RATE)).toEqual({ text: "-5", blocked: null });
    expect(typed("12.345", RATE)).toEqual({ text: "12.345", blocked: null });
  });
});

describe("withDescription", () => {
  it("adds and removes one id, keeping the field's hint and error", () => {
    expect(withDescription("hint err", "refused", true)).toBe("hint err refused");
    expect(withDescription("hint err refused", "refused", true)).toBe("hint err refused");
    expect(withDescription("hint refused err", "refused", false)).toBe("hint err");
    expect(withDescription(null, "refused", true)).toBe("refused");
    expect(withDescription("refused", "refused", false)).toBe("");
  });
});

// Intl puts a no-break space (U+00A0 or U+202F) between some amounts and their currency.
const spaces = (s: string) => s.replaceAll(/[\u00a0\u202f]/g, " ");

describe("formatMoneyText (#663)", () => {
  it("shows the amount in the field's currency with its decimals", () => {
    expect(formatMoneyText("10", "USD", { locale: "en-US" })).toBe("$10.00");
    expect(formatMoneyText("1234.5", "USD", { locale: "en-US" })).toBe("$1,234.50");
    expect(formatMoneyText("-5", "USD", { locale: "en-US" })).toBe("-$5.00");
    expect(formatMoneyText("0", "USD", { locale: "en-US" })).toBe("$0.00");
  });

  it("keeps extra decimals that were typed", () => {
    expect(formatMoneyText("10.1234", "USD", { locale: "en-US", maxDecimals: 4 })).toBe("$10.1234");
    expect(formatMoneyText("10.5", "USD", { locale: "en-US", maxDecimals: 4 })).toBe("$10.50");
  });

  it("writes the amount the way the locale does", () => {
    expect(spaces(formatMoneyText("10,5", "EUR", { locale: "de-DE", decimalSeparator: "," }))).toBe(
      "10,50 €",
    );
    expect(
      spaces(formatMoneyText("1234,5", "EUR", { locale: "de-DE", decimalSeparator: "," })),
    ).toBe("1.234,50 €");
    expect(
      spaces(formatMoneyText("1234,5", "EUR", { locale: "fr-FR", decimalSeparator: "," })),
    ).toBe("1 234,50 €");
    expect(formatMoneyText("10", "CAD", { locale: "en-CA" })).toBe("$10.00");
  });

  it("keeps the decimals of three-decimal and whole-unit currencies", () => {
    expect(spaces(formatMoneyText("10", "KWD", { locale: "en-US", maxDecimals: 3 }))).toBe(
      "KWD 10.000",
    );
    expect(formatMoneyText("1235", "JPY", { locale: "en-US", maxDecimals: 0 })).toBe("¥1,235");
  });

  it("can leave the symbol out when it is shown beside the field", () => {
    expect(formatMoneyText("1234.5", "USD", { locale: "en-US", symbol: false })).toBe("1,234.50");
  });

  it("leaves empty text and text that isn't a number as they are", () => {
    expect(formatMoneyText("", "USD", { locale: "en-US" })).toBe("");
    expect(formatMoneyText("-", "USD", { locale: "en-US" })).toBe("-");
  });
});

describe("moneyEditText (#663)", () => {
  it("is the plain number with the currency's decimals", () => {
    expect(moneyEditText("10", "USD")).toBe("10.00");
    expect(moneyEditText("10.1234", "USD", 4)).toBe("10.1234");
    expect(moneyEditText("1,234.5", "USD")).toBe("1234.50");
    expect(moneyEditText("10", "KWD", 3)).toBe("10.000");
    expect(moneyEditText("1235", "JPY", 0)).toBe("1235");
    expect(moneyEditText("", "USD")).toBe("");
  });

  it("uses the locale's decimal separator", () => {
    expect(moneyEditText("10", "EUR", 2, ",")).toBe("10,00");
    expect(moneyEditText("1.234,5", "EUR", 2, ",")).toBe("1234,50");
  });

  it("reads back as the same number", () => {
    expect(parseDecimalText(moneyEditText("10", "EUR", 2, ","), ",")).toBe(10);
    expect(parseDecimalText(moneyEditText("12.5", "USD"))).toBe(12.5);
  });
});

describe("a typed currency symbol (#663)", () => {
  it("is dropped before or after the number", () => {
    expect(withoutTypedCurrency("$10")).toBe("10");
    expect(withoutTypedCurrency("-$5")).toBe("-5");
    expect(withoutTypedCurrency("$-5")).toBe("-5");
    expect(withoutTypedCurrency("10 €")).toBe("10");
    expect(withoutTypedCurrency("CA$1")).toBe("1");
    expect(withoutTypedCurrency("12.5")).toBe("12.5");
  });

  it("is taken while typing, never refused", () => {
    expect(typed("$10", MONEY)).toEqual({ text: "10", blocked: null });
    expect(typed("-$5", RATE)).toEqual({ text: "-5", blocked: null });
    expect(typed("€12,5", { ...MONEY, decimalSeparator: "," })).toEqual({
      text: "12,5",
      blocked: null,
    });
    expect(typed("10€", MONEY)).toEqual({ text: "10", blocked: null });
  });

  it("is dropped when typed over a formatted amount", () => {
    // The whole formatted amount replaced at once (select all, then paste or autofill).
    expect(decimalChange("$10.00", "", MONEY)).toEqual({ text: "10.00" });
    expect(decimalChange("KWD 10.000", "5", { maxDecimals: 3 })).toEqual({ text: "10.000" });
    // A "$" typed in front of the plain number.
    expect(decimalChange("$10.00", "10.00", MONEY)).toEqual({ text: "10.00" });
  });

  it("still refuses letters", () => {
    expect(typed("$1x", MONEY).text).toBe("1x");
    expect(typed("$1x", MONEY).blocked).toBeTruthy();
  });
});
