/**
 * Writing FreshBooks records into the database. Shared by the CLI import (src/scripts/import-snapshot.ts)
 * and the in-app import job (src/server/freshbooks/import-job.ts), so both produce the same rows.
 * Runtime-agnostic: no Node APIs, only the synchronous SQLite handle.
 *
 * Re-imports are idempotent: every write is an upsert keyed on the FreshBooks source id. Records
 * created in Freshbos (source ids starting with "local-") are never touched.
 */
import { foldSeededExpenseCategory } from "./expenses";
import { journalEntryDate } from "./journal-and-team";
import { importDomainRecord, normalizeEstimateStatus, normalizeInvoiceStatus } from "./index";
import { decodeJwtPayload, isRecord, money, numberOrNull, sourceId, stringOrNull } from "./context";
import type { ImportContext, ImportIdentity, JsonRecord } from "./context";
import type { SqliteDatabase } from "../db/d1-adapter";
import { countryToCode } from "../shared/countries";
import { lockedPostingsFingerprint } from "../server/repositories/reports";

/**
 * - merge (default): add records that are new in FreshBooks; previously imported records are left
 *   alone, so edits made in Freshbos are kept.
 * - refresh: overwrite previously imported records with the FreshBooks copy.
 * Records created in Freshbos are never touched in either mode.
 */
export type ImportMode = "merge" | "refresh";

/** Endpoints whose rows live only in their own normalized tables (not in generic_resources). */
const NORMALIZED_ONLY = new Set(["clients", "invoices", "estimates", "payments", "expenses"]);

/**
 * Normalized tables where Freshbos itself also creates records, with numeric source ids (max + 1).
 * A FreshBooks record can then carry the same id as a record made in Freshbos.
 */
const LOCALLY_CREATED_TABLES: Record<string, string> = {
  clients: "clients",
  invoices: "invoices",
  estimates: "estimates",
  payments: "payments",
  expenses: "expenses",
  expenseCategories: "expense_categories",
  items: "items",
  taxes: "taxes",
  projects: "projects",
  services: "services",
  tasks: "tasks",
  timeEntries: "time_entries",
  creditNotes: "credit_notes",
  otherIncomes: "other_incomes",
  billVendors: "bill_vendors",
  bills: "bills",
  billPayments: "bill_payments",
};

/**
 * - imported: written to the database.
 * - skipped: imported before and left alone (merge mode).
 * - conflicts: NOT imported because a record created in Freshbos already uses that id. Importing
 *   it would overwrite the local record, so it is reported instead.
 * - locked: NOT imported because it would add or change a posting dated on or before the lock date
 *   (Settings → Accounting → Lock Date), like any other change to a closed period (#211).
 * - failed: NOT imported because writing it failed; the message says why. The rest of the batch
 *   is still imported.
 */
export type BatchResult = {
  imported: number;
  skipped: number;
  conflicts: string[];
  locked?: string[];
  failed?: Array<{ id: string; message: string }>;
};

/**
 * The date that puts each FreshBooks transaction in a period, and the fields that decide its
 * posting. A refresh may still update a locked record's status or balance (a later payment), but
 * not what it posts.
 */
const TRANSACTION_POSTING: Record<string, { date: (raw: JsonRecord) => unknown; keys: string[] }> =
  {
    invoices: {
      date: (r) => r.create_date ?? r.date,
      keys: ["create_date", "amount", "currency_code", "customerid", "discount_value", "vis_state"],
    },
    payments: {
      date: (r) => r.date,
      keys: ["date", "amount", "invoiceid", "from_credit", "creditid", "vis_state"],
    },
    expenses: {
      date: (r) => r.date,
      keys: ["date", "amount", "categoryid", "taxAmount1", "taxAmount2", "vis_state"],
    },
    otherIncomes: { date: (r) => r.date, keys: ["date", "amount", "taxes", "vis_state"] },
    otherIncome: { date: (r) => r.date, keys: ["date", "amount", "taxes", "vis_state"] },
    creditNotes: {
      date: (r) => r.create_date ?? r.date,
      keys: ["create_date", "amount", "credit_type", "vis_state"],
    },
    bills: {
      date: (r) => r.issue_date ?? r.date,
      keys: ["issue_date", "total_amount", "amount", "vis_state"],
    },
    billPayments: {
      date: (r) => r.paid_date ?? r.date,
      keys: ["paid_date", "date", "amount", "billid", "vis_state"],
    },
    manualJournalEntries: {
      date: (r) => journalEntryDate(r.userEnteredDate),
      keys: ["userEnteredDate", "details", "vis_state"],
    },
  };

