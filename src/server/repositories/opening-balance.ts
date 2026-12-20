/**
 * A bank account's opening balance (Accounting → Your Bank Accounts → Set opening balance, #757).
 *
 * It is stored on the bank connection's raw_json (`openingBalance`, `openingBalanceDate`) and posts
 * an opening entry on its date, as in FreshBooks: Dr Cash / Cr Opening Balance Equity for money in
 * the account, the reverse for a card or loan's balance owed. Card and loan transactions post
 * through Cash today, so the balance owed is negative cash until it is paid.
 *
 * The entry is part of the books: setting, changing or clearing it is refused when the old or the
 * new date is in the locked period, and a future date is refused.
 */
import type { DatabaseClient } from "../../db/client";
import { isRealIsoDate } from "../../shared/iso-date";
import { moneyAmountProblem, parseMinor, moneyScale, storedMoney } from "../../shared/money";
import { isCreditAccount } from "../../shared/bank-account-kind";
import { assertDateUnlocked } from "./lock-date";
import { businessToday, loadReportBusinessInfo } from "./business-info";

export { isCreditAccount };

export type OpeningBalance = {
  /** As stored, in the account's currency's scale ("1234.56"). */
  amount: string;
  /** YYYY-MM-DD. */
  date: string;
};

/** The opening balance saved on a bank connection, or null when none is set. */
export function openingBalanceOf(rawJson: unknown): OpeningBalance | null {
  if (!rawJson || typeof rawJson !== "object") return null;
  const raw = rawJson as Record<string, unknown>;
  const amount = raw.openingBalance;
  const date = raw.openingBalanceDate;
  if (amount === undefined || amount === null || amount === "") return null;
  if (typeof amount !== "string" && typeof amount !== "number") return null;
  if (!isRealIsoDate(date)) return null;
  return { amount: String(amount), date };
}

/** Whether the saved opening balance posts anything (a zero balance posts nothing). */
export function openingBalanceMinor(ob: OpeningBalance, currencyCode: string | null): number {
  return parseMinor(ob.amount, moneyScale(currencyCode));
}

type Problem = (message: string) => Error;

/**
 * The raw_json after an update that sends `openingBalance` and/or `openingBalanceDate`.
 * `openingBalance: null` (or "") clears it. Throws `problem(...)` for a 400, BooksLockedError (409)
 * for a change inside the locked period.
 */
export function nextOpeningBalanceRaw(
  db: DatabaseClient,
  currentRaw: Record<string, unknown>,
  body: Record<string, unknown>,
  currencyCode: string | null,
  problem: Problem,
): Record<string, unknown> {
  if (body.openingBalance === undefined && body.openingBalanceDate === undefined) return currentRaw;
  const before = openingBalanceOf(currentRaw);
  const next = { ...currentRaw };
  const amount = body.openingBalance;
  const clearing = amount === null || (typeof amount === "string" && amount.trim() === "");
  if (clearing) {
    delete next.openingBalance;
    delete next.openingBalanceDate;
  } else {
    if (amount !== undefined) {
      const bad =
        typeof amount === "number" || typeof amount === "string"
          ? moneyAmountProblem(amount, currencyCode)
          : "Enter the opening balance as a number, like 125.50";
      if (bad) throw problem(bad);
      next.openingBalance = storedMoney(amount as string | number, currencyCode);
    }
    const date = body.openingBalanceDate ?? next.openingBalanceDate;
    if (!isRealIsoDate(date)) throw problem("openingBalanceDate must be a date (YYYY-MM-DD)");
    const today = businessToday(loadReportBusinessInfo(db));
    if (date > today) throw problem("The opening balance can't be dated in the future");
    if (next.openingBalance === undefined)
      throw problem("Enter the opening balance as a number, like 125.50");
    next.openingBalanceDate = date;
  }
  const after = openingBalanceOf(next);
  const changed = before?.amount !== after?.amount || before?.date !== after?.date;
  if (changed) {
    if (before) assertDateUnlocked(db, before.date, "opening balance");
    if (after) assertDateUnlocked(db, after.date, "opening balance");
  }
  return next;
}
