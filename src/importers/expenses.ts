import {
  booleanToInteger,
  decodeJwtPayload,
  isRecord,
  money,
  numberOrNull,
  refOrNull,
  sourceId,
  stringOrNull,
} from "./context";
import type { ImportContext, JsonRecord } from "./context";
import {
  hasUncategorizedDuplicates,
  mergeUncategorizedCategories,
} from "../db/merge-uncategorized";
import { isUncategorizedName } from "../shared/uncategorized";

/** A transaction the owner matched to something else since an earlier import stays matched to it. */
const MATCHED_HERE = `EXISTS (SELECT 1 FROM bank_transaction_matches m
            WHERE m.bank_transaction_source_id = bank_transactions.source_id)`;

export function importExpense(ctx: ImportContext, raw: JsonRecord) {
  const expenseSourceId = sourceId(raw);
  const amount = money(raw.amount);

  ctx.sqlite
    .prepare(
      `INSERT INTO expenses (
        source_id, accounting_systemid, account_source_id, account_name, client_source_id,
        project_source_id, category_source_id, invoice_source_id, staff_source_id,
        profile_source_id, transaction_source_id, external_invoice_source_id, external_system_id,
        external_account_source_id, converse_project_source_id, modern_project_source_id,
        background_job_source_id, vendor, notes, currency_code, amount, date, bank_name,
        status, markup_percent, compounded_tax, from_bulk_import, billable, bill_matches_json,
        potential_bill_payment, version, has_receipt, include_receipt,
        is_cogs, is_duplicate, updated_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @accountingSystemId, @accountSourceId, @accountName, @clientSourceId,
        @projectSourceId, @categorySourceId, @invoiceSourceId, @staffSourceId,
        @profileSourceId, @transactionSourceId, @externalInvoiceSourceId, @externalSystemId,
        @externalAccountSourceId, @converseProjectSourceId, @modernProjectSourceId,
        @backgroundJobSourceId, @vendor, @notes, @currencyCode, @amount, @date, @bankName,
        @status, @markupPercent, @compoundedTax, @fromBulkImport, @billable, @billMatchesJson,
        @potentialBillPayment, @version, @hasReceipt, @includeReceipt,
        @isCogs, @isDuplicate, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        accounting_systemid = excluded.accounting_systemid,
        account_source_id = excluded.account_source_id,
        account_name = excluded.account_name,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        category_source_id = excluded.category_source_id,
        invoice_source_id = excluded.invoice_source_id,
        staff_source_id = excluded.staff_source_id,
        profile_source_id = excluded.profile_source_id,
        transaction_source_id = excluded.transaction_source_id,
        external_invoice_source_id = excluded.external_invoice_source_id,
        external_system_id = excluded.external_system_id,
        external_account_source_id = excluded.external_account_source_id,
        converse_project_source_id = excluded.converse_project_source_id,
        modern_project_source_id = excluded.modern_project_source_id,
        background_job_source_id = excluded.background_job_source_id,
        vendor = excluded.vendor,
        notes = excluded.notes,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        date = excluded.date,
        bank_name = excluded.bank_name,
        status = excluded.status,
        markup_percent = excluded.markup_percent,
        compounded_tax = excluded.compounded_tax,
        from_bulk_import = excluded.from_bulk_import,
        billable = excluded.billable,
        bill_matches_json = excluded.bill_matches_json,
        potential_bill_payment = excluded.potential_bill_payment,
        version = excluded.version,
        has_receipt = excluded.has_receipt,
        include_receipt = excluded.include_receipt,
        is_cogs = excluded.is_cogs,
        is_duplicate = excluded.is_duplicate,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: expenseSourceId,
      accountingSystemId: stringOrNull(raw.accounting_systemid),
      accountSourceId: refOrNull(raw.accountid),
      accountName: stringOrNull(raw.account_name),
      clientSourceId: refOrNull(raw.clientid),
      projectSourceId: refOrNull(raw.projectid),
      categorySourceId: refOrNull(raw.categoryid),
      invoiceSourceId: refOrNull(raw.invoiceid),
      staffSourceId: stringOrNull(raw.staffid),
      profileSourceId: refOrNull(raw.profileid),
      transactionSourceId: stringOrNull(raw.transactionid),
      externalInvoiceSourceId: refOrNull(raw.ext_invoiceid),
      externalSystemId: stringOrNull(raw.ext_systemid),
      externalAccountSourceId: stringOrNull(raw.ext_accountid),
      converseProjectSourceId: refOrNull(raw.converse_projectid),
      modernProjectSourceId: refOrNull(raw.modern_projectid),
      backgroundJobSourceId: stringOrNull(raw.background_jobid),
      vendor: stringOrNull(raw.vendor),
      notes: stringOrNull(raw.notes),
      currencyCode: amount.code,
      amount: amount.amount,
      date: stringOrNull(raw.date),
      bankName: stringOrNull(raw.bank_name),
      status: numberOrNull(raw.status),
      markupPercent: stringOrNull(raw.markup_percent),
      compoundedTax: booleanToInteger(raw.compounded_tax),
      fromBulkImport: booleanToInteger(raw.from_bulk_import),
      billable: booleanToInteger(raw.billable),
      billMatchesJson: JSON.stringify(raw.bill_matches ?? null),
      potentialBillPayment: booleanToInteger(raw.potential_bill_payment),
      version: numberOrNull(raw.version),
      hasReceipt: booleanToInteger(raw.has_receipt),
      includeReceipt: booleanToInteger(raw.include_receipt),
      isCogs: booleanToInteger(raw.is_cogs),
      isDuplicate: booleanToInteger(raw.isduplicate),
      updatedAt: stringOrNull(raw.updated),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  if (isRecord(raw.category)) importExpenseCategory(ctx, raw.category);
  // include[]=expense_profile: the recurring expense this one was created from.
  if (isRecord(raw.expense_profile))
    importExpenseProfile(ctx, {
      ...raw.expense_profile,
      profileid: raw.expense_profile.profileid ?? raw.expense_profile.id ?? raw.profileid,
    });
  importExpenseTax(ctx, expenseSourceId, 1, raw.taxName1, raw.taxPercent1, raw.taxAmount1);
  importExpenseTax(ctx, expenseSourceId, 2, raw.taxName2, raw.taxPercent2, raw.taxAmount2);
  if (isRecord(raw.attachment)) importExpenseAttachment(ctx, expenseSourceId, raw.attachment);

  if (raw.bank_name || raw.transactionid) {
    const bankTxSourceId = stringOrNull(raw.transactionid) ?? `exp-tx-${expenseSourceId}`;
    const bankConnectionSourceId = ensureImportedBankConnection(
      ctx,
      stringOrNull(raw.bank_name),
      stringOrNull(raw.account_name),
      amount.code ?? ctx.identity.baseCurrency,
    );
    // An expense that is now one of several records of another transaction stays with that one.
    const matchedWithOthers = Boolean(
      ctx.sqlite
        .prepare(
          "SELECT 1 FROM bank_transaction_match_records WHERE match_type = 'expense' AND match_source_id = ?",
        )
        .get(expenseSourceId),
    );
    ctx.sqlite
      .prepare(
        `INSERT INTO bank_transactions (
          source_id, bank_connection_source_id, date, description, merchant,
          amount, currency_code, status, matched_expense_source_id, raw_json
        ) VALUES (
          @sourceId, @bankConnectionSourceId, @date, @description, @merchant,
          @amount, @currencyCode, @status, @matchedExpenseSourceId, @rawJson
        )
        ON CONFLICT(source_id) DO UPDATE SET
          bank_connection_source_id = excluded.bank_connection_source_id,
          date = excluded.date,
          description = excluded.description,
          merchant = excluded.merchant,
          amount = excluded.amount,
          currency_code = excluded.currency_code,
          status = CASE WHEN @matchedWithOthers OR ${MATCHED_HERE}
            THEN status ELSE excluded.status END,
          matched_expense_source_id = CASE WHEN @matchedWithOthers OR ${MATCHED_HERE}
            THEN matched_expense_source_id ELSE excluded.matched_expense_source_id END,
          raw_json = json_patch(excluded.raw_json, json_object('deletedMatch', COALESCE(
            json_extract(bank_transactions.raw_json, '$.deletedMatch'),
            json_extract(excluded.raw_json, '$.deletedMatch'))))`,
      )
      .run({
        sourceId: bankTxSourceId,
        bankConnectionSourceId,
        date: stringOrNull(raw.date) ?? "",
        description: stringOrNull(raw.notes ?? raw.vendor) ?? "Bank Transaction",
        merchant: stringOrNull(raw.vendor),
        amount: amount.amount ?? "0.00",
        currencyCode: amount.code ?? ctx.identity.baseCurrency,
        status: matchedWithOthers ? "unmatched" : "imported",
        matchedExpenseSourceId: matchedWithOthers ? null : expenseSourceId,
        matchedWithOthers: matchedWithOthers ? 1 : 0,
        rawJson: JSON.stringify({
          expenseSourceId,
          transactionid: raw.transactionid,
          bank_name: raw.bank_name,
          vendor: raw.vendor,
          notes: raw.notes,
          amount: raw.amount,
          date: raw.date,
          category_source_id: refOrNull(raw.categoryid),
          // So a sync doesn't book a second expense for it.
          ...(matchedWithOthers ? { deletedMatch: { matchType: "multiple" } } : {}),
        }),
      });
  }
}

/**
 * Bank transactions imported from FreshBooks expenses are attached to a
 * connection derived from the expense's own bank/account name (one per
 * account). These connections are marked "imported": they are a record of
 * where the data came from, not a live bank link.
 */
function ensureImportedBankConnection(
  ctx: ImportContext,
  bankName: string | null,
  accountName: string | null,
  currencyCode: string | null,
): string {
  const slug = (value: string | null) =>
    (value ?? "")
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "");
  const key = [slug(bankName), slug(accountName)].filter(Boolean).join(":") || "unknown";
  const connectionSourceId = `freshbooks-import:${key}`;
  const displayName =
    [bankName, accountName].filter(Boolean).join(" — ") || "Imported bank account";

  ctx.sqlite
    .prepare(
      `INSERT INTO bank_connections (
        source_id, institution_name, account_name, account_mask, account_type,
        currency_code, balance, status, last_synced_at, raw_json
      ) VALUES (?, ?, ?, NULL, NULL, ?, NULL, 'imported', NULL, ?)
      ON CONFLICT(source_id) DO NOTHING`,
    )
    .run(
      connectionSourceId,
      bankName,
      displayName,
      currencyCode,
      JSON.stringify({
        provider: "freshbooks-import",
        bank_name: bankName,
        account_name: accountName,
      }),
    );
  return connectionSourceId;
}

/**
 * The starter categories a fresh install seeds (src/server/repositories/expense-categories.ts),
 * by normalized name. Kept here (not imported) so the importers stay free of server code.
 */
const SEEDED_CATEGORY_NAMES = new Set(
  [
    "Advertising & Marketing",
    "Bank Fees",
    "Cost of Goods Sold",
    "Equipment",
    "Insurance",
    "Meals & Entertainment",
    "Office Supplies",
    "Professional Services",
    "Rent",
    "Software & Subscriptions",
    "Telephone & Internet",
    "Travel",
    "Utilities",
  ].map(normalizeCategoryName),
);

/** "Meals & Entertainment" and "meals and entertainment" are the same category. */
export function normalizeCategoryName(name: string): string {
  return name
    .toLowerCase()
    .replaceAll("&", " and ")
    .replaceAll(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Tables that point at an expense category by its source id. */
const CATEGORY_REFERENCES: Array<[table: string, column: string]> = [
  ["expenses", "category_source_id"],
  ["recurring_expenses", "category_source_id"],
  ["mileage_trips", "category_source_id"],
  ["ai_category_suggestions", "category_source_id"],
  ["expense_categories", "parent_source_id"],
];

function moveCategoryReferences(ctx: ImportContext, from: string, to: string) {
  for (const [table, column] of CATEGORY_REFERENCES) {
    ctx.sqlite.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(to, from);
  }
}

/**
 * A fresh install seeds starter categories (ids 1, 2, 3...) before anything is imported. Without
 * this an import doubles them ("Office Supplies" twice: the seeded one and FreshBooks'), and a
 * FreshBooks category whose id is a seeded one's would be refused as a clash with a local record.
 *
 * - a seeded category with the FreshBooks category's name is folded into it: whatever already
 *   uses it moves to the FreshBooks category, and the seeded row goes;
 * - a seeded category that only shares the FreshBooks id moves to a free id first.
 *
 * Only untouched seeded rows (a starter name, never imported) are changed; categories the owner
 * created or renamed are left alone, and a real clash is still reported by the import.
 */
export function foldSeededExpenseCategory(ctx: ImportContext, raw: JsonRecord): void {
  const categorySourceId = sourceId(raw);
  const name = stringOrNull(raw.category);
  const seeded = (
    ctx.sqlite
      .prepare(
        `SELECT source_id AS sourceId, category FROM expense_categories c
         WHERE NOT EXISTS (
           SELECT 1 FROM source_records r
           WHERE r.endpoint_id = 'expenseCategories' AND r.source_id = c.source_id
         )`,
      )
      .all() as Array<{ sourceId: string; category: string | null }>
  ).filter((row) => row.category && SEEDED_CATEGORY_NAMES.has(normalizeCategoryName(row.category)));
  if (seeded.length === 0) return;

  const sameId = seeded.find((row) => row.sourceId === categorySourceId);
  const sameName = name
    ? seeded.find((row) => normalizeCategoryName(row.category!) === normalizeCategoryName(name))
    : undefined;
  if (sameName?.sourceId === categorySourceId) return; // the upsert turns it into the import

  if (sameId) {
    // Another starter category sits on the FreshBooks id: give it the next free id.
    const next = (
      ctx.sqlite
        .prepare(
          "SELECT COALESCE(MAX(CAST(source_id AS INTEGER)), 0) + 1 AS n FROM expense_categories WHERE source_id GLOB '[0-9]*'",
        )
        .get() as { n: number }
    ).n;
    ctx.sqlite
      .prepare("UPDATE expense_categories SET source_id = ? WHERE source_id = ?")
      .run(String(next), sameId.sourceId);
    moveCategoryReferences(ctx, sameId.sourceId, String(next));
  }
  if (sameName) {
    moveCategoryReferences(ctx, sameName.sourceId, categorySourceId);
    ctx.sqlite.prepare("DELETE FROM expense_categories WHERE source_id = ?").run(sameName.sourceId);
  }
}

export function importExpenseCategory(ctx: ImportContext, raw: JsonRecord) {
  const categorySourceId = sourceId(raw);
  foldSeededExpenseCategory(ctx, raw);

  ctx.sqlite
    .prepare(
      `INSERT INTO expense_categories (
        source_id, category, parent_source_id, created_at, updated_at, is_cogs,
        is_editable, transaction_posted, visibility_state, raw_json
      ) VALUES (
        @sourceId, @category, @parentSourceId, @createdAt, @updatedAt, @isCogs,
        @isEditable, @transactionPosted, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        category = excluded.category,
        parent_source_id = excluded.parent_source_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        is_cogs = excluded.is_cogs,
        is_editable = excluded.is_editable,
        transaction_posted = excluded.transaction_posted,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: categorySourceId,
      category: stringOrNull(raw.category),
      parentSourceId: stringOrNull(raw.parentid),
      createdAt: stringOrNull(raw.created_at),
      updatedAt: stringOrNull(raw.updated_at),
      isCogs: booleanToInteger(raw.is_cogs),
      isEditable: booleanToInteger(raw.is_editable),
      transactionPosted: booleanToInteger(raw.transaction_posted),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
  // FreshBooks' Uncategorized Expenses is the one Uncategorized category (#430): one Freshbos
  // made (a bank import's) merges into it rather than staying a second. Locked periods are safe:
  // a category that posts elsewhere is left alone (src/db/merge-uncategorized.ts).
  if (
    numberOrNull(raw.vis_state) !== 1 &&
    isUncategorizedName(stringOrNull(raw.category)) &&
    hasUncategorizedDuplicates(ctx.sqlite)
  )
    mergeUncategorizedCategories(ctx.sqlite, { prefer: (id) => id === categorySourceId });
}

function importExpenseTax(
  ctx: ImportContext,
  expenseSourceId: string,
  slot: number,
  taxName: unknown,
  taxPercent: unknown,
  taxAmountValue: unknown,
) {
  if (taxName === null && taxPercent === null && taxAmountValue === null) return;
  const taxAmount = money(taxAmountValue);

  ctx.sqlite
    .prepare("DELETE FROM expense_taxes WHERE expense_source_id = ? AND slot = ?")
    .run(expenseSourceId, slot);
  ctx.sqlite
    .prepare(
      `INSERT INTO expense_taxes (
        expense_source_id, slot, tax_name, tax_percent, tax_amount, currency_code
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      expenseSourceId,
      slot,
      stringOrNull(taxName),
      stringOrNull(taxPercent),
      taxAmount.amount,
      taxAmount.code,
    );
}

function importExpenseAttachment(ctx: ImportContext, expenseSourceId: string, raw: JsonRecord) {
  // Same id download-freshbooks-files.ts uses for the blob and its manifest entry.
  const attachmentId = raw.id ?? raw.attachmentid;
  const attachmentSourceId =
    attachmentId != null && attachmentId !== "" ? String(attachmentId) : sourceId(raw);
  const jwt = stringOrNull(raw.jwt);
  const decoded = decodeJwtPayload(jwt);
  const fileSourceId = `expense-attachment:${attachmentSourceId}`;
  const downloaded =
    ctx.downloadedFiles?.[fileSourceId] ?? ctx.downloadedFiles?.[attachmentSourceId];
  const hasDownloadedFile = Boolean(
    downloaded?.localPath && (ctx.hasStoredFile?.(downloaded) ?? true),
  );

  ctx.sqlite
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
        source_jwt = excluded.source_jwt,
        source_bucket = excluded.source_bucket,
        source_key = excluded.source_key,
        source_filename = excluded.source_filename,
        downloaded_at = COALESCE(excluded.downloaded_at, files.downloaded_at),
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: fileSourceId,
      originalFilename: stringOrNull(decoded?.original_filename ?? downloaded?.originalFilename),
      mediaType: stringOrNull(raw.media_type ?? decoded?.media_type ?? downloaded?.mediaType),
      byteLength: downloaded?.byteLength ?? numberOrNull(decoded?.length),
      sha256: hasDownloadedFile ? (downloaded?.sha256 ?? null) : null,
      localPath: hasDownloadedFile ? (downloaded?.localPath ?? null) : null,
      storageStatus: hasDownloadedFile ? "downloaded" : "metadata_only",
      sourceJwt: jwt,
      sourceBucket: stringOrNull(decoded?.bucket),
      sourceKey: stringOrNull(decoded?.key),
      sourceFilename: stringOrNull(decoded?.filename),
      downloadedAt: hasDownloadedFile ? (downloaded?.downloadedAt ?? null) : null,
      rawJson: JSON.stringify({ attachment: raw, decoded, downloaded: downloaded ?? null }),
    });

  ctx.sqlite
    .prepare(
      `INSERT INTO expense_attachments (
        source_id, expense_source_id, file_source_id, media_type, jwt, raw_json
      ) VALUES (
        @sourceId, @expenseSourceId, @fileSourceId, @mediaType, @jwt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        expense_source_id = excluded.expense_source_id,
        file_source_id = excluded.file_source_id,
        media_type = excluded.media_type,
        jwt = excluded.jwt,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: attachmentSourceId,
      expenseSourceId,
      fileSourceId,
      mediaType: stringOrNull(raw.media_type),
      jwt,
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite
    .prepare(
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
    )
    .run(fileSourceId, "expense", expenseSourceId);
  ctx.sqlite
    .prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES (?, ?, ?, ?)`,
    )
    .run(fileSourceId, "expense", expenseSourceId, "receipt");
}

/**
 * A FreshBooks expense profile (recurring expense) as a Freshbos recurring expense
 * (src/server/recurring/recurring-expenses.ts). Its id is the profile id, which FreshBooks also puts
 * on each expense it created (profileid → expenses.profile_source_id), so they stay linked.
 *
 * Imports Paused, like recurring invoice templates: Freshbos creates expenses on its own schedule, so
 * a profile only runs here once the owner turns it on, after stopping it in FreshBooks. A re-import
 * never changes the status, schedule or count of a template the owner has set running.
 */
export function importExpenseProfile(ctx: ImportContext, raw: JsonRecord) {
  const id = stringOrNull(raw.profileid ?? raw.id);
  if (!id) return;
  const amount = money(raw.amount);
  const taxAmount1 = money(raw.taxAmount1);
  const taxAmount2 = money(raw.taxAmount2);
  const frequency = stringOrNull(raw.frequency) ?? "m";
  // Never fall back to start_date: an old profile would look overdue and, once set running, would
  // create again every expense FreshBooks already made.
  const nextDate = stringOrNull(raw.next_issue_date ?? raw.next_date);
  const deleted = numberOrNull(raw.vis_state) === 1;
  const template = {
    vendor: stringOrNull(raw.vendor),
    notes: stringOrNull(raw.notes),
    amount: amount.amount ?? "0",
    currencyCode: amount.code ?? stringOrNull(raw.currency_code) ?? ctx.identity.baseCurrency,
    // FreshBooks amounts are what was paid, tax included.
    taxInclusive: true,
    categorySourceId: refOrNull(raw.categoryid),
    clientSourceId: stringOrNull(raw.clientid) === "0" ? null : refOrNull(raw.clientid),
    projectSourceId: stringOrNull(raw.projectid) === "0" ? null : refOrNull(raw.projectid),
    taxName1: stringOrNull(raw.taxName1),
    taxPercent1: stringOrNull(raw.taxPercent1),
    taxAmount1: taxAmount1.amount,
    taxName2: stringOrNull(raw.taxName2),
    taxPercent2: stringOrNull(raw.taxPercent2),
    taxAmount2: taxAmount2.amount,
    markupPercent: stringOrNull(raw.markup_percent),
    billable: Boolean(raw.billable ?? (stringOrNull(raw.clientid) ?? "0") !== "0"),
  };
  const now = new Date().toISOString();
  ctx.sqlite
    .prepare(
      `INSERT INTO recurring_expenses (
        source_id, status, frequency, start_date, next_date, end_date, occurrences,
        total_occurrences, staff_source_id, vendor, category_source_id, amount, currency_code,
        template_json, imported, created_at, updated_at, raw_json
      ) VALUES (
        @sourceId, @status, @frequency, @startDate, @nextDate, @endDate, @occurrences,
        @totalOccurrences, @staffSourceId, @vendor, @categorySourceId, @amount, @currencyCode,
        @templateJson, 1, @now, @now, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        -- A template the owner set running in Freshbos keeps its own schedule and count.
        frequency = CASE WHEN recurring_expenses.status = 'paused' THEN excluded.frequency ELSE recurring_expenses.frequency END,
        next_date = CASE WHEN recurring_expenses.status = 'paused' THEN excluded.next_date ELSE recurring_expenses.next_date END,
        end_date = CASE WHEN recurring_expenses.status = 'paused' THEN excluded.end_date ELSE recurring_expenses.end_date END,
        occurrences = CASE WHEN recurring_expenses.status = 'paused' THEN excluded.occurrences ELSE recurring_expenses.occurrences END,
        total_occurrences = CASE WHEN recurring_expenses.status = 'paused' THEN excluded.total_occurrences ELSE recurring_expenses.total_occurrences END,
        start_date = excluded.start_date,
        staff_source_id = COALESCE(excluded.staff_source_id, recurring_expenses.staff_source_id),
        vendor = excluded.vendor,
        category_source_id = excluded.category_source_id,
        amount = excluded.amount,
        currency_code = excluded.currency_code,
        template_json = excluded.template_json,
        updated_at = excluded.updated_at,
        raw_json = excluded.raw_json
      WHERE recurring_expenses.imported = 1`,
    )
    .run({
      sourceId: id,
      status: deleted ? "completed" : "paused",
      frequency,
      startDate: stringOrNull(raw.start_date),
      nextDate: deleted ? null : nextDate,
      endDate: stringOrNull(raw.end_date),
      occurrences: numberOrNull(raw.occurrences_to_date) ?? 0,
      totalOccurrences: numberOrNull(raw.number_recurring ?? raw.numberRecurring) ?? 0,
      staffSourceId: stringOrNull(raw.staffid),
      vendor: template.vendor,
      categorySourceId: template.categorySourceId,
      amount: template.amount,
      currencyCode: template.currencyCode,
      templateJson: JSON.stringify(template),
      now,
      rawJson: JSON.stringify(raw),
    });
}
