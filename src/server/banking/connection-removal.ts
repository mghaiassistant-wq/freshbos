/**
 * Disconnecting and removing a bank account (Banking → an account → Disconnect / Remove).
 *
 * FreshBooks: "Disconnecting a bank will not remove expenses that have already been imported in for
 * that account" (https://support.freshbooks.com/hc/en-us/articles/360043841172). Freshbos does the same
 * with Disconnect, and offers Remove for an account added by mistake:
 *
 * - Disconnect (live feeds only): stops syncing, deletes the stored Plaid access token or SimpleFIN
 *   access URL, and revokes the Plaid login (/item/remove) once no other account uses it. The account
 *   stays, with every transaction and expense, so it can still be reconciled and get statements.
 * - Remove: also deletes the account's imported transactions and the expenses that were created
 *   automatically from them and never touched since (edited, billed, given a receipt, in a locked
 *   period...). Expenses you worked on are kept, unlinked from the deleted transaction. Payments and
 *   other records matched to a transaction are kept too; only the match goes. An account with a
 *   completed reconciliation can't be removed: undo the reconciliation first, or disconnect it instead.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections, bankTransactions, expenses } from "../../db/schema";
import { parseMinor } from "../../shared/money";
import { unmatchFromOthers } from "../repositories/bank-match-records";
import { bankTransactionPosts, isDateLocked } from "../repositories/lock-date";
import { openingBalanceMinor, openingBalanceOf } from "../repositories/opening-balance";
import {
  forgetBankTransaction,
  isBankTransactionReconciled,
  nonExpenseMatchedTransactionIds,
  prepareBankConnectionDelete,
} from "../repositories/reconciliation-lock";
import { inTransaction } from "../repositories/resources";
import {
  plaidLoginSiblingCount,
  revokeBankCredentials,
  UNLINKED_STATUS,
} from "../services/banking-service";
import type { CredentialRevocation } from "../services/banking-service";
import { isLiveConnection } from "./bank-refresh";

type Connection = typeof bankConnections.$inferSelect;
type Expense = typeof expenses.$inferSelect;
type BankTx = typeof bankTransactions.$inferSelect;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function fail(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

function loadConnection(db: DatabaseClient, sourceId: string): Connection {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, sourceId))
    .get();
  if (!conn) throw fail(404, "Bank account not found");
  return conn;
}

/** True for a Plaid or SimpleFIN account, linked or disconnected. */
export function isFeedConnection(conn: Pick<Connection, "rawJson">): boolean {
  const provider = isRecord(conn.rawJson) ? conn.rawJson.provider : undefined;
  return provider === "plaid" || provider === "simplefin";
}

/** Why an expense made from a bank transaction must stay, or null when it can go with it. */
export function keepExpenseReason(db: DatabaseClient, exp: Expense, tx: BankTx): string | null {
  if (!exp.sourceId.startsWith("local-bank-") || exp.transactionSourceId !== tx.sourceId)
    return "added or matched by hand";
  if (isDateLocked(db, exp.date)) return "in a locked period";
  if (
    exp.clientSourceId ||
    exp.projectSourceId ||
    exp.invoiceSourceId ||
    exp.billable ||
    exp.hasReceipt
  )
    return "edited";
  const raw = isRecord(exp.rawJson) ? exp.rawJson : {};
  const snapshot = isRecord(raw.bankImport) ? raw.bankImport : null;
  const same = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
  const sameAmount = (a: unknown, b: unknown) =>
    Math.abs(parseMinor(String(a ?? 0), 3)) === Math.abs(parseMinor(String(b ?? 0), 3));
  const unchanged = snapshot
    ? same(exp.vendor, snapshot.vendor) &&
      same(exp.notes, snapshot.notes) &&
      sameAmount(exp.amount, snapshot.amount) &&
      same(exp.date, snapshot.date) &&
      same(exp.currencyCode, snapshot.currencyCode) &&
      same(exp.categorySourceId, snapshot.categorySourceId)
    : // Expenses imported before the snapshot was kept: compare with the transaction.
      sameAmount(exp.amount, tx.amount) && same(exp.date, tx.date);
  return unchanged ? null : "edited";
}

export type RemovalPlan = {
  connectionSourceId: string;
  /** Plaid or SimpleFIN, linked or disconnected. */
  feed: boolean;
  /** Still syncing (Disconnect is offered). */
  live: boolean;
  transactions: number;
  /** Expenses created automatically from these transactions and never changed: deleted with them. */
  expensesDeleted: number;
  /** Expenses that stay (edited, matched by hand, in a locked period), unlinked from the transaction. */
  expensesKept: number;
  /** Payments, other income, transfers... matched to these transactions: the records stay, the matches go. */
  matchesRemoved: number;
  /** Why it can't be removed (completed reconciliations, postings in a locked period), or null. */
  blockedReason: string | null;
  /**
   * Other accounts on the same Plaid login that keep syncing. While there are any, Disconnect and
   * Remove don't revoke the login at Plaid; the last account to go revokes it.
   */
  otherAccountsOnLogin: number;
};

