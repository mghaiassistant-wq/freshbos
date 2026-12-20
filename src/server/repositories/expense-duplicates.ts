/**
 * Duplicate expenses in the books (#301): the server side of src/shared/expense-duplicates.ts.
 *
 * - `findExpenseDuplicates`: the saved expenses (and receipts waiting for review) an expense about
 *   to be saved looks like. Used by the check before saving, emailed receipt drafts and bank feeds.
 * - `expenseDuplicateGroups`: every group of look-alike expenses, for the Expenses page and the
 *   MCP find_duplicate_expenses tool.
 *
 * Queries take a fixed number of parameters (src/db/sql-lists.ts: Durable Object SQLite allows 100).
 */
import { and, eq, gte, isNull, lte } from "drizzle-orm";
import { fromThousandths, toThousandths } from "../../shared/money";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { expenses } from "../../db/schema";
import { toMinor as toMinorAt } from "../../shared/business";

/** Amounts are compared in thousandths: exact for cents and for KWD's fils (#460). */
const toMinor = (v: number | string | null | undefined): number => toMinorAt(v, 3);
import {
  findDuplicateGroups,
  findDuplicatesOf,
  MAX_DUPLICATE_DAYS,
  normalizeSensitivity,
} from "../../shared/expense-duplicates";
import type {
  DuplicateCandidate,
  DuplicateGroup,
  DuplicateMatch,
  DuplicateSensitivity,
} from "../../shared/expense-duplicates";
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import { readSettings } from "../settings-store";
import { transactionsMatchedTo } from "./bank-match-records";
import { loadReportBusinessInfo } from "./business-info";

/** SQL limiting rows to the member's own (record-scope.ts), or null for everything. */
export type ScopeSql = { clause: string; params: unknown[] } | null;

type Row = {
  source_id: string;
  date: string | null;
  amount: string | number | null;
  currency_code: string | null;
  vendor: string | null;
  transaction_source_id: string | null;
  bank_matched: number | null;
  hashes: string | null;
};

/** Settings → Expenses → duplicate detection, and the "Keep all" groups already reviewed. */
export function duplicateSettings(db: DatabaseClient): {
  sensitivity: DuplicateSensitivity;
  ignoredGroups: Set<string>;
} {
  const all = readSettings(db) as Record<string, unknown>;
  const section = (all.expenseDuplicates ?? {}) as Record<string, unknown>;
  return {
    sensitivity: normalizeSensitivity(section.sensitivity),
    ignoredGroups: new Set(
      Array.isArray(section.ignoredGroups) ? section.ignoredGroups.map(String) : [],
    ),
  };
}

function addDays(date: string, days: number): string {
  const t = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(t)) return date;
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
}

function hashesOf(text: string | null): string[] {
  return text ? text.split(",").filter(Boolean) : [];
}

/** SHA-256 of a stored file, or null. */
export function fileHash(sqlite: SqliteDatabase, fileSourceId: string | null | undefined) {
  if (!fileSourceId) return null;
  const row = sqlite.prepare("SELECT sha256 FROM files WHERE source_id = ?").get(fileSourceId) as
    | { sha256: string | null }
    | undefined;
  return row?.sha256 || null;
}

/** Whether expense `e` is matched to a bank transaction, on its own or as one of several records. */
const BANK_MATCHED_SQL = `(EXISTS (SELECT 1 FROM bank_transactions bt WHERE bt.matched_expense_source_id = e.source_id)
         OR EXISTS (SELECT 1 FROM bank_transaction_match_records r
           WHERE r.match_type = 'expense' AND r.match_source_id = e.source_id))`;

const EXPENSE_HASHES_SQL = `(SELECT group_concat(f.sha256) FROM expense_attachments ea
  JOIN files f ON f.source_id = ea.file_source_id
  WHERE ea.expense_source_id = e.source_id AND f.sha256 IS NOT NULL)`;

/** What the duplicate check shows about a look-alike: enough to name it and open it. */
export type DuplicateHit = DuplicateMatch & {
  kind: "expense" | "draft";
  date: string | null;
  amount: string;
  currencyCode: string;
  vendor: string | null;
  /** Made from a bank transaction (not entered by hand). */
  fromBank: boolean;
  /** Already matched to a bank transaction. */
  bankMatched: boolean;
};

/**
 * The saved expenses, and emailed receipts waiting for review, that `candidate` looks like a
 * duplicate of (best first). `candidate.receiptHashes` finds the same receipt file whatever the
 * amounts say.
 */
