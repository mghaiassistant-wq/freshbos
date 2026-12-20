/**
 * Credit cards, lines of credit and loans (mortgage, student, auto, home equity...): the balance is
 * what is owed, so charges raise it. Plaid accounts also carry their type ("credit", "loan") in
 * raw_json.plaidType, which settles subtypes that don't say it (e.g. "business").
 */
export function isCreditAccount(
  accountType: string | null | undefined,
  rawJson?: unknown,
): boolean {
  const plaidType =
    rawJson && typeof rawJson === "object" ? (rawJson as Record<string, unknown>).plaidType : null;
  if (plaidType === "credit" || plaidType === "loan") return true;
  if (plaidType === "depository" || plaidType === "investment") return false;
  return /credit|card|loan|liabilit|mortgage|student|auto|home equity|heloc|overdraft/i.test(
    accountType ?? "",
  );
}