/** Line fields that decide a posting (amounts and taxes), for documents with lines. */
const LINE_POSTING_KEYS = [
  "amount",
  "qty",
  "taxName1",
  "taxAmount1",
  "taxName2",
  "taxAmount2",
  "compounded_tax",
  "categoryid",
  "tax_amount1",
  "tax_amount2",
  "total_amount",
];

function postingFingerprint(endpointId: string, raw: JsonRecord): string {
  const spec = TRANSACTION_POSTING[endpointId];
  if (!spec) return "";
  const pick = (obj: JsonRecord, keys: string[]) =>
    keys.map((k) => JSON.stringify(obj[k] ?? null)).join("|");
  const lines = (Array.isArray(raw.lines) ? raw.lines : [])
    .filter(isRecord)
    .map((l) => pick(l, LINE_POSTING_KEYS));
  return `${pick(raw, spec.keys)}#${lines.join(";")}`;
}

/**
 * The lock date (YYYY-MM-DD) from Settings → Accounting, or null. Read from the stored settings
 * the same way src/server/repositories/lock-date.ts does, without the server's database client.
 */
export function importLockDate(sqlite: SqliteDatabase): string | null {
  const row = sqlite.prepare("SELECT raw_json AS raw FROM business_settings LIMIT 1").get() as
    | { raw: string | null }
    | undefined;
  let parsed: unknown = null;
  try {
    parsed = row?.raw ? JSON.parse(row.raw) : null;
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const sections = isRecord(parsed.settings) ? parsed.settings : parsed;
  const accounting = isRecord(sections.accounting) ? sections.accounting : null;
  const value = String(accounting?.financialLockDate ?? "")
    .trim()
    .slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * Imports one batch of raw records of an endpoint in a single transaction: the raw JSON in
 * `source_records`, the normalized rows (importDomainRecord), and the summary rows. When the
 * batch fails, each record is retried on its own so one bad record doesn't stop the rest; the
 * ones that still fail are reported in `failed`.
 */
export function importRecordBatch(
  ctx: ImportContext,
  options: { exportId: string; mode: ImportMode },
  endpointId: string,
  records: unknown[],
): BatchResult {
  const { sqlite } = ctx;
  // Report snapshots are read-only data from FreshBooks, so they are always refreshed.
  const skipExisting = options.mode === "merge" && !endpointId.startsWith("report:");
  const previous = sqlite.prepare(
    "SELECT raw_json AS raw, export_id AS exportId FROM source_records WHERE endpoint_id = ? AND source_id = ? LIMIT 1",
  );
  const localTable = LOCALLY_CREATED_TABLES[endpointId];
  // A row with this id that no import wrote: a record created in Freshbos.
  const locallyCreated = localTable
    ? sqlite.prepare(`SELECT 1 FROM "${localTable}" WHERE source_id = ? LIMIT 1`)
    : null;
  const posting = TRANSACTION_POSTING[endpointId];
  const guarded = Boolean(posting) || endpointId === "journalEntryDetails";
  const lockDate = guarded ? importLockDate(sqlite) : null;
  // The books on or before the lock date (closedBooksReader). The FreshBooks-side check below
  // misses changes made here (a corrected amount, a moved date), which a re-import would undo, so
  // every write is also checked against the closed period itself.
  const closedBooks = closedBooksReader(ctx, lockDate);
  const isLocked = (date: unknown) => {
    const d = stringOrNull(date)?.slice(0, 10);
    return Boolean(lockDate && d && d <= lockDate);
  };

  const importOne = (raw: unknown, result: BatchResult) => {
    if (!isRecord(raw)) return;
    const id = sourceId(raw);
    const prev = previous.get(endpointId, id) as
      | { raw: string | null; exportId: string | null }
      | undefined;
    const wasImported = Boolean(prev);
    if (skipExisting && wasImported) {
      // Written earlier in this same run (an expense brings its category along): imported now,
      // not "already imported" before (R5: a first import said 5 were left unchanged).
      if (prev?.exportId === options.exportId) result.imported += 1;
      else result.skipped += 1;
      return;
    }
    // Starter categories a fresh install seeded are not "records created in Freshbos".
    if (endpointId === "expenseCategories" && !wasImported) foldSeededExpenseCategory(ctx, raw);
    if (!wasImported && locallyCreated?.get(id)) {
      result.conflicts.push(id);
      return;
    }
    if (posting && lockDate) {
      let before: JsonRecord | null = null;
      try {
        const parsed: unknown = prev?.raw ? JSON.parse(prev.raw) : null;
        before = isRecord(parsed) ? parsed : null;
      } catch {
        before = null;
      }
      const changesPosting =
        !before || postingFingerprint(endpointId, before) !== postingFingerprint(endpointId, raw);
      if (
        changesPosting &&
        (isLocked(posting.date(raw)) || (before !== null && isLocked(posting.date(before))))
      ) {
        (result.locked ??= []).push(id);
        return;
      }
    }
    const meta = { exportId: options.exportId, importedAt: ctx.importedAt };
    upsertSourceRecord(sqlite, meta, endpointId, raw);
    importDomainRecord(ctx, endpointId, raw);
    // importExpense also writes the expense's category. Record it as imported, or the later
    // expenseCategories step finds the row without a source record and reports it as a conflict.
    if (endpointId === "expenses" && isRecord(raw.category))
      upsertSourceRecord(sqlite, meta, "expenseCategories", raw.category);
    upsertBusinessResource(sqlite, endpointId, raw);
    if (!NORMALIZED_ONLY.has(endpointId)) upsertGeneric(sqlite, endpointId, raw);
    result.imported += 1;
  };

  const empty = (): BatchResult => ({ imported: 0, skipped: 0, conflicts: [] });
  try {
    const result = empty();
    sqlite.transaction((batch: unknown[]) => {
      const before = closedBooks?.();
      for (const raw of batch) importOne(raw, result);
      if (closedBooks && closedBooks() !== before) throw new ClosedPeriodChanged();
    })(records);
    return result;
  } catch {
    // One record broke the batch, or changed the closed period (rolled back as a whole): import
    // them one at a time instead, and keep out the ones that change the books before the lock date.
    const result = empty();
    const before = closedBooks?.();
    for (const raw of records) {
      const id = isRecord(raw) ? sourceId(raw) : "?";
      const one = empty();
      try {
        sqlite.transaction(() => {
          importOne(raw, one);
          if (closedBooks && closedBooks() !== before) throw new ClosedPeriodChanged();
        })();
        mergeBatchResult(result, one);
      } catch (error) {
        if (error instanceof ClosedPeriodChanged) {
          (result.locked ??= []).push(id);
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        (result.failed ??= []).push({ id, message: message.split("\n")[0]!.slice(0, 200) });
      }
    }
    return result;
  }
}

/**
 * Reads the books on or before the lock date as a comparable string, or null when there is no lock
 * date or no database client to read them with. Shared by the in-app import (the Durable Object)
 * and the command-line importer (src/scripts/import-snapshot.ts), so both roll back a write that
 * changes the closed period (#211, #472).
 */
function closedBooksReader(ctx: ImportContext, lockDate: string | null): (() => string) | null {
  const { db } = ctx;
  if (!lockDate || !db) return null;
  return () => lockedPostingsFingerprint(db, lockDate);
}

/** Thrown inside an import transaction to roll back a write that changed the closed period. */
class ClosedPeriodChanged extends Error {
  constructor() {
    super("The write changes the books on or before the lock date.");
    this.name = "ClosedPeriodChanged";
  }
}

function mergeBatchResult(into: BatchResult, from: BatchResult) {
  into.imported += from.imported;
  into.skipped += from.skipped;
  into.conflicts.push(...from.conflicts);
  if (from.locked?.length) (into.locked ??= []).push(...from.locked);
  if (from.failed?.length) (into.failed ??= []).push(...from.failed);
}

/**
 * Transactions a re-run checks for deletions in FreshBooks (#389). FreshBooks' lists return active
 * and archived records only; deleted ones need `search[vis_state]=1`
 * (https://www.freshbooks.com/api/active_deleted).
 */
export const DELETION_ENDPOINTS = [
  "invoices",
  "payments",
  "expenses",
  "creditNotes",
  "otherIncomes",
  "bills",
  "billPayments",
] as const;

/** What a page of deleted FreshBooks records did in Freshbos. */
export type DeletedBatchResult = {
  /** Marked deleted here: the FreshBooks copies, for follow-up (balances). */
  deleted: JsonRecord[];
  /** Kept: dated on or before the lock date. */
  locked: string[];
  /** Kept: used by a record made in Freshbos (a payment, a credit applied, a bank match). */
  inUse: Array<{ id: string; why: string }>;
  /** Never imported, or already deleted here. */
  ignored: number;
};

/** Bank match types that point at each kind of transaction. */
const BANK_MATCH_TYPE: Record<string, string> = {
  payments: "payment",
  expenses: "expense",
  otherIncomes: "other_income",
  billPayments: "bill_payment",
};

/**
 * Whether any record of `endpointId` imported before this run might have been deleted since: one
 * this run didn't write (in refresh mode every record still in FreshBooks is rewritten; in merge
 * mode skipped ones keep their older export id). False on a first import, so it costs no calls.
 */
export function hasEarlierImports(
  sqlite: SqliteDatabase,
  endpointId: string,
  exportId: string,
): boolean {
  return Boolean(
    sqlite
      .prepare("SELECT 1 FROM source_records WHERE endpoint_id = ? AND export_id != ? LIMIT 1")
      .get(endpointId, exportId),
  );
}

/**
 * Marks records deleted in FreshBooks since an earlier import as deleted here (vis_state 1, which
 * the books, lists and reports leave out), by writing FreshBooks' deleted copy like any import.
 * Only records an import wrote are touched, never records made in Freshbos. A record stays when
 * deleting it would change a closed period (the lock date) or when something made in Freshbos
 * uses it: a payment recorded here on the invoice, a credit applied here, a bill payment recorded
 * here, or a bank transaction matched to it. Applies in both modes: a deleted record has no
 * Freshbos edits worth keeping in the books.
 */
export function importDeletedRecords(
  ctx: ImportContext,
  options: { exportId: string },
  endpointId: string,
  records: unknown[],
): DeletedBatchResult {
  const { sqlite } = ctx;
  const result: DeletedBatchResult = { deleted: [], locked: [], inUse: [], ignored: 0 };
  const table = LOCALLY_CREATED_TABLES[endpointId];
  const posting = TRANSACTION_POSTING[endpointId];
  if (!table || !posting) {
    result.ignored = records.length;
    return result;
  }
  const previous = sqlite.prepare(
    "SELECT raw_json AS raw FROM source_records WHERE endpoint_id = ? AND source_id = ? LIMIT 1",
  );
  const current = sqlite.prepare(
    `SELECT visibility_state AS vis FROM "${table}" WHERE source_id = ? LIMIT 1`,
  );
  // A child row no import wrote: made in Freshbos.
  const localChild = (childTable: string, childEndpoint: string, column: string) =>
    sqlite.prepare(
      `SELECT c.source_id AS id FROM "${childTable}" c
        WHERE c.${column} = ? AND COALESCE(c.visibility_state, 0) != 1
          AND NOT EXISTS (SELECT 1 FROM source_records s
                           WHERE s.endpoint_id = '${childEndpoint}' AND s.source_id = c.source_id)
        LIMIT 1`,
    );
  const usedBy: Array<{ check: ReturnType<SqliteDatabase["prepare"]>; why: string }> = [];
  if (endpointId === "invoices")
    usedBy.push({
      check: localChild("payments", "payments", "invoice_source_id"),
      why: "a payment recorded in Freshbos",
    });
  if (endpointId === "creditNotes")
    usedBy.push({
      check: localChild("payments", "payments", "credit_note_source_id"),
      why: "a credit applied in Freshbos",
    });
  if (endpointId === "bills")
    usedBy.push({
      check: localChild("bill_payments", "billPayments", "bill_source_id"),
      why: "a bill payment recorded in Freshbos",
    });
  const matchType = BANK_MATCH_TYPE[endpointId];
  if (matchType)
    usedBy.push({
      check: sqlite.prepare(
        `SELECT 1 FROM (SELECT ? AS id) c WHERE EXISTS (SELECT 1 FROM bank_transaction_matches
                                 WHERE match_type = '${matchType}' AND match_source_id = c.id)
                OR EXISTS (SELECT 1 FROM bank_transaction_match_records
                            WHERE match_type = '${matchType}' AND match_source_id = c.id)`,
      ),
      why: "a bank transaction matched in Freshbos",
    });

  const lockDate = importLockDate(sqlite);
  const isLocked = (date: unknown) => {
    const d = stringOrNull(date)?.slice(0, 10);
    return Boolean(lockDate && d && d <= lockDate);
  };
  const closedBooks = closedBooksReader(ctx, lockDate);
  const meta = { exportId: options.exportId, importedAt: ctx.importedAt };

  for (const raw of records) {
    if (!isRecord(raw) || numberOrNull(raw.vis_state) !== 1) {
      result.ignored += 1;
      continue;
    }
    const id = sourceId(raw);
    const prev = previous.get(endpointId, id) as { raw: string | null } | undefined;
    const row = current.get(id) as { vis: number | null } | undefined;
    if (!prev || !row || row.vis === 1) {
      result.ignored += 1;
      continue;
    }
    let before: JsonRecord | null = null;
    try {
      const parsed: unknown = prev.raw ? JSON.parse(prev.raw) : null;
      before = isRecord(parsed) ? parsed : null;
    } catch {
      before = null;
    }
    if (isLocked(posting.date(raw)) || (before && isLocked(posting.date(before)))) {
      result.locked.push(id);
      continue;
    }
    const use = usedBy.find((u) => u.check.get(id));
    if (use) {
      result.inUse.push({ id, why: use.why });
      continue;
    }
    // FreshBooks' dates can differ from this copy's (a date corrected here): check the books too.
    const booksBefore = closedBooks?.();
    try {
      sqlite.transaction(() => {
        upsertSourceRecord(sqlite, meta, endpointId, raw);
        importDomainRecord(ctx, endpointId, raw);
        upsertBusinessResource(sqlite, endpointId, raw);
        if (!NORMALIZED_ONLY.has(endpointId)) upsertGeneric(sqlite, endpointId, raw);
        if (closedBooks && closedBooks() !== booksBefore) throw new ClosedPeriodChanged();
      })();
    } catch (error) {
      if (!(error instanceof ClosedPeriodChanged)) throw error;
      result.locked.push(id);
      continue;
    }
    result.deleted.push(raw);
  }
  return result;
}

/**
 * Only removes stale rows that a previous import itself created. Records created
 * in Freshbos (source ids starting with "local-") are never touched by an import.
 */
export function cleanupStaleRows(sqlite: SqliteDatabase): void {
  sqlite.exec(`DELETE FROM report_runs WHERE source_id = report_type;`);
}

/** Records the export (snapshot or in-app run) the imported rows came from. */
export function recordSourceExport(
  sqlite: SqliteDatabase,
  manifest: {
    id: string;
    createdAt: string;
    accountId?: string | null;
    businessId?: string | null;
  },
  manifestJson: unknown = manifest,
): void {
  sqlite
    .prepare(
      `INSERT INTO source_exports (id, created_at, account_id, business_id, manifest_json)
       VALUES (@id, @createdAt, @accountId, @businessId, @manifestJson)
       ON CONFLICT(id) DO UPDATE SET
         created_at = excluded.created_at,
         account_id = excluded.account_id,
         business_id = excluded.business_id,
         manifest_json = excluded.manifest_json`,
    )
    .run({
      id: manifest.id,
      createdAt: manifest.createdAt,
      accountId: manifest.accountId ?? null,
      businessId: manifest.businessId ?? null,
      manifestJson: JSON.stringify(manifestJson),
    });
}

export function linkTimeEntriesToInvoices(sqlite: SqliteDatabase): void {
  const rows = sqlite
    .prepare(
      `SELECT invoice_source_id, modern_time_entries_json
       FROM invoice_lines
       WHERE modern_time_entries_json IS NOT NULL
         AND modern_time_entries_json != '[]'`,
    )
    .all() as Array<{ invoice_source_id: string; modern_time_entries_json: string }>;

  const updateTe = sqlite.prepare(
    "UPDATE time_entries SET invoice_source_id = ? WHERE source_id = ?",
  );
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.modern_time_entries_json) as unknown[];
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        const teId = isRecord(item) ? stringOrNull(item.id) : stringOrNull(item);
        if (teId) updateTe.run(row.invoice_source_id, teId);
      }
    } catch {
      // ignore malformed JSON
    }
  }
}

