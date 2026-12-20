/**
 * Settings → Accounting → Lock Date (FreshBooks "lock your books"): transactions dated on or before
 * the lock date can't be added, edited or deleted, so the numbers of a closed period (a filed tax
 * return, a year end handed to the accountant) can't change underneath you. Clear the date to unlock.
 *
 * The rule is about postings, not just records: nothing may add, change or remove a posting dated on
 * or before the lock date (#211). Every path that writes one goes through the guards here:
 * - create, update, delete and the record actions through the API (`assertTransactionUnlocked`),
 *   including records an action makes (a duplicate, an applied credit) and dated events stored on
 *   a record, such as a credit's refunds (`assertDateUnlocked`, on the refund's own date);
 * - bank transactions marked as owner's equity or a loan, and matched transactions of a bank account
 *   or card with its own ledger account, which post on their own date;
 * - automatic work skips the locked dates instead of failing: bank imports and syncs leave a
 *   locked-period charge unmatched rather than creating its expense, the Expense Auto-Categorizer
 *   leaves locked expenses alone, and schedules that catch up on missed dates (recurring invoices,
 *   recurring expenses, retainer periods) skip them instead of back-dating into them (`isDateLocked`).
 * Money that arrives on its own (a Stripe payment) is dated today and is never blocked.
 */
import { asc, eq, gte } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  bills,
  creditNotes,
  expenses,
  invoices,
  manualJournalEntries,
  otherIncomes,
  payments,
  periodCloses,
  taxPayments,
} from "../../db/schema";
import { businessDate, readSettings } from "../settings-store";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The lock date (YYYY-MM-DD), or null when the books aren't locked. */
export function financialLockDate(db: DatabaseClient): string | null {
  const accounting = readSettings(db).accounting as Record<string, unknown> | undefined;
  const value = String(accounting?.financialLockDate ?? "")
    .trim()
    .slice(0, 10);
  return ISO_DATE.test(value) ? value : null;
}

/** Whether `date` (YYYY-MM-DD…) is on or before the lock date, so nothing may be dated on it. */
export function isDateLocked(db: DatabaseClient, date: string | null | undefined): boolean {
  const lock = financialLockDate(db);
  return Boolean(lock && date && date.slice(0, 10) <= lock);
}

type DateReader = (db: DatabaseClient, sourceId: string) => string | null | undefined;

/** Resources that are transactions in the books, and the date that puts each one in a period. */
const TRANSACTION_DATES: Record<string, { label: string; date: DateReader }> = {
  invoices: {
    label: "invoice",
    date: (db, id) =>
      db.select({ d: invoices.createDate }).from(invoices).where(eq(invoices.sourceId, id)).get()
        ?.d,
  },
  payments: {
    label: "payment",
    date: (db, id) =>
      db.select({ d: payments.date }).from(payments).where(eq(payments.sourceId, id)).get()?.d,
  },
  expenses: {
    label: "expense",
    date: (db, id) =>
      db.select({ d: expenses.date }).from(expenses).where(eq(expenses.sourceId, id)).get()?.d,
  },
  otherIncomes: {
    label: "income",
    date: (db, id) =>
      db
        .select({ d: otherIncomes.date })
        .from(otherIncomes)
        .where(eq(otherIncomes.sourceId, id))
        .get()?.d,
  },
  bills: {
    label: "bill",
    date: (db, id) =>
      db.select({ d: bills.issueDate }).from(bills).where(eq(bills.sourceId, id)).get()?.d,
  },
  billPayments: {
    label: "bill payment",
    date: (db, id) =>
      db
        .select({ d: billPayments.date })
        .from(billPayments)
        .where(eq(billPayments.sourceId, id))
        .get()?.d,
  },
  creditNotes: {
    label: "credit",
    date: (db, id) =>
      db.select({ d: creditNotes.date }).from(creditNotes).where(eq(creditNotes.sourceId, id)).get()
        ?.d,
  },
  manualJournalEntries: {
    label: "journal entry",
    date: (db, id) =>
      db
        .select({ d: manualJournalEntries.userEnteredDate })
        .from(manualJournalEntries)
        .where(eq(manualJournalEntries.sourceId, id))
        .get()?.d,
  },
  // A tax payment posts, and counts in reports, on its own date (not the period it covers).
  taxPayments: {
    label: "tax payment",
    date: (db, id) =>
      db.select({ d: taxPayments.date }).from(taxPayments).where(eq(taxPayments.sourceId, id)).get()
        ?.d,
  },
  // A bank transaction posts when it's marked as owner's equity or a loan, or matched in an account
  // that has its own ledger account (ledger.ts); otherwise it is just a bank line and the record it is
  // matched to carries the posting.
  bankTransactions: {
    label: "bank transaction",
    date: (db, id) => (bankTransactionPosts(db, id) ? bankTransactionDate(db, id) : null),
  },
};
TRANSACTION_DATES.otherIncome = TRANSACTION_DATES.otherIncomes;

/** Bank transaction matches that post to the books themselves (ledger.ts). */
export const POSTING_BANK_MATCH_TYPES: readonly string[] = [
  "owner_equity",
  "loan",
  "expense_refund",
];

