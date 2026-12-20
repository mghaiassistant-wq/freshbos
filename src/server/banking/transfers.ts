/**
 * Transfers between your own accounts (#287). Money that leaves one bank account and arrives in
 * another (a move to savings, a credit card payment) is held for review instead of becoming an expense
 * (#226). This finds the other side: an unmatched transaction in another account, in the same
 * currency, for the equal and opposite amount, dated within a few days. Banking suggests
 * "Transfer to …" / "Transfer from …", and one click marks both as a transfer, each pointing at the
 * other (bank_transaction_matches.match_source_id). Unmatching one side unmatches both.
 *
 * Amounts follow the bank feed convention used everywhere here: positive is money out of the account
 * (a charge, or a payment from checking), negative is money in (a deposit, a credit card payment
 * received). So the two sides of a transfer always add up to zero.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections, bankTransactionMatches, bankTransactions } from "../../db/schema";
import { currencyDecimals, formatMinor, parseMinor } from "../../shared/money";
import { inTransaction } from "../repositories/resources";
import { getBusinessProfile } from "../settings-store";
import { matchBankTransaction, unmatchBankTransaction } from "../services/reconciliation-service";

/** How far apart the two sides may be dated (banks post a transfer's sides a day or two apart). */
export const TRANSFER_WINDOW_DAYS = 5;

type Tx = typeof bankTransactions.$inferSelect;
type Conn = typeof bankConnections.$inferSelect;

export type TransferSuggestion = {
  transactionSourceId: string;
  counterpartSourceId: string;
  counterpartConnectionSourceId: string;
  /** "Savings · First Platypus Bank •••• 1234" */
  counterpartAccount: string;
  /** "to" when money leaves this account, "from" when it arrives. */
  direction: "to" | "from";
  counterpartDate: string | null;
};

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const days = (a: string, b: string) =>
  Math.abs(Date.parse(`${a.slice(0, 10)}T00:00:00Z`) - Date.parse(`${b.slice(0, 10)}T00:00:00Z`)) /
  86_400_000;

export function accountLabel(conn: Pick<Conn, "accountName" | "institutionName" | "accountMask">) {
  const name =
    [conn.accountName, conn.institutionName].filter(Boolean).join(" · ") || "Bank account";
  return conn.accountMask ? `${name} •••• ${conn.accountMask}` : name;
}

/** Bank transactions that aren't matched to anything (no expense, no record, not marked). */
function unmatchedTransactions(db: DatabaseClient): Tx[] {
  const matched = new Set(
    db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .all()
      .map((r) => r.id),
  );
  return db
    .select()
    .from(bankTransactions)
    .all()
    .filter((tx) => !tx.matchedExpenseSourceId && !matched.has(tx.sourceId) && tx.date);
}

/**
 * Suggested transfers: pairs of unmatched transactions in two different accounts, same currency,
 * amounts that add up to zero, dated at most TRANSFER_WINDOW_DAYS apart. Each transaction is in one
 * pair at most (the closest dates pair first). Both sides are listed.
 */