/** The file source id of the imported business logo. The file downloaders use the same id. */
export function logoFileSourceId(identity: ImportIdentity): string {
  return `logo:${identity.businessSourceId}`;
}

/** The business logo URL from the first invoice that has one (FreshBooks keeps it in invoice presentation). */
export function findLogoSrc(invoices: Iterable<unknown>): string | null {
  for (const inv of invoices) {
    const pres = isRecord(inv) && isRecord(inv.presentation) ? inv.presentation : undefined;
    const src = pres ? stringOrNull(pres.image_logo_src) : null;
    if (src) return src;
  }
  return null;
}

/** Upserts the logo's `files` row and links it to the business. Returns its file source id, or null when there is no logo. */
export function importLogoFile(ctx: ImportContext, logoSrc: string | null): string | null {
  const { sqlite, identity } = ctx;
  const logoSourceId = logoFileSourceId(identity);
  const downloaded = ctx.downloadedFiles?.[logoSourceId];
  if (!logoSrc && !downloaded) return null;

  const hasDownloaded = Boolean(downloaded?.localPath && (ctx.hasStoredFile?.(downloaded) ?? true));
  const decoded = decodeJwtPayload(logoSrc?.split("/").pop() ?? null);
  const originalFilename = downloaded?.originalFilename ?? stringOrNull(decoded?.original_filename);

  sqlite
    .prepare(
      `INSERT INTO files (
        source_id, original_filename, media_type, byte_length, sha256, local_path,
        storage_status, source_jwt, source_bucket, source_key, source_filename,
        downloaded_at, raw_json
      ) VALUES (
        @sourceId, @originalFilename, @mediaType, @byteLength, @sha256, @localPath,
        @storageStatus, @sourceJwt, @sourceBucket, @sourceKey, @sourceFilename,
        @downloadedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        original_filename = excluded.original_filename,
        media_type = excluded.media_type,
        byte_length = excluded.byte_length,
        sha256 = COALESCE(excluded.sha256, files.sha256),
        local_path = COALESCE(excluded.local_path, files.local_path),
        storage_status = CASE
          WHEN excluded.storage_status = 'downloaded' THEN 'downloaded'
          ELSE files.storage_status
        END,
        downloaded_at = COALESCE(excluded.downloaded_at, files.downloaded_at),
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: logoSourceId,
      originalFilename,
      mediaType: downloaded?.mediaType ?? stringOrNull(decoded?.media_type) ?? "image/png",
      byteLength: downloaded?.byteLength ?? numberOrNull(decoded?.length),
      sha256: hasDownloaded ? (downloaded?.sha256 ?? null) : null,
      localPath: hasDownloaded ? (downloaded?.localPath ?? null) : null,
      storageStatus: hasDownloaded ? "downloaded" : "metadata_only",
      sourceJwt: null,
      sourceBucket: stringOrNull(decoded?.bucket),
      sourceKey: stringOrNull(decoded?.key),
      sourceFilename: stringOrNull(decoded?.filename) ?? originalFilename,
      downloadedAt: hasDownloaded ? (downloaded?.downloadedAt ?? null) : null,
      rawJson: JSON.stringify({ image_logo_src: logoSrc, downloaded: downloaded ?? null }),
    });

  sqlite
    .prepare(
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
    )
    .run(logoSourceId, "business", identity.businessSourceId);
  sqlite
    .prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES (?, ?, ?, ?)`,
    )
    .run(logoSourceId, "business", identity.businessSourceId, "logo");
  return logoSourceId;
}