export function findExpenseDuplicates(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  candidate: DuplicateCandidate,
  opts: {
    scope?: ScopeSql;
    draftScope?: ScopeSql;
    excludeSourceId?: string | null;
    excludeDraftSourceId?: string | null;
    sensitivity?: DuplicateSensitivity;
    /** Only expenses entered by hand and not matched to a bank line (what a bank line can match). */
    onlyUnmatchedManual?: boolean;
  } = {},
): DuplicateHit[] {
  const sensitivity = opts.sensitivity ?? duplicateSettings(deps.db).sensitivity;
  if (sensitivity === "off") return [];
  const base = loadReportBusinessInfo(deps.db).baseCurrency;
  const hash = candidate.receiptHashes?.find(Boolean) ?? "";
  const date = candidate.date?.slice(0, 10) ?? "";
  const from = date ? addDays(date, -MAX_DUPLICATE_DAYS) : "";
  const to = date ? addDays(date, MAX_DUPLICATE_DAYS) : "";
  const scope = opts.scope ?? null;
  const rows = deps.sqlite
    .prepare(
      `SELECT e.source_id, e.date, e.amount, COALESCE(e.currency_code, ?) AS currency_code, e.vendor,
         e.transaction_source_id,
         ${BANK_MATCHED_SQL} AS bank_matched,
         ${EXPENSE_HASHES_SQL} AS hashes
       FROM expenses e
       WHERE COALESCE(e.visibility_state, 0) = 0
         AND (
           (? <> '' AND UPPER(COALESCE(e.currency_code, ?)) = ? AND e.date >= ? AND e.date <= ?)
           OR (? <> '' AND EXISTS (SELECT 1 FROM expense_attachments ea JOIN files f ON f.source_id = ea.file_source_id
                 WHERE ea.expense_source_id = e.source_id AND f.sha256 = ?))
         )
         ${scope ? `AND ${scope.clause}` : ""}`,
    )
    .all(
      base,
      date,
      base,
      candidate.currency.toUpperCase(),
      from,
      to,
      hash,
      hash,
      ...(scope?.params ?? []),
    ) as Row[];

  const byId = new Map<string, DuplicateHit>();
  const pool: DuplicateCandidate[] = [];
  for (const r of rows) {
    if (r.source_id === opts.excludeSourceId) continue;
    const fromBank = Boolean(r.transaction_source_id);
    const bankMatched = Boolean(r.bank_matched);
    if (opts.onlyUnmatchedManual && (fromBank || bankMatched)) continue;
    const currencyCode = String(r.currency_code ?? base).toUpperCase();
    pool.push({
      sourceId: r.source_id,
      date: r.date,
      amountMinor: toMinor(r.amount ?? 0),
      currency: currencyCode,
      vendor: r.vendor,
      receiptHashes: hashesOf(r.hashes),
    });
    byId.set(r.source_id, {
      sourceId: r.source_id,
      score: 0,
      reasons: [],
      kind: "expense",
      date: r.date,
      amount: fromThousandths(toThousandths(r.amount ?? 0)),
      currencyCode,
      vendor: r.vendor,
      fromBank,
      bankMatched,
    });
  }

  // Receipts emailed in and waiting for review: the same receipt sent twice, or already entered.
  if (!opts.onlyUnmatchedManual)
    loadDraftPool(
      deps.sqlite,
      base,
      opts.draftScope ?? null,
      opts.excludeDraftSourceId,
      pool,
      byId,
    );

  return findDuplicatesOf({ ...candidate, sourceId: undefined }, pool, sensitivity).map((m) => ({
    ...byId.get(m.sourceId)!,
    score: m.score,
    reasons: m.reasons,
  }));
}

/** Receipts emailed in and waiting for review, added to `pool` (as `draft:<id>`) and `byId`. */
function loadDraftPool(
  sqlite: SqliteDatabase,
  base: string,
  draftScope: ScopeSql,
  excludeDraftSourceId: string | null | undefined,
  pool: DuplicateCandidate[],
  byId: Map<string, DuplicateHit>,
) {
  const drafts = sqlite
    .prepare(
      `SELECT d.source_id, d.fields_json, f.sha256
       FROM expense_drafts d LEFT JOIN files f ON f.source_id = d.file_source_id
       ${draftScope ? `WHERE ${draftScope.clause}` : ""}`,
    )
    .all(...(draftScope?.params ?? [])) as Array<{
    source_id: string;
    fields_json: string;
    sha256: string | null;
  }>;
  for (const d of drafts) {
    if (d.source_id === excludeDraftSourceId) continue;
    let fields: Record<string, unknown> = {};
    try {
      fields = JSON.parse(d.fields_json) as Record<string, unknown>;
    } catch {
      // A draft we can't read is just not compared.
    }
    const currencyCode = String(fields.currencyCode ?? base).toUpperCase();
    const id = `draft:${d.source_id}`;
    const date = typeof fields.date === "string" ? fields.date : null;
    const vendor = typeof fields.vendor === "string" ? fields.vendor : null;
    pool.push({
      sourceId: id,
      date,
      amountMinor: toMinor(Number(fields.amount ?? 0)),
      currency: currencyCode,
      vendor,
      receiptHashes: d.sha256 ? [d.sha256] : [],
    });
    byId.set(id, {
      sourceId: d.source_id,
      score: 0,
      reasons: [],
      kind: "draft",
      date,
      amount: fromThousandths(toThousandths(Number(fields.amount ?? 0))),
      currencyCode,
      vendor,
      fromBank: false,
      bankMatched: false,
    });
  }
}