function plan(db: DatabaseClient, conn: Connection) {
  const txs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .all();
  const otherMatches = nonExpenseMatchedTransactionIds(db);
  const deleteExpenses: string[] = [];
  const keepExpenses: string[] = [];
  let matchesRemoved = 0;
  let reconciled = 0;
  let locked = 0;
  for (const tx of txs) {
    if (isBankTransactionReconciled(db, tx.sourceId)) reconciled++;
    // Lock Date (#211): a line that posts (owner's equity, a loan, or any match in an account with
    // its own ledger account) can't go from a locked period.
    if (isDateLocked(db, tx.date) && bankTransactionPosts(db, tx.sourceId)) locked++;
    if (otherMatches.has(tx.sourceId)) matchesRemoved++;
    if (!tx.matchedExpenseSourceId) continue;
    const exp = db
      .select()
      .from(expenses)
      .where(eq(expenses.sourceId, tx.matchedExpenseSourceId))
      .get();
    if (!exp || exp.visibilityState === 1) continue;
    if (keepExpenseReason(db, exp, tx)) keepExpenses.push(exp.sourceId);
    else deleteExpenses.push(exp.sourceId);
  }
  // Its opening balance posts an entry on its date (#757): removing the account removes it.
  const opening = openingBalanceOf(conn.rawJson);
  const openingLocked =
    opening !== null &&
    openingBalanceMinor(opening, conn.currencyCode) !== 0 &&
    isDateLocked(db, opening.date);
  const blockedReason = reconciled
    ? `${reconciled} transaction${reconciled === 1 ? " is" : "s are"} in a completed reconciliation. Undo the reconciliation first, or disconnect the account instead to keep its history.`
    : locked
      ? `${locked} transaction${locked === 1 ? " posts" : "s post"} to a locked period. Move the lock date first, or disconnect the account instead to keep its history.`
      : openingLocked
        ? "Its opening balance is dated in the locked period. Move the lock date in Settings → Accounting first, or disconnect the account instead to keep its history."
        : null;
  const summary: RemovalPlan = {
    connectionSourceId: conn.sourceId,
    feed: isFeedConnection(conn),
    live: isLiveConnection(conn),
    otherAccountsOnLogin: plaidLoginSiblingCount(db, conn),
    transactions: txs.length,
    expensesDeleted: deleteExpenses.length,
    expensesKept: keepExpenses.length,
    matchesRemoved,
    blockedReason,
  };
  return { summary, txs, deleteExpenses, keepExpenses };
}

/** What Remove would delete and keep, for the confirmation. */
export function planBankConnectionRemoval(db: DatabaseClient, sourceId: string): RemovalPlan {
  return plan(db, loadConnection(db, sourceId)).summary;
}

/**
 * Stops a Plaid or SimpleFIN feed: deletes (and for Plaid revokes) its credentials, and marks it
 * Disconnected. Its transactions and expenses stay.
 */
export async function disconnectBankConnection(
  db: DatabaseClient,
  sourceId: string,
): Promise<{ connection: Connection; revocation: CredentialRevocation }> {
  const conn = loadConnection(db, sourceId);
  if (!isFeedConnection(conn))
    throw fail(400, "Only bank feeds (Plaid, SimpleFIN) can be disconnected.");
  const revocation = await revokeBankCredentials(db, sourceId);
  const fresh = loadConnection(db, sourceId);
  const raw = isRecord(fresh.rawJson) ? { ...fresh.rawJson } : {};
  delete raw.connection_error;
  delete raw.removedAtBank;
  raw.disconnected_at = new Date().toISOString();
  db.update(bankConnections)
    .set({ status: UNLINKED_STATUS, rawJson: raw })
    .where(eq(bankConnections.sourceId, sourceId))
    .run();
  return { connection: loadConnection(db, sourceId), revocation };
}

/** Removes a bank account and what was imported into it (see the top of this file). */
export async function removeBankConnection(
  db: DatabaseClient,
  sourceId: string,
): Promise<RemovalPlan & { revocation: CredentialRevocation | null }> {
  const first = plan(db, loadConnection(db, sourceId));
  if (first.summary.blockedReason) throw fail(409, first.summary.blockedReason);
  // Revoke first (it calls Plaid); the records go in one transaction after it.
  const revocation = first.summary.feed ? await revokeBankCredentials(db, sourceId) : null;
  const summary = inTransaction(db, () => {
    const conn = loadConnection(db, sourceId);
    const { summary, txs, deleteExpenses, keepExpenses } = plan(db, conn);
    if (summary.blockedReason) throw fail(409, summary.blockedReason);
    prepareBankConnectionDelete(db, sourceId);
    const now = new Date().toISOString();
    for (const id of deleteExpenses) {
      unmatchFromOthers(db, "expense", id);
      const exp = db.select().from(expenses).where(eq(expenses.sourceId, id)).get();
      const raw = isRecord(exp?.rawJson) ? exp.rawJson : {};
      db.update(expenses)
        .set({
          visibilityState: 1,
          transactionSourceId: null,
          updatedAt: now,
          rawJson: { ...raw, vis_state: 1, transactionid: null },
        })
        .where(eq(expenses.sourceId, id))
        .run();
    }
    for (const id of keepExpenses) {
      db.update(expenses).set({ transactionSourceId: null }).where(eq(expenses.sourceId, id)).run();
    }
    for (const tx of txs) {
      // An expense made from it can now be one of several records it is matched to.
      db.update(expenses)
        .set({ transactionSourceId: null })
        .where(eq(expenses.transactionSourceId, tx.sourceId))
        .run();
      forgetBankTransaction(db, tx.sourceId);
      db.delete(bankTransactions).where(eq(bankTransactions.sourceId, tx.sourceId)).run();
    }
    db.delete(bankConnections).where(eq(bankConnections.sourceId, sourceId)).run();
    return summary;
  });
  return { ...summary, revocation };
}