/**
 * Fill business settings from the imported FreshBooks business. A re-import (or
 * an import into a business created during onboarding) only fills settings that
 * are still empty: anything the user has edited in Freshbos is kept. Payment and
 * email credentials are never imported.
 */
export function importBusinessSettings(
  sqlite: SqliteDatabase,
  identity: ImportIdentity,
  logoFileSourceId: string | null,
): void {
  const biz = sqlite
    .prepare(
      `SELECT name, default_currency_code, country, address_street, address_city,
              address_province, address_postal_code, address_country, phone_number
       FROM businesses WHERE source_id = ?`,
    )
    .get(identity.businessSourceId) as
    | {
        name: string | null;
        default_currency_code: string | null;
        country: string | null;
        address_street: string | null;
        address_city: string | null;
        address_province: string | null;
        address_postal_code: string | null;
        address_country: string | null;
        phone_number: string | null;
      }
    | undefined;
  const user = sqlite
    .prepare("SELECT first_name, last_name, email FROM users WHERE source_id = ?")
    .get(identity.userSourceId) as
    | { first_name: string | null; last_name: string | null; email: string | null }
    | undefined;

  const values = {
    companyName: biz?.name ?? null,
    ownerName: [user?.first_name, user?.last_name].filter(Boolean).join(" ") || null,
    email: user?.email ?? null,
    phone: biz?.phone_number ?? null,
    street: biz?.address_street ?? null,
    city: biz?.address_city ?? null,
    province: biz?.address_province ?? null,
    postalCode: biz?.address_postal_code ?? null,
    country:
      countryToCode(biz?.address_country ?? biz?.country) ??
      biz?.address_country ??
      biz?.country ??
      null,
    baseCurrency: biz?.default_currency_code ?? identity.baseCurrency,
    logoFileSourceId,
  };

  const settingsRows = sqlite
    .prepare("SELECT business_source_id FROM business_settings")
    .all() as Array<{
    business_source_id: string | null;
  }>;
  const target =
    settingsRows.find((row) => row.business_source_id === identity.businessSourceId)
      ?.business_source_id ??
    (settingsRows.length === 1 ? settingsRows[0]!.business_source_id : undefined);

  if (target === undefined) {
    sqlite
      .prepare(
        `INSERT INTO business_settings (
          business_source_id, company_name, owner_name, email, phone, street, city, province,
          postal_code, country, base_currency, logo_file_source_id, raw_json
        ) VALUES (
          @businessSourceId, @companyName, @ownerName, @email, @phone, @street, @city, @province,
          @postalCode, @country, @baseCurrency, @logoFileSourceId, @rawJson
        )
        ON CONFLICT(business_source_id) DO NOTHING`,
      )
      .run({
        ...values,
        businessSourceId: identity.businessSourceId,
        rawJson: JSON.stringify({
          imported_from: "freshbooks",
          business_source_id: identity.businessSourceId,
        }),
      });
    return;
  }

  sqlite
    .prepare(
      `UPDATE business_settings SET
        company_name = COALESCE(NULLIF(company_name, ''), @companyName),
        owner_name = COALESCE(NULLIF(owner_name, ''), @ownerName),
        email = COALESCE(NULLIF(email, ''), @email),
        phone = COALESCE(NULLIF(phone, ''), @phone),
        street = COALESCE(NULLIF(street, ''), @street),
        city = COALESCE(NULLIF(city, ''), @city),
        province = COALESCE(NULLIF(province, ''), @province),
        postal_code = COALESCE(NULLIF(postal_code, ''), @postalCode),
        country = COALESCE(NULLIF(country, ''), @country),
        base_currency = COALESCE(NULLIF(base_currency, ''), @baseCurrency),
        logo_file_source_id = COALESCE(NULLIF(logo_file_source_id, ''), @logoFileSourceId)
      WHERE business_source_id IS @target`,
    )
    .run({ ...values, target });
}