/** One row of an import (a CSV file) as the batch duplicate check sees it. */
export type ImportRowCandidate = {
  date: string | null;
  amountMinor: number;
  currency: string;
  vendor: string | null;
};

/**
 * The duplicate check for a whole import (#338): for each row, the saved expenses and receipts
 * waiting for review it looks like (best first, at most `limit`). One query for every row, with a
 * fixed number of parameters whatever the number of rows (the dates and currencies go in as JSON
 * lists, src/db/sql-lists.ts).
 */
export function findImportDuplicates(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  rows: ImportRowCandidate[],
  opts: {
    scope?: ScopeSql;
    draftScope?: ScopeSql;
    sensitivity?: DuplicateSensitivity;
    limit?: number;
  } = {},
): DuplicateHit[][] {
  const sensitivity = opts.sensitivity ?? duplicateSettings(deps.db).sensitivity;
  if (sensitivity === "off" || rows.length === 0) return rows.map(() => []);
  const base = loadReportBusinessInfo(deps.db).baseCurrency;
  const dates = [
    ...new Set(rows.map((r) => r.date?.slice(0, 10) ?? "").filter((d) => DATE_RE.test(d))),
  ];
  const currencies = [...new Set(rows.map((r) => (r.currency || base).toUpperCase()))];
  if (dates.length === 0) return rows.map(() => []);
  const scope = opts.scope ?? null;
  const found = deps.sqlite
    .prepare(
      `SELECT e.source_id, e.date, e.amount, COALESCE(e.currency_code, ?) AS currency_code, e.vendor,
         e.transaction_source_id,
         ${BANK_MATCHED_SQL} AS bank_matched,
         NULL AS hashes
       FROM expenses e
       WHERE COALESCE(e.visibility_state, 0) = 0
         AND UPPER(COALESCE(e.currency_code, ?)) IN ${JSON_LIST_SQL}
         AND EXISTS (SELECT 1 FROM json_each(?) j
           WHERE substr(e.date, 1, 10) BETWEEN date(j.value, '-${MAX_DUPLICATE_DAYS} days')
             AND date(j.value, '+${MAX_DUPLICATE_DAYS} days'))
         ${scope ? `AND ${scope.clause}` : ""}`,
    )
    .all(
      base,
      base,
      jsonListParam(currencies),
      jsonListParam(dates),
      ...(scope?.params ?? []),
    ) as Row[];

  const byId = new Map<string, DuplicateHit>();
  const pool: DuplicateCandidate[] = [];
  for (const r of found) {
    const currencyCode = String(r.currency_code ?? base).toUpperCase();
    pool.push({
      sourceId: r.source_id,
      date: r.date,
      amountMinor: toMinor(r.amount ?? 0),
      currency: currencyCode,
      vendor: r.vendor,
    });
    byId.set(r.source_id, {
      sourceId: r.source_id,
      score: 0,
      reasons: [],
      kind: "expense",
      date: r.date,
      amount: fromThousandths(toThousandths(r.amount ?? 0)),
      currencyCode,
      vendor: r.vendor,
      fromBank: Boolean(r.transaction_source_id),
      bankMatched: Boolean(r.bank_matched),
    });
  }
  loadDraftPool(deps.sqlite, base, opts.draftScope ?? null, null, pool, byId);

  // Compare each row only with what costs the same, in the same currency.
  const buckets = new Map<string, DuplicateCandidate[]>();
  for (const p of pool) {
    const key = `${p.currency.toUpperCase()}|${p.amountMinor}`;
    const list = buckets.get(key) ?? [];
    list.push(p);
    buckets.set(key, list);
  }
  const limit = opts.limit ?? 3;
  return rows.map((row) => {
    const currency = (row.currency || base).toUpperCase();
    const bucket = buckets.get(`${currency}|${row.amountMinor}`);
    if (!bucket) return [];
    return findDuplicatesOf({ ...row, currency }, bucket, sensitivity)
      .slice(0, limit)
      .map((m) => ({ ...byId.get(m.sourceId)!, score: m.score, reasons: m.reasons }));
  });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Every group of look-alike active expenses at the business's sensitivity, leaving out groups the
 * owner already reviewed ("Keep all").
 */
export function expenseDuplicateGroups(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  opts: { scope?: ScopeSql; sensitivity?: DuplicateSensitivity; includeReviewed?: boolean } = {},
): Array<DuplicateGroup & { expenses: Array<Record<string, unknown>> }> {
  const settings = duplicateSettings(deps.db);
  const sensitivity = opts.sensitivity ?? settings.sensitivity;
  const base = loadReportBusinessInfo(deps.db).baseCurrency;
  const scope = opts.scope ?? null;
  const rows = deps.sqlite
    .prepare(
      `SELECT e.*, c.category AS category_name, ${EXPENSE_HASHES_SQL} AS receipt_hashes
       FROM expenses e
       LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
       WHERE COALESCE(e.visibility_state, 0) = 0${scope ? ` AND ${scope.clause}` : ""}
       ORDER BY e.date DESC, e.updated_at DESC`,
    )
    .all(...(scope?.params ?? [])) as Array<Record<string, unknown>>;
  const byId = new Map(rows.map((r) => [String(r.source_id), r]));
  const groups = findDuplicateGroups(
    rows.map((r) => ({
      sourceId: String(r.source_id),
      date: (r.date as string | null) ?? null,
      amountMinor: toMinor(Number(r.amount ?? 0)),
      currency: String(r.currency_code ?? base).toUpperCase(),
      vendor: (r.vendor as string | null) ?? null,
      receiptHashes: hashesOf(r.receipt_hashes as string | null),
    })),
    sensitivity,
  );
  return groups
    .filter((g) => opts.includeReviewed || !settings.ignoredGroups.has(g.signature))
    .map((g) => ({
      ...g,
      expenses: g.sourceIds
        .map((id) => byId.get(id)!)
        .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? ""))),
    }));
}