export function suggestTransfers(db: DatabaseClient): TransferSuggestion[] {
  const base = getBusinessProfile(db).currency;
  const conns = new Map(
    db
      .select()
      .from(bankConnections)
      .all()
      .map((c) => [c.sourceId, c] as const),
  );
  type Entry = { tx: Tx; currency: string; minor: number };
  // Grouped by currency and size, so only plausible pairs are compared.
  const groups = new Map<string, Entry[]>();
  for (const tx of unmatchedTransactions(db)) {
    if (!tx.bankConnectionSourceId || !conns.has(tx.bankConnectionSourceId)) continue;
    const currency = (
      tx.currencyCode ||
      conns.get(tx.bankConnectionSourceId)?.currencyCode ||
      base
    ).toUpperCase();
    const minor = parseMinor(tx.amount ?? 0, currencyDecimals(currency));
    if (!minor) continue;
    const key = `${currency}|${Math.abs(minor)}`;
    const list = groups.get(key) ?? [];
    list.push({ tx, currency, minor });
    groups.set(key, list);
  }
  const pairs: Array<{ out: Tx; in: Tx; gap: number }> = [];
  for (const list of groups.values()) {
    const outs = list.filter((e) => e.minor > 0);
    const ins = list.filter((e) => e.minor < 0);
    for (const o of outs)
      for (const i of ins) {
        if (o.tx.bankConnectionSourceId === i.tx.bankConnectionSourceId) continue;
        const gap = days(o.tx.date!, i.tx.date!);
        if (gap <= TRANSFER_WINDOW_DAYS) pairs.push({ out: o.tx, in: i.tx, gap });
      }
  }
  pairs.sort((a, b) => a.gap - b.gap || a.out.sourceId.localeCompare(b.out.sourceId));
  const used = new Set<string>();
  const out: TransferSuggestion[] = [];
  for (const p of pairs) {
    if (used.has(p.out.sourceId) || used.has(p.in.sourceId)) continue;
    used.add(p.out.sourceId);
    used.add(p.in.sourceId);
    const side = (tx: Tx, other: Tx, direction: "to" | "from"): TransferSuggestion => ({
      transactionSourceId: tx.sourceId,
      counterpartSourceId: other.sourceId,
      counterpartConnectionSourceId: other.bankConnectionSourceId!,
      counterpartAccount: accountLabel(conns.get(other.bankConnectionSourceId!)!),
      direction,
      counterpartDate: other.date,
    });
    out.push(side(p.out, p.in, "to"), side(p.in, p.out, "from"));
  }
  return out;
}

/**
 * Records a transfer between two of your accounts: both transactions are marked as a transfer, each
 * pointing at the other. They must be in different accounts, in the same currency, for equal and
 * opposite amounts. An expense created automatically from either side is removed, as any other match
 * does (it would count the money twice).
 */
export function recordTransfer(
  db: DatabaseClient,
  txSourceId: string,
  counterpartSourceId: string,
) {
  return inTransaction(db, () => {
    const get = (id: string) => {
      const tx = db.select().from(bankTransactions).where(eq(bankTransactions.sourceId, id)).get();
      if (!tx) throw fail(404, `Bank transaction '${id}' not found`);
      return tx;
    };
    const a = get(txSourceId);
    const b = get(counterpartSourceId);
    if (a.sourceId === b.sourceId) throw fail(400, "A transfer needs two different transactions");
    if (!a.bankConnectionSourceId || a.bankConnectionSourceId === b.bankConnectionSourceId)
      throw fail(400, "A transfer is between two different accounts");
    const base = getBusinessProfile(db).currency;
    const currencyOf = (tx: Tx) => (tx.currencyCode || base).toUpperCase();
    if (currencyOf(a) !== currencyOf(b))
      throw fail(400, `The transactions are in ${currencyOf(a)} and ${currencyOf(b)}`);
    const decimals = currencyDecimals(currencyOf(a));
    const minorA = parseMinor(a.amount ?? 0, decimals);
    if (!minorA || minorA + parseMinor(b.amount ?? 0, decimals) !== 0)
      throw fail(400, "A transfer's two sides must be equal and opposite amounts");

    matchBankTransaction(db, a.sourceId, { type: "transfer" });
    matchBankTransaction(db, b.sourceId, { type: "transfer" });
    for (const [id, other] of [
      [a.sourceId, b.sourceId],
      [b.sourceId, a.sourceId],
    ] as const)
      db.update(bankTransactionMatches)
        .set({ matchSourceId: other })
        .where(eq(bankTransactionMatches.bankTransactionSourceId, id))
        .run();
    return { transactionSourceId: a.sourceId, counterpartSourceId: b.sourceId };
  });
}

