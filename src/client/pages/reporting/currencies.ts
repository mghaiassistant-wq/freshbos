// Currency choices for reporting/accounting forms: the currencies already in use first,
// then every currency Freshbos offers (src/shared/currencies.ts), so any business currency can be used.
import { CURRENCY_CODES } from "../../../shared/currencies";

export function allCurrencyCodes(): string[] {
  return [...CURRENCY_CODES];
}

/** `preferred` (deduplicated, in order) followed by all other ISO codes, alphabetically. */
export function currencyChoices(preferred: Array<string | null | undefined>): string[] {
  const head = Array.from(
    new Set(preferred.filter((c): c is string => Boolean(c)).map((c) => c.toUpperCase())),
  );
  const rest = allCurrencyCodes().filter((c) => !head.includes(c));
  return [...head, ...rest];
}