function bankTransactionDate(db: DatabaseClient, sourceId: string): string | null | undefined {
  return db
    .select({ d: bankTransactions.date })
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, sourceId))
    .get()?.d;
}

/**
 * Whether a bank transaction posts on its date: marked as owner's equity or a loan, or matched to
 * anything in a bank account or card that has its own ledger account.
 */
export function bankTransactionPosts(db: DatabaseClient, sourceId: string): boolean {
  const tx = bankTransactionMatch(db, sourceId);
  if (!tx?.matched) return false;
  return (
    POSTING_BANK_MATCH_TYPES.includes(tx.type ?? "") || bankAccountPosts(db, tx.connection, tx.date)
  );
}

/** Whether a bank transaction is matched to a record or marked as something. */
export function isBankTransactionMatched(db: DatabaseClient, sourceId: string): boolean {
  return Boolean(bankTransactionMatch(db, sourceId)?.matched);
}

function bankTransactionMatch(db: DatabaseClient, sourceId: string) {
  const tx = db
    .select({
      connection: bankTransactions.bankConnectionSourceId,
      date: bankTransactions.date,
      expense: bankTransactions.matchedExpenseSourceId,
      type: bankTransactionMatches.matchType,
    })
    .from(bankTransactions)
    .leftJoin(
      bankTransactionMatches,
      eq(bankTransactions.sourceId, bankTransactionMatches.bankTransactionSourceId),
    )
    .where(eq(bankTransactions.sourceId, sourceId))
    .get();
  return tx && { ...tx, matched: Boolean(tx.expense || tx.type) };
}

/**
 * Whether a bank account's matched transactions post on `date`: it has its own ledger account. In a
 * locked period, whether it had one when the period was locked (period-closes.ts).
 */
export function bankAccountPosts(
  db: DatabaseClient,
  connectionSourceId: string | null | undefined,
  date: string | null | undefined,
): boolean {
  if (!connectionSourceId) return false;
  if (date && isDateLocked(db, date)) {
    const close = db
      .select({ settings: periodCloses.settingsJson })
      .from(periodCloses)
      .where(gte(periodCloses.throughDate, date.slice(0, 10)))
      .orderBy(asc(periodCloses.throughDate), asc(periodCloses.id))
      .get();
    const settings = close?.settings as
      | { bankAccounts?: Array<{ connectionSourceId: string }> }
      | undefined;
    if (settings)
      return (settings.bankAccounts ?? []).some((b) => b.connectionSourceId === connectionSourceId);
  }
  return Boolean(
    db
      .select({ account: bankConnections.accountSourceId })
      .from(bankConnections)
      .where(eq(bankConnections.sourceId, connectionSourceId))
      .get()?.account,
  );
}

export function isLockableResource(resource: string): boolean {
  return resource in TRANSACTION_DATES;
}

/** The date of a transaction record (YYYY-MM-DD), or null for other records or no date. */
export function transactionDate(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
): string | null {
  const entry = TRANSACTION_DATES[resource];
  if (!entry || !sourceId) return null;
  const d = String(entry.date(db, sourceId) ?? "").slice(0, 10);
  return ISO_DATE.test(d) ? d : null;
}

/** Thrown for a change inside the locked period. `status` makes the API answer 409. */
export class BooksLockedError extends Error {
  status = 409;
  /** `shown`: the lock date as the message writes it, in the business's date format (#761). */
  constructor(lockDate: string, label: string, shown: string = lockDate) {
    super(
      `Your books are locked through ${shown}, so this ${label} can't be added, changed or deleted. To change it, move the lock date in Settings → Accounting.`,
    );
    this.name = "BooksLockedError";
  }
}

/**
 * Throws BooksLockedError when matching or unmatching a bank transaction would change a locked
 * period: it is dated in it, in a bank account whose matched transactions post.
 */
export function assertBankMatchUnlocked(
  db: DatabaseClient,
  tx: { bankConnectionSourceId: string | null; date: string | null },
): void {
  if (isDateLocked(db, tx.date) && bankAccountPosts(db, tx.bankConnectionSourceId, tx.date))
    assertDateUnlocked(db, tx.date, "bank transaction");
}

/** Throws BooksLockedError when the record is a transaction dated on or before the lock date. */
export function assertTransactionUnlocked(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null | undefined,
): void {
  if (!financialLockDate(db)) return;
  assertDateUnlocked(
    db,
    transactionDate(db, resource, sourceId),
    TRANSACTION_DATES[resource]?.label ?? "transaction",
  );
}

/**
 * Throws BooksLockedError when `date` is on or before the lock date: for a posting that isn't a
 * record of its own (a credit's refund) or a date a record is about to get.
 */
export function assertDateUnlocked(
  db: DatabaseClient,
  date: string | null | undefined,
  label: string,
): void {
  const lock = financialLockDate(db);
  if (lock && date && date.slice(0, 10) <= lock)
    throw new BooksLockedError(lock, label, businessDate(db, lock));
}