/** The other side of a transfer recorded with recordTransfer, or null. */
export function transferCounterpart(db: DatabaseClient, txSourceId: string): string | null {
  const row = db
    .select({ other: bankTransactionMatches.matchSourceId })
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.bankTransactionSourceId, txSourceId),
        eq(bankTransactionMatches.matchType, "transfer"),
      ),
    )
    .get();
  if (!row?.other) return null;
  // Only while the other side still points back (it may have been matched to something else since).
  const back = db
    .select({ other: bankTransactionMatches.matchSourceId })
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.bankTransactionSourceId, row.other),
        eq(bankTransactionMatches.matchType, "transfer"),
      ),
    )
    .get();
  return back?.other === txSourceId ? row.other : null;
}

/** Unmatches a transaction, and the other side too when it was recorded as a transfer pair. */
export function unmatchWithTransferPair(db: DatabaseClient, txSourceId: string) {
  return inTransaction(db, () => {
    const other = transferCounterpart(db, txSourceId);
    const result = unmatchBankTransaction(db, txSourceId);
    if (other) unmatchBankTransaction(db, other);
    return { ...result, counterpartSourceId: other };
  });
}

export type TransferCandidate = {
  type: "transfer";
  /** The other side's bank transaction (POST …/transfer { counterpartSourceId }). */
  sourceId: string;
  date: string;
  /** "Transfer to Savings · First Platypus Bank •••• 1234" */
  label: string;
  amount: string;
  counterpartConnectionSourceId: string;
  /** True for the pair suggestTransfers would pick (listed first). */
  suggested: boolean;
};

/**
 * The other side of a transfer, for Reconcile's match dialog (#339): every unmatched transaction in
 * another of your accounts, same currency, equal and opposite amount, dated at most
 * TRANSFER_WINDOW_DAYS apart. Not only the best pair: the pair Banking suggests comes first, then
 * the rest by closest date. Matching one records both sides (recordTransfer).
 */
export function transferCandidates(db: DatabaseClient, txSourceId: string): TransferCandidate[] {
  const tx = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, txSourceId))
    .get();
  if (!tx?.date || !tx.bankConnectionSourceId) return [];
  const base = getBusinessProfile(db).currency;
  const conns = new Map(
    db
      .select()
      .from(bankConnections)
      .all()
      .map((c) => [c.sourceId, c] as const),
  );
  const currencyOf = (t: Tx) =>
    (
      t.currencyCode ||
      conns.get(t.bankConnectionSourceId ?? "")?.currencyCode ||
      base
    ).toUpperCase();
  const currency = currencyOf(tx);
  const decimals = currencyDecimals(currency);
  const minor = parseMinor(tx.amount ?? 0, decimals);
  if (!minor) return [];
  const best = suggestTransfers(db).find((s) => s.transactionSourceId === tx.sourceId);
  const direction = minor > 0 ? "to" : "from";
  return unmatchedTransactions(db)
    .filter(
      (other) =>
        other.sourceId !== tx.sourceId &&
        other.bankConnectionSourceId &&
        other.bankConnectionSourceId !== tx.bankConnectionSourceId &&
        conns.has(other.bankConnectionSourceId) &&
        currencyOf(other) === currency &&
        parseMinor(other.amount ?? 0, decimals) === -minor &&
        days(tx.date!, other.date!) <= TRANSFER_WINDOW_DAYS,
    )
    .map((other) => ({
      other,
      gap: days(tx.date!, other.date!),
      suggested: best?.counterpartSourceId === other.sourceId,
    }))
    .sort(
      (a, b) =>
        Number(b.suggested) - Number(a.suggested) ||
        a.gap - b.gap ||
        a.other.sourceId.localeCompare(b.other.sourceId),
    )
    .map(({ other, suggested }) => ({
      type: "transfer" as const,
      sourceId: other.sourceId,
      date: (other.date ?? "").slice(0, 10),
      label: `Transfer ${direction} ${accountLabel(conns.get(other.bankConnectionSourceId!)!)}`,
      amount: formatMinor(Math.abs(minor), decimals),
      counterpartConnectionSourceId: other.bankConnectionSourceId!,
      suggested,
    }));
}