export function upsertSourceRecord(
  sqlite: SqliteDatabase,
  meta: { exportId: string; importedAt: string },
  endpointId: string,
  raw: JsonRecord,
): void {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO source_records (
        id, export_id, endpoint_id, source_id, source_number, display_name, status,
        currency_code, amount, updated_at, raw_json, imported_at
      ) VALUES (
        @id, @exportId, @endpointId, @sourceId, @sourceNumber, @displayName, @status,
        @currencyCode, @amount, @updatedAt, @rawJson, @importedAt
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        export_id = excluded.export_id,
        source_number = excluded.source_number,
        display_name = excluded.display_name,
        status = excluded.status,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json,
        imported_at = excluded.imported_at`,
    )
    .run({
      id: `${endpointId}:${summary.sourceId}`,
      exportId: meta.exportId,
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      displayName: summary.displayName,
      status: summary.status,
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      updatedAt: summary.updatedAt,
      rawJson: JSON.stringify(raw),
      importedAt: meta.importedAt,
    });
}

export function upsertBusinessResource(
  sqlite: SqliteDatabase,
  endpointId: string,
  raw: JsonRecord,
): void {
  const summary = summarizeRecord(endpointId, raw);

  sqlite
    .prepare(
      `INSERT INTO business_resources (
        endpoint_id, source_id, source_number, title, client_source_id, project_source_id,
        invoice_source_id, parent_source_id, status, type, currency_code, amount, balance,
        start_date, end_date, issue_date, due_date, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @sourceNumber, @title, @clientSourceId, @projectSourceId,
        @invoiceSourceId, @parentSourceId, @status, @type, @currencyCode, @amount, @balance,
        @startDate, @endDate, @issueDate, @dueDate, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        source_number = excluded.source_number,
        title = excluded.title,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        invoice_source_id = excluded.invoice_source_id,
        parent_source_id = excluded.parent_source_id,
        status = excluded.status,
        type = excluded.type,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        balance = excluded.balance,
        start_date = excluded.start_date,
        end_date = excluded.end_date,
        issue_date = excluded.issue_date,
        due_date = excluded.due_date,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      sourceNumber: summary.sourceNumber,
      title: summary.displayName,
      clientSourceId: stringOrNull(raw.clientid ?? raw.customerid ?? raw.client_id),
      projectSourceId: stringOrNull(raw.projectid ?? raw.project_id),
      invoiceSourceId: stringOrNull(raw.invoiceid ?? raw.invoice_id),
      parentSourceId: stringOrNull(raw.parentid ?? raw.parent_id ?? raw.billid ?? raw.bill_id),
      status: summary.status,
      type: stringOrNull(raw.type ?? raw.project_type ?? raw.billing_method),
      currencyCode: summary.currencyCode,
      amount: summary.amount,
      balance: money(raw.outstanding ?? raw.balance ?? raw.outstanding_balance).amount,
      startDate: stringOrNull(raw.started_at ?? raw.start_date ?? raw.date_min),
      endDate: stringOrNull(raw.ended_at ?? raw.end_date ?? raw.date_max),
      issueDate: stringOrNull(raw.create_date ?? raw.date ?? raw.issued_at),
      dueDate: stringOrNull(raw.due_date),
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

export function upsertGeneric(sqlite: SqliteDatabase, endpointId: string, raw: JsonRecord): void {
  const summary = summarizeRecord(endpointId, raw);
  sqlite
    .prepare(
      `INSERT INTO generic_resources (
        endpoint_id, source_id, title, status, amount, currency_code, updated_at, visibility_state, raw_json
      ) VALUES (
        @endpointId, @sourceId, @title, @status, @amount, @currencyCode, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(endpoint_id, source_id) DO UPDATE SET
        title = excluded.title,
        status = excluded.status,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      endpointId,
      sourceId: summary.sourceId,
      title: summary.displayName,
      status: summary.status,
      amount: summary.amount,
      currencyCode: summary.currencyCode,
      updatedAt: summary.updatedAt,
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

export function summarizeRecord(endpointId: string, raw: JsonRecord) {
  const recordMoney = money(raw.amount ?? raw.total ?? raw.balance);
  let status = stringOrNull(
    raw.v3_status ??
      raw.ui_status ??
      raw.payment_status ??
      raw.display_status ??
      raw.status ??
      raw.complete,
  );
  if (endpointId === "invoices") status = normalizeInvoiceStatus(raw);
  if (endpointId === "estimates") status = normalizeEstimateStatus(raw);

  return {
    sourceId: sourceId(raw),
    sourceNumber: stringOrNull(
      raw.invoice_number ??
        raw.estimate_number ??
        raw.credit_number ??
        raw.number ??
        raw.code ??
        raw.account_number,
    ),
    displayName:
      stringOrNull(raw.organization) ??
      stringOrNull(raw.vendor) ??
      stringOrNull(raw.name) ??
      stringOrNull(raw.account_name) ??
      stringOrNull(raw.title) ??
      stringOrNull(raw.description) ??
      stringOrNull(raw.invoice_number) ??
      stringOrNull(raw.estimate_number) ??
      `${endpointId}:${sourceId(raw)}`,
    status,
    currencyCode: recordMoney.code ?? stringOrNull(raw.currency_code),
    amount: recordMoney.amount,
    updatedAt: stringOrNull(raw.updated ?? raw.updated_at ?? raw.created_at),
  };
}