/**
 * A bank charge about to become an expense: the expense entered by hand (not made from a bank line,
 * not matched to one yet) that is very likely the same spending, or null. The line is then held for
 * review with a Match suggestion instead of booking the money twice (#301).
 */
export function lookalikeManualExpense(
  db: DatabaseClient,
  tx: { date: string | null; amount: number; currencyCode: string; merchant: string | null },
): (DuplicateMatch & { vendor: string | null; date: string | null; amount: string }) | null {
  const { sensitivity } = duplicateSettings(db);
  if (sensitivity === "off" || !tx.date || !(tx.amount > 0)) return null;
  const base = loadReportBusinessInfo(db).baseCurrency;
  const from = addDays(tx.date, -MAX_DUPLICATE_DAYS);
  const to = addDays(tx.date, MAX_DUPLICATE_DAYS);
  const amountMinor = toMinor(tx.amount);
  const currency = (tx.currencyCode || base).toUpperCase();
  const rows = db
    .select({
      sourceId: expenses.sourceId,
      date: expenses.date,
      amount: expenses.amount,
      currencyCode: expenses.currencyCode,
      vendor: expenses.vendor,
      visibilityState: expenses.visibilityState,
    })
    .from(expenses)
    .where(
      and(gte(expenses.date, from), lte(expenses.date, to), isNull(expenses.transactionSourceId)),
    )
    .all()
    .filter(
      (e) =>
        (e.visibilityState ?? 0) === 0 &&
        toMinor(e.amount ?? 0) === amountMinor &&
        (e.currencyCode || base).toUpperCase() === currency &&
        transactionsMatchedTo(db, "expense", e.sourceId).length === 0,
    );
  const [best] = findDuplicatesOf(
    { date: tx.date, amountMinor, currency, vendor: tx.merchant },
    rows.map((e) => ({
      sourceId: e.sourceId,
      date: e.date,
      amountMinor: toMinor(e.amount ?? 0),
      currency: (e.currencyCode || base).toUpperCase(),
      vendor: e.vendor,
    })),
    sensitivity,
  );
  if (!best) return null;
  const row = rows.find((e) => e.sourceId === best.sourceId)!;
  return {
    ...best,
    vendor: row.vendor,
    date: row.date,
    amount: fromThousandths(toThousandths(row.amount ?? 0)),
  };
}
