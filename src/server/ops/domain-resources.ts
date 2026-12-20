/**
 * The generic resources API: /api/resources/:resource[/:sourceId[/actions/:action]].
 * Typed resources go through the repository (validation, totals, audit logs); bank connections and
 * transactions have small dedicated writers; anything else is a generic `business_resources` row.
 */
import { scopeClientBalances } from "./client-balance-visibility";
import {
  giveNewBankAccountLedgerAccount,
  removeBankLedgerAccount,
  replaceableBankLedgerAccount,
} from "../banking/ledger-account";
import { copyProjectTeam, takeDuplicateOf } from "./project-duplicate";
import { invalidDateMessage, isRealIsoDate, isRealIsoDay } from "../../shared/iso-date";
import { moneyAmountProblem, storedMoney } from "../../shared/money";
import {
  CLIENT_REQUEST_ID_KEY,
  EXPECTED_VERSION_KEY,
  editConflictMessage,
  recordVersion,
} from "../../shared/record-version";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { diffValues } from "../../shared/audit-changes";
import {
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  businessResources,
  clients,
} from "../../db/schema";
import type { DatabaseClient } from "../../db/client";
import {
  createTypedResource,
  deleteTypedResource,
  executeResourceAction,
  getRawSourceRecord,
  getResource,
  inTransaction,
  isTypedResource,
  listPageFromSql,
  listResources,
  updateTypedResource,
} from "../repositories/resources";
import {
  auditSnapshot,
  isAuditedResource,
  recordAudit,
  recordHistory,
} from "../audit/record-changes";
import { isUnscoped, SCOPED_RESOURCES } from "../services/record-scope";
import { isCreditAccount } from "../../shared/bank-account-kind";
import { checkedBankAccountMapping } from "../repositories/account-mapping";
import {
  assertBankMatchUnlocked,
  assertDateUnlocked,
  assertTransactionUnlocked,
  bankTransactionPosts,
  isBankTransactionMatched,
} from "../repositories/lock-date";
import { copyPreviousWeek } from "../repositories/time-copy";
import { addTypedLinesToItems } from "../repositories/typed-line-items";
import { canSeeProject } from "../services/record-scope";
import type { ListPageScope, ResourceName } from "../repositories/resources";
import {
  assertBankTransactionUnlocked,
  forgetBankTransaction,
} from "../repositories/reconciliation-lock";
import { assertAccountTypeChangeable } from "../services/reconciliation-service";
import {
  BLOCKED_GENERIC_RESOURCES,
  isValidEmail,
  updateTeamMemberRecord,
} from "../services/auth-service";
import { generateNow, resumeClientTemplates, resumeTemplateSchedule } from "../recurring/recurring";
import { getStripeCheckoutConfig } from "./public-shared";
import { sendReminderNow } from "../reminders/reminders";
import {
  generateRetainerInvoice,
  invoiceRetainerExcess,
  resumeClientRetainers,
  runRetainersStep,
} from "../recurring/retainers";
import { recordLockedSkips } from "../recurring/locked-skips";
import { transactionsMatchedTo } from "../repositories/bank-match-records";
import type { LockedSkip } from "../recurring/locked-skips";
import { getBusinessProfile } from "../settings-store";
import { nextOpeningBalanceRaw } from "../repositories/opening-balance";
import { loadDocumentAttachments } from "./document-attachments";
import { prepareInboxDocument, fileInboxDocument } from "./document-inbox";
import { assertFileAllowed } from "./domain-files";
import { createDocumentNote } from "./document-notes";
import { proposalSectionFileIds } from "../../shared/rich-text";
import {
  assertClientRefsVisible,
  assertMayDelete,
  assertVisible,
  clientFilterOf,
  filterVisible,
  scopeOf,
  scopeWriteBody,
  assertTimeEntryMember,
  visibleSentEmail,
} from "./record-scope";
import {
  checkProjectManager,
  convertEstimateToProject,
  defaultProjectServices,
  setProjectServices,
  takeProjectServiceIds,
  invoicesAsProjectManager,
  projectInvoiceBody,
  clientInvoiceBody,
  unbilledByClient,
} from "./projects";
import { clientAccessTurnedOn, sendProjectInvite, takeSendClientInvite } from "./project-invite";
import {
  actorOf,
  asClientError,
  isRecord,
  JsonObject,
  PathId,
  requirePermission,
  stringOrNull,
  stripProtectedKeys,
} from "./domain-shared";
import { removeConnectionFor } from "./domain-banking";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { perDatabase } from "../runtime/per-database";

const READ_ONLY_ERROR = "This resource cannot be changed through the generic API";

/**
 * Untyped records (stored in business_resources) the app reads even when there are none yet.
 * Any other untyped name must have records, or it answers 404 like any unknown path.
 */
const KNOWN_GENERIC_RESOURCES = new Set(["auditLogs"]);

function readableResource(db: DatabaseClient, resource: string): ResourceName {
  if (BLOCKED_GENERIC_RESOURCES.has(resource)) throw new OpError(404, "Not available");
  if (!isTypedResource(resource) && !KNOWN_GENERIC_RESOURCES.has(resource)) {
    const stored = db
      .select({ id: businessResources.id })
      .from(businessResources)
      .where(eq(businessResources.endpointId, resource))
      .get();
    if (!stored) throw new OpError(404, `Unknown resource '${resource}'`);
  }
  return resource as ResourceName;
}

/**
 * Records that span every client: the journal behind the General Ledger and Journal Entry reports,
 * and the activity history. Those reports are refused to members whose Client Access is limited
 * (BUSINESS_WIDE_REPORTS), so the records behind them are too.
 */
const BUSINESS_WIDE_RESOURCES = new Set([
  "journalEntryDetails",
  "manualJournalEntries",
  "auditLogs",
]);

function assertNotBusinessWide(ctx: OpContext, resource: string): void {
  if (BUSINESS_WIDE_RESOURCES.has(resource) && clientFilterOf(ctx))
    throw new OpError(403, "These records cover every client, and your client access is limited");
}

function writableResource(resource: string): ResourceName {
  if (BLOCKED_GENERIC_RESOURCES.has(resource) || resource === "businesses")
    throw new OpError(405, READ_ONLY_ERROR);
  return resource as ResourceName;
}

const optionalText = z.string().max(500).optional();

/** Named visibility filters understood by listResources (besides the numeric vis_state). */
export const VISIBILITY_NAMES = ["all", "active", "archived", "deleted"] as const;
const pageNumber = z.number().int().min(0).max(1_000_000).optional();

/** Query parameters of GET /api/resources/:resource (already normalised by the route). */
export const ListResourcesInput = z.object({
  resource: PathId,
  q: optionalText,
  includeArchived: z.boolean().optional(),
  includeDeleted: z.boolean().optional(),
  /** A vis_state number (0 active, 1 deleted, 2 archived) or "all" / "active" / "archived" / "deleted". */
  visibilityState: z.union([z.number().int(), z.enum(VISIBILITY_NAMES)]).optional(),
  status: optionalText,
  clientSourceId: optionalText,
  projectSourceId: optionalText,
  invoiceSourceId: optionalText,
  /** Only the rows about one record (its sent emails, its audit entries). */
  entitySourceId: optionalText,
  currencyCode: optionalText,
  from: optionalText,
  to: optionalText,
  /** Page size; omit for every matching row. */
  limit: pageNumber,
  /** Rows to skip before the page starts. */
  offset: pageNumber,
});

/**
 * Rows as this member may read them: clients without their balances for members without Invoices
 * (#681), sent emails without links to documents they can't see.
 */
function shownRows<T>(ctx: OpContext, resource: string, data: T): T {
  if (resource !== "sentEmails") return scopeClientBalances(ctx, resource, data);
  if (Array.isArray(data)) return data.map((r) => visibleSentEmail(ctx, r)) as T;
  return visibleSentEmail(ctx, data);
}

export const list = defineOp({
  access: "session",
  input: ListResourcesInput,
  run: (ctx, { resource, q, ...opts }) => {
    const name = readableResource(ctx.db, resource);
    assertNotBusinessWide(ctx, name);
    const { limit, offset, ...filters } = opts;
    // A page of the big lists is read in SQL (fast in large books). For a member who doesn't see
    // every record, it's filled with only the rows they may see (filterVisible), narrowed in SQL.
    if (limit !== undefined && name !== "sentEmails") {
      const page = listPageFromSql(
        ctx.db,
        name,
        q,
        { ...filters, limit, offset },
        seesEveryRecord(ctx, name) ? undefined : listPageScope(ctx, name),
      );
      if (page) return { data: shownRows(ctx, name, page) };
    }
    // Otherwise scope before paging, so a page holds only rows the member may see.
    const all = () =>
      shownRows(ctx, name, filterVisible(ctx, name, listResources(ctx.db, name, q, filters)));
    if (limit === undefined && !offset) return { data: all() };
    const rows = pagedList(ctx, JSON.stringify([name, q ?? "", filters]), all);
    if (!Array.isArray(rows)) return { data: rows };
    const start = offset ?? 0;
    const end = limit !== undefined ? start + limit : rows.length;
    // The last page: nothing more to read from it.
    if (end >= rows.length) pagedListOf(ctx.db).last = null;
    return { data: rows.slice(start, end) };
  },
});

/**
 * The last whole list read for paging (GET /api/resources streams a big list a page per call,
 * src/server/rpc.ts callDbList), so the next pages don't read and format every row again. Kept
 * while nothing has changed in the database (SQLite's total_changes()) and for a minute at most.
 * One per database (perDatabase).
 */
const pagedListOf = perDatabase<{
  last: { key: string; changes: number; at: number; rows: unknown } | null;
}>(() => ({ last: null }));
const PAGED_LIST_TTL_MS = 60_000;

function pagedList(ctx: OpContext, listKey: string, load: () => unknown): unknown {
  const key = `${ctx.session?.userSourceId ?? ""}\u0000${listKey}`;
  const changes = Number(
    (ctx.sqlite.prepare("SELECT total_changes() AS n").get() as { n?: number } | undefined)?.n ??
      -1,
  );
  const now = Date.now();
  const cache = pagedListOf(ctx.db);
  const lastPagedList = cache.last;
  if (
    lastPagedList &&
    lastPagedList.key === key &&
    lastPagedList.changes === changes &&
    now - lastPagedList.at < PAGED_LIST_TTL_MS
  )
    return lastPagedList.rows;
  const rows = load();
  cache.last = { key, changes, at: now, rows };
  return rows;
}

/** What a member who doesn't see every record may see of a page (listPageFromSql). */
function listPageScope(ctx: OpContext, resource: string): ListPageScope {
  const scope = scopeOf(ctx);
  return {
    key: ctx.session?.member.userSourceId ?? "",
    keep: (rows) => filterVisible(ctx, resource, rows),
    clientAccess: scope.clientAccess,
    ownTime:
      scope.timeEntries === "all"
        ? null
        : { ownerIds: [...scope.ownerIds], managedProjectIds: [...scope.managedProjectIds] },
  };
}

/** True when filterVisible would keep every row of `resource` for this member. */
function seesEveryRecord(ctx: OpContext, resource: string): boolean {
  return !SCOPED_RESOURCES.has(resource) || isUnscoped(scopeOf(ctx));
}

export const ResourceRefInput = z.object({ resource: PathId, sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, { resource, sourceId }) => {
    const { db } = ctx;
    const name = readableResource(db, resource);
    assertNotBusinessWide(ctx, name);
    const data = getResource(db, name, sourceId);
    if (!data) throw new OpError(404, "Not found");
    assertVisible(ctx, name, data);
    // Members without Invoices don't see a client's balances (#681).
    const shown = shownRows(ctx, name, data);
    const raw =
      (shown as Record<string, unknown>).rawJson ??
      getRawSourceRecord(db, name, sourceId)?.rawJson ??
      null;
    return {
      data: shown,
      raw: shownRows(ctx, name, { rawJson: raw }).rawJson,
      // Sent back as `expectedVersion` by edit forms (src/shared/record-version.ts).
      version: recordVersion(data),
    };
  },
});

/**
 * GET /api/resources/:resource/:sourceId/history: every audited change to a financial record,
 * oldest first, with each field's value before and after (#171). Same access as reading the
 * record; a record that no longer exists only to members who see every record.
 */
export const history = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, { resource, sourceId }) => {
    const name = readableResource(ctx.db, resource);
    assertNotBusinessWide(ctx, name);
    if (!isAuditedResource(name)) throw new OpError(404, "This record type has no change history");
    const existing = getResource(ctx.db, name, sourceId);
    if (existing) assertVisible(ctx, name, existing);
    else if (!isUnscoped(scopeOf(ctx))) throw new OpError(404, "Not found");
    return { data: recordHistory(ctx.sqlite, ctx.db, name, sourceId) };
  },
});

export const CreateResourceInput = z.object({ resource: PathId, body: JsonObject });

/** Statuses an account added by hand can have: "manual", or "imported" (from statement files). */
const MANUAL_ACCOUNT_STATUSES = new Set(["manual", "imported"]);

function manualAccountStatus(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  const status = String(value).trim().toLowerCase();
  if (!MANUAL_ACCOUNT_STATUSES.has(status))
    throw new OpError(
      400,
      `status must be "manual" or "imported"; connected bank feeds are added through Plaid or SimpleFIN`,
    );
  return status;
}

function createBankConnection(
  ctx: OpContext,
  body: Record<string, unknown>,
  defaultCurrency: string,
) {
  const sourceId = stringOrNull(body.sourceId) ?? `bank-${crypto.randomUUID()}`;
  const institutionName = stringOrNull(body.institutionName ?? body.institution_name ?? body.title);
  if (!institutionName) throw new OpError(400, "institutionName is required");
  const accountName =
    stringOrNull(body.accountName ?? body.account_name ?? body.name) ?? institutionName;
  const accountMask = stringOrNull(body.accountMask ?? body.account_mask);
  const accountType = stringOrNull(body.accountType ?? body.account_type) ?? "checking";
  const currencyCode = (
    stringOrNull(body.currencyCode ?? body.currency_code) ?? defaultCurrency
  ).toUpperCase();
  // In the account's currency's decimals: a KWD balance keeps its fils (#460).
  const balance = storedMoney(
    body.balance !== undefined ? Number(body.balance) || 0 : 0,
    currencyCode,
  );
  const status = manualAccountStatus(body.status, "manual");
  const ledgerAccount = body.accountSourceId ?? body.account_source_id;
  if (ledgerAccount) requirePermission(ctx, "POST", "/api/resources/journalEntryAccounts");
  const accountSourceId = checkedBankAccountMapping(
    ctx.db,
    ledgerAccount,
    isCreditAccount(accountType),
  );
  const rawJson = {
    source_id: sourceId,
    institution_name: institutionName,
    account_name: accountName,
    account_mask: accountMask,
    account_type: accountType,
    currency_code: currencyCode,
    balance,
    status,
  };
  const isNew = !ctx.db
    .select({ id: bankConnections.id })
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, sourceId))
    .get();
  ctx.db
    .insert(bankConnections)
    .values({
      sourceId,
      institutionName,
      accountName,
      accountMask,
      accountType,
      currencyCode,
      balance,
      status,
      accountSourceId,
      lastSyncedAt: null,
      rawJson,
    })
    .onConflictDoNothing()
    .run();
  // Its own ledger account, as in FreshBooks (#832), unless one was chosen (or Cash, with null).
  const chosen = body.accountSourceId !== undefined || body.account_source_id !== undefined;
  if (isNew && !chosen) giveNewBankAccountLedgerAccount(ctx.db, sourceId);
  ctx.services.recordEvent("bankConnections.create", "local-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId,
  });
  return getResource(ctx.db, "bankConnections", sourceId);
}

function createBankTransaction(
  ctx: OpContext,
  body: Record<string, unknown>,
  defaultCurrency: string,
) {
  const sourceId = stringOrNull(body.sourceId) ?? `tx-${crypto.randomUUID()}`;
  const bankConnectionSourceId = stringOrNull(
    body.bankConnectionSourceId ?? body.bank_connection_source_id,
  );
  if (!bankConnectionSourceId) throw new OpError(400, "bankConnectionSourceId is required");
  const connection = ctx.db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, bankConnectionSourceId))
    .get();
  if (!connection) throw new OpError(404, "Bank connection not found");
  const date = stringOrNull(body.date);
  if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date))
    throw new OpError(400, "date (YYYY-MM-DD) is required");
  if (!isRealIsoDay(date)) throw new OpError(400, invalidDateMessage(date));
  const merchant = stringOrNull(body.merchant ?? body.vendor ?? body.title) ?? "";
  const description = stringOrNull(body.description ?? body.notes) ?? merchant;
  const amountNum = Number(body.amount);
  if (!Number.isFinite(amountNum)) throw new OpError(400, "amount must be a number");
  const currencyCode = (
    stringOrNull(body.currencyCode ?? body.currency_code) ??
    connection.currencyCode ??
    defaultCurrency
  ).toUpperCase();
  const amount = storedMoney(amountNum, currencyCode);
  const status = stringOrNull(body.status) ?? "imported";
  const matchedExpenseSourceId = stringOrNull(
    body.matchedExpenseSourceId ?? body.matched_expense_source_id,
  );
  if (matchedExpenseSourceId) assertExpenseUnmatched(ctx.db, matchedExpenseSourceId, sourceId);
  // In an account with its own ledger account a match posts on the transaction's date.
  if (matchedExpenseSourceId) assertBankMatchUnlocked(ctx.db, { bankConnectionSourceId, date });
  ctx.db
    .insert(bankTransactions)
    .values({
      sourceId,
      bankConnectionSourceId,
      date,
      description,
      merchant,
      amount,
      currencyCode,
      status,
      matchedExpenseSourceId,
      rawJson: { source_id: sourceId, manual: true },
    })
    .onConflictDoNothing()
    .run();
  ctx.services.recordEvent("bankTransactions.create", "local-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId,
  });
  return getResource(ctx.db, "bankTransactions", sourceId);
}

/**
 * Images in proposal sections are served to anyone with the estimate's share link, so a member can
 * only show files they could open themselves (not, say, a receipt of an expense outside their scope).
 */
function assertProposalImagesReadable(ctx: OpContext, body: Record<string, unknown>) {
  const sections = body.proposalSections ?? body.proposal_sections;
  if (sections === undefined) return;
  for (const id of proposalSectionFileIds(sections)) assertFileAllowed(ctx, id, "read");
}

/** The "email the client" box on a new credit or a credit refund. Off unless ticked. */
function sendsClientNotification(body: Record<string, unknown>): boolean {
  return body.sendClientNotification === true || body.send_client_notification === true;
}

/**
 * A retainer that starts today or earlier invoices its started periods now, as the alarm would a
 * moment later, so the response (and the list it refreshes) has the real next invoice date.
 * Saving never emails anyone: these catch-up invoices are left as drafts to review and send, even
 * when the retainer sends automatically (that applies to the periods the schedule issues later).
 * Retainers never charge a card on issue.
 */
async function catchUpRetainer(ctx: OpContext, sourceId: string) {
  const lockedSkips: LockedSkip[] = [];
  await runRetainersStep(
    {
      db: ctx.db,
      sqlite: ctx.sqlite,
      stripe: getStripeCheckoutConfig(ctx.services),
      recordEvent: ctx.services.recordEvent,
      lockedSkips,
    },
    { onlySourceIds: [sourceId], send: false },
  );
  recordLockedSkips(ctx.services.recordEvent, lockedSkips);
}

/** Creates by client request id, per database: a repeated create returns the first one's record (see below). */
const recentCreatesOf = perDatabase(
  () => new Map<string, { at: number; result: Promise<unknown> }>(),
);
const CREATE_REPLAY_MS = 15 * 60_000;

export const create = defineOp({
  access: "session",
  input: CreateResourceInput,
  run: async (ctx, input) => {
    // Idempotent creates: a form sends one `clientRequestId` per document, so Save clicked several
    // times (or a retried request) makes one record. A repeat, even one that arrives while the first
    // is still saving, gets the first one's answer. Request ids live in the database object's memory
    // for 15 minutes, which covers double clicks and retries.
    const { [CLIENT_REQUEST_ID_KEY]: requestId, ...body } = input.body;
    const resource = writableResource(input.resource);
    if (typeof requestId !== "string" || !requestId.trim())
      return createResource(ctx, { ...input, body });
    const recentCreates = recentCreatesOf(ctx.db);
    const now = Date.now();
    for (const [k, v] of recentCreates) if (now - v.at > CREATE_REPLAY_MS) recentCreates.delete(k);
    const key = `${ctx.session?.userSourceId ?? ""}:${resource}:${requestId.trim().slice(0, 200)}`;
    const previous = recentCreates.get(key);
    if (previous) {
      const result = (await previous.result) as Record<string, unknown>;
      ctx.setStatus(201);
      return { ...result, replayed: true };
    }
    const result = createResource(ctx, { ...input, body });
    recentCreates.set(key, { at: now, result });
    try {
      return await result;
    } catch (err) {
      // A failed create may be tried again with the same id.
      recentCreates.delete(key);
      throw err;
    }
  },
});

/** Typed invoice and estimate lines become Items for future use (#517, typed-line-items.ts). */
function addedItems(
  db: DatabaseClient,
  resource: string,
  sourceId: string | null,
  body: Record<string, unknown>,
): string[] {
  if ((resource !== "invoices" && resource !== "estimates") || !sourceId) return [];
  const wrapped = body[resource === "invoices" ? "invoice" : "estimate"];
  const lines =
    wrapped && typeof wrapped === "object"
      ? (wrapped as Record<string, unknown>).lines
      : body.lines;
  if (!Array.isArray(body.lines) && !Array.isArray(lines)) return [];
  return addTypedLinesToItems(db, resource, sourceId);
}

/**
 * A client's email, when one is sent, must be an address (#691): the main client form checks it,
 * and the editor's Edit Client dialog, the API and MCP get the same rule here.
 */
function assertClientEmail(body: Record<string, unknown>): void {
  const email = body.email;
  if (email === undefined || email === null) return;
  if (typeof email !== "string" || (email.trim() !== "" && !isValidEmail(email)))
    throw new OpError(400, "Enter a valid email address, like jane@example.com.", {
      code: "invalid_email",
    });
}

/** The client a document body names, or null. */
function clientIdOf(body: Record<string, unknown>): string | null {
  return stringOrNull(body.clientSourceId ?? body.customerid ?? body.clientid);
}

/**
 * A deleted client can't be given new invoices or estimates (#691): FreshBooks' Deleted clients view
 * only offers Restore. Restore the client first. Archived clients still can, as in FreshBooks.
 */
function assertClientBillable(db: DatabaseClient, body: Record<string, unknown>): void {
  const clientSourceId = clientIdOf(body);
  if (!clientSourceId) return;
  const row = db
    .select({ visibilityState: clients.visibilityState })
    .from(clients)
    .where(eq(clients.sourceId, clientSourceId))
    .get();
  if (row && Number(row.visibilityState ?? 0) === 1)
    throw new OpError(409, "This client was deleted. Restore the client to invoice them again.", {
      code: "client_deleted",
    });
}

function recordNewItems(ctx: OpContext, sourceIds: string[]) {
  for (const sourceId of sourceIds)
    ctx.services.recordEvent("items.create", "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource: "items",
      sourceId,
    });
}

async function createResource(ctx: OpContext, input: z.infer<typeof CreateResourceInput>) {
  const resource = writableResource(input.resource);
  const body = scopeWriteBody(ctx, resource, stripProtectedKeys(input.body));
  const sendClientInvite = resource === "projects" && takeSendClientInvite(body);
  // Duplicate Project (#615): the copy keeps the source's settings, team and team rates.
  const duplicateOf = resource === "projects" ? takeDuplicateOf(ctx, body) : null;
  // Only Freshbos' own Stripe and PayPal code records a payment as online. One sent through the
  // API or MCP with a gateway had no charge behind it, so it could never be edited, deleted or
  // refunded (#360): it is recorded by hand instead.
  if (resource === "payments") {
    delete body.gateway;
    delete body.gateway_name;
    delete body.gatewayName;
  }
  if (resource === "estimates") assertProposalImagesReadable(ctx, body);
  if (resource === "invoices" || resource === "estimates") assertClientBillable(ctx.db, body);
  if (resource === "clients") assertClientEmail(body);
  if (resource === "projects") checkProjectManager(ctx, body);
  // A new project's services: the ones sent, else Settings → Time Tracking's defaults.
  const projectServiceList =
    resource === "projects"
      ? (takeProjectServiceIds(ctx, body) ?? defaultProjectServices(ctx))
      : null;
  const defaultCurrency = getBusinessProfile(ctx.db).currency;
  let data: unknown;
  if (resource === "bankConnections") {
    data = await asClientError(() => createBankConnection(ctx, body, defaultCurrency));
  } else if (resource === "bankTransactions") {
    data = createBankTransaction(ctx, body, defaultCurrency);
  } else if (isTypedResource(resource)) {
    const before = auditSnapshot(ctx.db, resource, null);
    let inbox: ReturnType<typeof prepareInboxDocument>;
    let newItems: string[] = [];
    const created = await asClientError(() =>
      // Settings → Accounting → Lock Date: a transaction dated in the locked period is rolled back.
      inTransaction(ctx.db, () => {
        inbox = prepareInboxDocument(ctx, resource, body);
        const row = createTypedResource(ctx.db, resource, body, { actor: actorOf(ctx) }) as
          | Record<string, unknown>
          | undefined;
        assertTransactionUnlocked(ctx.db, resource, stringOrNull(row?.sourceId));
        if (inbox && row) fileInboxDocument(ctx, resource, inbox, row);
        newItems = addedItems(ctx.db, resource, stringOrNull(row?.sourceId), body);
        if (duplicateOf && row?.sourceId) copyProjectTeam(ctx, duplicateOf, String(row.sourceId));
        if (projectServiceList?.length && row?.sourceId) {
          setProjectServices(ctx, String(row.sourceId), projectServiceList);
          return getResource(ctx.db, resource, String(row.sourceId)) as Record<string, unknown>;
        }
        return row;
      }),
    );
    recordNewItems(ctx, newItems);
    // Client Access: a member who sees only specific clients keeps seeing a client they add.
    if (resource === "clients" && created?.sourceId) {
      const access = scopeOf(ctx).clientAccess;
      if (access?.mode === "specific" && ctx.session) {
        updateTeamMemberRecord(ctx.db, ctx.session.userSourceId, {
          clientAccess: {
            mode: "specific",
            clientIds: [...access.clientIds, String(created.sourceId)],
          },
        });
      }
    }
    ctx.services.recordEvent(`${resource}.create`, "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId: created?.sourceId ?? null,
      ...(inbox ? { inboxDocument: inbox } : {}),
      ...recordAudit(ctx.db, resource, stringOrNull(created?.sourceId), before),
      // A credit: "Email the client about this credit" (src/server/notifications).
      ...(resource === "creditNotes" && sendsClientNotification(body)
        ? { sendClientNotification: true }
        : {}),
    });
    data = created;
    if (resource === "retainers" && created?.sourceId) {
      const sourceId = String(created.sourceId);
      await catchUpRetainer(ctx, sourceId);
      data = getResource(ctx.db, resource, sourceId) ?? created;
    }
    // Client Access on a new project: "Email the client an invitation" (#554).
    if (sendClientInvite && clientAccessTurnedOn(null, created)) {
      const clientInvite = await sendProjectInvite(ctx, created as Record<string, unknown>);
      ctx.setStatus(201);
      return { ok: true as const, data, ...(clientInvite ? { clientInvite } : {}) };
    }
  } else if (resource === "auditLogs") {
    // History and Comments → Add Comment: an internal note on an invoice or estimate (#689).
    assertNotBusinessWide(ctx, resource);
    data = createDocumentNote(ctx, body);
  } else {
    throw new OpError(404, `Unknown resource '${resource}'`);
  }
  ctx.setStatus(201);
  return { ok: true as const, data };
}

export const UpdateResourceInput = z.object({
  resource: PathId,
  sourceId: PathId,
  body: JsonObject,
});

export const update = defineOp({
  access: "session",
  input: UpdateResourceInput,
  run: async (ctx, input) => {
    // Optimistic concurrency (src/shared/record-version.ts): an edit form sends the version it
    // loaded; a record that changed since is not overwritten.
    const { [EXPECTED_VERSION_KEY]: expected, ...body } = input.body;
    const resource = writableResource(input.resource);
    if (typeof expected === "string" && expected) {
      const current = getResource(ctx.db, resource, input.sourceId);
      if (current) {
        assertVisible(ctx, resource, current);
        if (recordVersion(current) !== expected)
          throw new OpError(409, editConflictMessage(resource), { conflict: true });
      }
    }
    const result = await updateResource(ctx, { ...input, body });
    const saved = result.data ? getResource(ctx.db, resource, input.sourceId) : undefined;
    return { ...result, ...(saved ? { version: recordVersion(saved) } : {}) };
  },
});

/** An expense accounts for one bank transaction. */
function assertExpenseUnmatched(db: DatabaseClient, expenseSourceId: string, txSourceId: string) {
  if (transactionsMatchedTo(db, "expense", expenseSourceId).some((id) => id !== txSourceId))
    throw new OpError(409, "That expense is already matched to another bank transaction");
}

async function updateResource(ctx: OpContext, input: z.infer<typeof UpdateResourceInput>) {
  const { db } = ctx;
  const resource = writableResource(input.resource);
  const { sourceId } = input;
  const existing = getResource(db, resource, sourceId);
  if (!existing) throw new OpError(404, "Not found");
  assertVisible(ctx, resource, existing);

  const body = scopeWriteBody(ctx, resource, stripProtectedKeys(input.body), existing);
  delete body.sourceId;
  const sendClientInvite = resource === "projects" && takeSendClientInvite(body);
  if (resource === "estimates") assertProposalImagesReadable(ctx, body);
  if (resource === "projects") checkProjectManager(ctx, body, existing as Record<string, unknown>);
  const projectServiceList = resource === "projects" ? takeProjectServiceIds(ctx, body) : null;
  if (setsDeleted(body)) {
    requirePermission(ctx, "DELETE", `/api/resources/${resource}/${encodeURIComponent(sourceId)}`);
    await removeResource(ctx, resource, sourceId);
    return { ok: true as const, data: getResource(db, resource, sourceId) };
  }
  const existingRecord = existing as Record<string, unknown>;
  if (resource === "clients") assertClientEmail(body);
  if (
    (resource === "invoices" || resource === "estimates") &&
    clientIdOf(body) !== null &&
    clientIdOf(body) !== stringOrNull(existingRecord.clientSourceId)
  )
    assertClientBillable(db, body);
  if (resource === "invoices") assertInvoiceWritable(existingRecord, input.body);
  if (resource === "payments") assertPaymentNotDeleted(existingRecord, input.body);
  const currentRaw = isRecord(existingRecord.rawJson) ? existingRecord.rawJson : {};

  if (resource === "bankConnections") {
    const raw = currentRaw as Record<string, unknown>;
    const feed = raw.provider === "plaid" || raw.provider === "simplefin";
    const current = stringOrNull(existingRecord.status);
    let status = current;
    if (body.status !== undefined && body.status !== current) {
      if (feed)
        throw new OpError(
          400,
          "A bank feed's status follows its connection: use Disconnect, Reconnect or Sync now.",
        );
      status = manualAccountStatus(body.status, current ?? "manual");
    }
    const currencyCode = stringOrNull(
      body.currencyCode ?? body.currency_code ?? existingRecord.currencyCode,
    );
    const accountType = stringOrNull(
      body.accountType ?? body.account_type ?? existingRecord.accountType,
    );
    assertAccountTypeChangeable(
      db,
      {
        sourceId,
        accountType: stringOrNull(existingRecord.accountType),
        rawJson: currentRaw,
      },
      accountType,
    );
    // Set on the Accounting page; it has no column of its own. It posts an opening entry (#757).
    const nextRaw = nextOpeningBalanceRaw(
      db,
      currentRaw as Record<string, unknown>,
      body,
      currencyCode,
      (message) => new OpError(400, message),
    );
    // The ledger account its transactions post to moves balances in the books, so it takes the
    // permission the chart of accounts does.
    let accountSourceId = stringOrNull(existingRecord.accountSourceId);
    const ledgerAccount =
      body.accountSourceId !== undefined ? body.accountSourceId : body.account_source_id;
    const credit = isCreditAccount(accountType, currentRaw);
    // A bank account that becomes a card (or the other way round) needs an account of its new kind.
    const kept = ledgerAccount === undefined || stringOrNull(ledgerAccount) === accountSourceId;
    // One it was given of its own and nothing else uses yet is swapped for one of the new kind (#832).
    let replaced: string | null = null;
    if (
      kept &&
      accountSourceId &&
      credit !== isCreditAccount(stringOrNull(existingRecord.accountType), currentRaw)
    ) {
      replaced = replaceableBankLedgerAccount(db, sourceId, accountSourceId);
      if (!replaced)
        throw new OpError(
          409,
          "Choose another Posts To account before you change the account type.",
        );
      accountSourceId = null;
    }
    if (!kept) {
      requirePermission(ctx, "POST", "/api/resources/journalEntryAccounts");
      accountSourceId = await asClientError(() =>
        checkedBankAccountMapping(db, ledgerAccount, credit),
      );
    }
    db.update(bankConnections)
      .set({
        institutionName: stringOrNull(
          body.institutionName ?? body.institution_name ?? existingRecord.institutionName,
        ),
        accountName: stringOrNull(
          body.accountName ?? body.account_name ?? existingRecord.accountName,
        ),
        accountMask: stringOrNull(
          body.accountMask ?? body.account_mask ?? existingRecord.accountMask,
        ),
        accountType,
        currencyCode,
        balance:
          body.balance !== undefined
            ? storedMoney(Number(body.balance) || 0, currencyCode)
            : stringOrNull(existingRecord.balance),
        status,
        accountSourceId,
        rawJson: { ...nextRaw, locallyUpdated: true },
      })
      .where(eq(bankConnections.sourceId, sourceId))
      .run();
    if (replaced) {
      removeBankLedgerAccount(db, replaced);
      giveNewBankAccountLedgerAccount(db, sourceId);
    }
    return { ok: true as const, data: getResource(db, "bankConnections", sourceId) };
  }

  if (resource === "bankTransactions") {
    assertBankTransactionUnlocked(db, sourceId);
    // Lock Date (#211): a line marked as owner's equity or a loan posts on its date; it may not
    // move out of, into or within the locked period.
    assertTransactionUnlocked(db, resource, sourceId);
    const newExpenseMatch = stringOrNull(body.matchedExpenseSourceId);
    if (!newExpenseMatch && bankTransactionPosts(db, sourceId))
      assertDateUnlocked(db, stringOrNull(body.date), "bank transaction");
    // In an account with its own ledger account any match posts, on both the old and the new date.
    const wasMatched = isBankTransactionMatched(db, sourceId);
    if (newExpenseMatch || wasMatched)
      for (const date of [
        wasMatched ? existingRecord.date : null,
        body.date ?? existingRecord.date,
      ])
        assertBankMatchUnlocked(db, {
          bankConnectionSourceId: stringOrNull(existingRecord.bankConnectionSourceId),
          date: stringOrNull(date),
        });
    // An expense match replaces any other match (payment, transfer, ...).
    if (newExpenseMatch && newExpenseMatch !== existingRecord.matchedExpenseSourceId)
      assertExpenseUnmatched(db, newExpenseMatch, sourceId);
    if (newExpenseMatch)
      db.delete(bankTransactionMatches)
        .where(eq(bankTransactionMatches.bankTransactionSourceId, sourceId))
        .run();
    db.update(bankTransactions)
      .set({
        date: stringOrNull(body.date ?? existingRecord.date),
        merchant: stringOrNull(body.merchant ?? existingRecord.merchant),
        description: stringOrNull(body.description ?? existingRecord.description),
        amount:
          body.amount !== undefined
            ? storedMoney(
                Number(body.amount) || 0,
                stringOrNull(body.currencyCode ?? existingRecord.currencyCode),
              )
            : stringOrNull(existingRecord.amount),
        currencyCode: stringOrNull(body.currencyCode ?? existingRecord.currencyCode),
        status: stringOrNull(body.status ?? existingRecord.status),
        matchedExpenseSourceId: stringOrNull(
          body.matchedExpenseSourceId ?? existingRecord.matchedExpenseSourceId,
        ),
        rawJson: { ...currentRaw, locallyUpdated: true },
      })
      .where(eq(bankTransactions.sourceId, sourceId))
      .run();
    return { ok: true as const, data: getResource(db, "bankTransactions", sourceId) };
  }

  if (isTypedResource(resource)) {
    // Lock Date: neither the date it has nor the date it would get may be in the locked period.
    assertTransactionUnlocked(db, resource, sourceId);
    const before = auditSnapshot(db, resource, sourceId);
    let newItems: string[] = [];
    // A project moved to a client in another currency: the unbilled expenses that stayed with the
    // old client (#660), said next to the record rather than in it (so not in its audit diff).
    let movedNote: {
      expensesKeptWithPreviousClient: unknown;
      timeKeptWithPreviousClient: unknown;
      recurringExpensesOnMove: unknown;
    } | null = null;
    const updated = await asClientError(() =>
      inTransaction(db, () => {
        let row = updateTypedResource(db, resource, sourceId, body);
        if (isRecord(row) && "expensesKeptWithPreviousClient" in row) {
          const {
            expensesKeptWithPreviousClient,
            timeKeptWithPreviousClient,
            recurringExpensesOnMove,
            ...rest
          } = row as Record<string, unknown>;
          movedNote = {
            expensesKeptWithPreviousClient,
            timeKeptWithPreviousClient,
            recurringExpensesOnMove,
          };
          row = rest as typeof row;
        }
        assertTransactionUnlocked(db, resource, sourceId);
        newItems = addedItems(db, resource, sourceId, body);
        if (projectServiceList) {
          setProjectServices(ctx, sourceId, projectServiceList);
          return getResource(db, resource, sourceId);
        }
        return row;
      }),
    );
    recordNewItems(ctx, newItems);
    const audited = recordAudit(db, resource, sourceId, before);
    ctx.services.recordEvent(`${resource}.update`, "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId,
      fields: Object.keys(body),
      ...audited,
      // Records outside the financial audit trail (clients, projects, ...): before and after of
      // what this save changed, so the Audit Log reads "Email: a → b" instead of a field list.
      ...(audited.audit || !isRecord(updated)
        ? {}
        : { changes: diffValues(existingRecord, updated as Record<string, unknown>) }),
    });
    // A template resumed or restored picks up from today, without billing the dates it missed (#325).
    if (
      (resource === "recurringProfiles" || resource === "invoiceProfiles") &&
      resumeTemplateSchedule(db, sourceId, existingRecord)
    )
      return { ok: true as const, data: getResource(db, resource, sourceId) ?? updated };
    // A deleted client restored: their templates and retainers skip the dates missed while deleted (#342).
    if (
      resource === "clients" &&
      Number(existingRecord?.visibilityState ?? 0) === 1 &&
      isRecord(updated) &&
      Number((updated as Record<string, unknown>).visibilityState ?? 0) !== 1
    ) {
      resumeClientTemplates(db, sourceId);
      resumeClientRetainers(db, sourceId);
    }
    // A retainer resumed or moved to an earlier start issues its started periods now too.
    if (resource === "retainers") {
      await catchUpRetainer(ctx, sourceId);
      return { ok: true as const, data: getResource(db, resource, sourceId) ?? updated };
    }
    // Client Access turned on: "Email the client an invitation" (#554).
    if (sendClientInvite && clientAccessTurnedOn(existingRecord, updated)) {
      const clientInvite = await sendProjectInvite(ctx, updated as Record<string, unknown>);
      return {
        ok: true as const,
        data: updated,
        ...(clientInvite ? { clientInvite } : {}),
        ...(movedNote as {
          expensesKeptWithPreviousClient: unknown;
          timeKeptWithPreviousClient: unknown;
          recurringExpensesOnMove: unknown;
        } | null),
      };
    }
    return {
      ok: true as const,
      data: updated,
      ...(movedNote as {
        expensesKeptWithPreviousClient: unknown;
        timeKeptWithPreviousClient: unknown;
        recurringExpensesOnMove: unknown;
      } | null),
    };
  }

  db.update(businessResources)
    .set({
      title: stringOrNull(body.title ?? body.organization ?? body.name ?? existingRecord.title),
      status: stringOrNull(body.status ?? existingRecord.status),
      type: stringOrNull(body.type ?? existingRecord.type),
      amount: stringOrNull(body.amount ?? existingRecord.amount),
      balance: stringOrNull(body.balance ?? existingRecord.balance),
      dueDate: stringOrNull(body.dueDate ?? existingRecord.dueDate),
      updatedAt: new Date().toISOString(),
      rawJson: { ...currentRaw, ...body, locallyUpdated: true },
    })
    .where(
      and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
    )
    .run();
  ctx.services.recordEvent(`${resource}.update`, "local-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    resource,
    sourceId,
    fields: Object.keys(body),
  });
  return { ok: true as const, data: getResource(db, resource, sourceId) };
}

/** An update that sets the deleted state (1) is a delete: same permission and guards as DELETE. */
const VISIBILITY_KEYS = new Set(["visibilityState", "visibility_state", "vis_state", "sourceId"]);

/**
 * An archived invoice is read-only: the only change it takes is being unarchived (or deleted).
 * Refuses (409) anything else, including a save from an edit page opened before it was archived.
 * Payments are recorded separately and still work: money can arrive for an archived invoice.
 */
export function assertInvoiceWritable(
  existing: Record<string, unknown>,
  body: Record<string, unknown>,
): void {
  if (Number(existing.visibilityState ?? 0) !== 2) return;
  if (Object.keys(body).every((key) => VISIBILITY_KEYS.has(key))) return;
  throw new OpError(
    409,
    `Invoice ${String(existing.invoiceNumber ?? existing.sourceId)} is archived, so it can't be edited. Unarchive it first.`,
  );
}

/**
 * A deleted payment takes no edits, only being restored: an edit from a page opened before someone
 * else deleted it is refused (409) instead of changing a payment nobody sees (#360).
 */
export function assertPaymentNotDeleted(
  existing: Record<string, unknown>,
  body: Record<string, unknown>,
): void {
  if (Number(existing.visibilityState ?? 0) !== 1) return;
  if (Object.keys(body).every((key) => VISIBILITY_KEYS.has(key))) return;
  throw new OpError(
    409,
    "This payment was deleted, so it can't be edited. Restore it first if it should still count.",
  );
}

function setsDeleted(body: Record<string, unknown>): boolean {
  return [body.visibilityState, body.visibility_state, body.vis_state].some(
    (v) => v === 1 || v === "1",
  );
}

export const remove = defineOp({
  access: "session",
  input: ResourceRefInput,
  run: (ctx, input) => removeResource(ctx, writableResource(input.resource), input.sourceId),
});

async function removeResource(
  ctx: OpContext,
  resource: ReturnType<typeof writableResource>,
  sourceId: string,
) {
  {
    const { db } = ctx;
    const existing = getResource(db, resource, sourceId);
    if (!existing) throw new OpError(404, "Not found");
    assertVisible(ctx, resource, existing);
    assertMayDelete(ctx, resource, existing);
    // Contractors only view their assigned projects; deleting one is a change too.
    scopeWriteBody(ctx, resource, {}, existing);
    const before = auditSnapshot(db, resource, sourceId);

    if (resource === "bankConnections") {
      // Its imported transactions, untouched auto-created expenses and stored credentials go too.
      await removeConnectionFor(ctx, sourceId);
    } else if (resource === "bankTransactions") {
      assertBankTransactionUnlocked(db, sourceId);
      assertTransactionUnlocked(db, resource, sourceId);
      forgetBankTransaction(db, sourceId);
      db.delete(bankTransactions).where(eq(bankTransactions.sourceId, sourceId)).run();
    } else if (isTypedResource(resource)) {
      assertTransactionUnlocked(db, resource, sourceId);
      // Repository errors keep their own status (e.g. 409 for an invoice that has payments).
      deleteTypedResource(db, resource, sourceId);
    } else {
      db.update(businessResources)
        .set({ status: "deleted", visibilityState: 1, updatedAt: new Date().toISOString() })
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .run();
    }
    ctx.services.recordEvent(`${resource}.delete`, "local-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId,
      ...recordAudit(db, resource, sourceId, before, "delete"),
    });
    return { ok: true as const };
  }
}

export const ResourceActionInput = z.object({
  resource: PathId,
  sourceId: PathId,
  action: z.string().min(1).max(100),
  body: JsonObject,
});

/**
 * Actions that only make sense on one kind of record. The role check runs against the URL's
 * resource, so without this an action could be sent through any URL the role may use (say,
 * convert_to_invoice through /api/resources/timeEntries/...).
 */
const ACTION_RESOURCES: Record<string, readonly string[]> = {
  accept: ["estimates"],
  decline: ["estimates"],
  convert_to_invoice: ["estimates"],
  convert_to_project: ["estimates"],
  apply_credit: ["invoices", "creditNotes"],
  refund_credit: ["creditNotes"],
  delete_refund: ["creditNotes"],
  generate_invoice: ["timeEntries", "projects", "retainers"],
  unbilled_summary: ["timeEntries"],
  generate_now: ["recurringProfiles"],
  invoice_excess: ["retainers"],
  mark_unbilled: ["timeEntries"],
  copy_previous_week: ["timeEntries"],
  send_reminder: ["invoices"],
  link_bill: ["billPayments"],
  keep_supplier_credit: ["billPayments"],
};

/** Every action executeResourceAction implements. Anything else is a 400, never a silent "success". */
export const KNOWN_ACTIONS = new Set([
  "send_by_email",
  "share_link",
  "mark_sent",
  "accept",
  "decline",
  "convert_to_invoice",
  // Handled in this op (src/server/ops/projects.ts).
  "convert_to_project",
  "duplicate",
  "archive",
  "restore",
  "undelete",
  "apply_credit",
  "refund_credit",
  "delete_refund",
  "start_timer",
  "stop_timer",
  "mark_billed",
  "generate_invoice",
  // Time Tracking → Generate Invoice's client step: each client's unbilled time and expenses.
  "unbilled_summary",
  "resolve_duplicate",
  // Handled in this op (src/server/recurring) and by the time-billing code.
  "generate_now",
  "invoice_excess",
  "mark_unbilled",
  // Time Tracking → Week → Copy Previous Week (src/server/repositories/time-copy.ts).
  "copy_previous_week",
  // A one-off late-payment reminder (src/server/reminders).
  "send_reminder",
  // Bills → Payments to review (#257): a stored bill payment that pays no bill.
  "link_bill",
  "keep_supplier_credit",
]);

/** Actions that bring back a deleted or archived record. */
const RESTORE_ACTIONS = new Set(["restore", "undelete"]);

/**
 * Actions refused on a transaction dated on or before Settings → Accounting → Lock Date. Refunds on a
 * credit are checked on the refund's own date instead (executeResourceAction), so a December refund
 * of a November credit can still be recorded or deleted once November is locked.
 */
const LOCKED_PERIOD_ACTIONS = new Set(["mark_sent", "undelete", "restore"]);

/** Actions that also write invoices, so they need the invoice permission as well as the URL's. */
const ACTION_ALSO_NEEDS: Record<string, [method: string, path: string]> = {
  convert_to_invoice: ["POST", "/api/resources/invoices"],
  convert_to_project: ["POST", "/api/resources/projects"],
  generate_invoice: ["POST", "/api/resources/invoices"],
  unbilled_summary: ["POST", "/api/resources/invoices"],
  apply_credit: ["PUT", "/api/resources/invoices/_"],
  generate_now: ["POST", "/api/resources/invoices"],
  invoice_excess: ["POST", "/api/resources/invoices"],
};

export const action = defineOp({
  access: "session",
  input: ResourceActionInput,
  run: async (ctx, input) => {
    const resource = writableResource(input.resource);
    if (!KNOWN_ACTIONS.has(input.action))
      throw new OpError(400, `Unknown action '${input.action}'`);
    const allowedOn = ACTION_RESOURCES[input.action];
    if (allowedOn && !allowedOn.includes(resource)) {
      throw new OpError(400, `The ${input.action} action isn't available for ${resource}`);
    }
    // A project manager invoices the projects they manage without the Invoices permission.
    const asManager =
      input.action === "generate_invoice" &&
      resource === "projects" &&
      invoicesAsProjectManager(ctx, input.sourceId);
    const alsoNeeds = ACTION_ALSO_NEEDS[input.action];
    if (alsoNeeds && !asManager) requirePermission(ctx, alsoNeeds[0], alsoNeeds[1]);
    let body = stripProtectedKeys(input.body);
    let expenseCounts: { expensesAdded: number; expensesOtherCurrency: number } | null = null;
    if (input.action === "generate_invoice" && resource === "projects") {
      const prepared = projectInvoiceBody(ctx, input.sourceId, body, asManager);
      body = prepared.body;
      expenseCounts = {
        expensesAdded: prepared.expensesAdded,
        expensesOtherCurrency: prepared.expensesOtherCurrency,
      };
    } else if (input.action === "generate_invoice" && resource === "timeEntries") {
      const prepared = clientInvoiceBody(ctx, body);
      body = prepared.body;
      if (prepared.expensesAdded || prepared.expensesOtherCurrency)
        expenseCounts = {
          expensesAdded: prepared.expensesAdded,
          expensesOtherCurrency: prepared.expensesOtherCurrency,
        };
    }
    if (input.action === "unbilled_summary") {
      // Read-only: what each client has to bill, for choosing whom to invoice. Like invoicing time
      // picked by client, it needs access to everyone's time.
      if (scopeOf(ctx).timeEntries !== "all")
        throw new OpError(403, "Invoicing time across entries needs access to everyone's time");
      return { ok: true, clients: unbilledByClient(ctx, body) };
    }
    if (input.action === "copy_previous_week") {
      // A member's own timesheet; members who see everyone's time can copy a team member's.
      const scope = scopeOf(ctx);
      const asked = stringOrNull(body.identitySourceId);
      // Only your own week, or (roles that see everyone's time) a team member's who isn't a contractor.
      assertTimeEntryMember(ctx, scope, { identitySourceId: asked });
      const own = scope.timeEntries === "own" || !asked || scope.ownerIds.has(asked);
      const result = copyPreviousWeek(ctx.db, {
        weekStart: String(body.weekStart ?? ""),
        ownerIds: own ? scope.ownerIds : new Set([asked!]),
        identitySourceId: own ? scope.userSourceId : asked!,
        canUseProject: (pid) => canSeeProject(scope, pid),
        actor: actorOf(ctx),
      });
      ctx.services.recordEvent("timeEntries.copy_previous_week", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        ok: result.ok,
        copied: result.ok ? result.copied : 0,
      });
      if (!result.ok) {
        ctx.setStatus(result.status);
        return { ok: false, error: result.error };
      }
      return result;
    }
    const existing = getResource(ctx.db, resource, input.sourceId);
    if (existing) {
      assertVisible(ctx, resource, existing);
      scopeWriteBody(ctx, resource, {}, existing);
    } else if (
      input.action === "start_timer" &&
      resource === "timeEntries" &&
      input.sourceId === "new"
    ) {
      // Starting a timer with the id "new" creates a new running entry: the same rules as a create.
      body = scopeWriteBody(ctx, resource, body);
    } else if (
      input.action === "generate_invoice" &&
      resource === "timeEntries" &&
      (input.sourceId === "all" || input.sourceId === "new")
    ) {
      // Invoicing time picked by client/project (or a list of ids) rather than one entry: only for
      // members who can see everyone's time; ids given in the body are checked one by one below.
      if (scopeOf(ctx).timeEntries !== "all")
        throw new OpError(403, "Invoicing time across entries needs access to everyone's time");
      assertClientRefsVisible(ctx, body);
    } else {
      throw new OpError(404, "Not found");
    }
    if (
      (input.action === "mark_billed" ||
        input.action === "generate_invoice" ||
        input.action === "mark_unbilled") &&
      Array.isArray(body.timeEntryIds ?? body.sourceIds)
    ) {
      for (const id of (body.timeEntryIds ?? body.sourceIds) as unknown[]) {
        assertVisible(ctx, resource, getResource(ctx.db, resource, String(id)));
      }
    }
    if (input.action === "convert_to_project")
      return convertEstimateToProject(ctx, input.sourceId, body);
    if (input.action === "generate_now") {
      // Recurring template → invoice now (src/server/recurring), dated today and delivered as the
      // template says (emailed or a draft; AutoPay charges the saved card).
      try {
        const issued = await generateNow(
          { db: ctx.db, sqlite: ctx.sqlite, stripe: getStripeCheckoutConfig(ctx) },
          input.sourceId,
          ctx.services.recordEvent,
        );
        ctx.services.recordEvent("recurringProfiles.generate_now", "local-action", {
          userSourceId: ctx.session?.userSourceId ?? null,
          sourceId: input.sourceId,
          invoiceSourceId: issued.invoiceSourceId,
        });
        return {
          ok: true,
          invoiceSourceId: issued.invoiceSourceId,
          // What happened to it: emailed, why not, and the AutoPay charge.
          sent: issued.sent,
          sendError: issued.sendError ?? null,
          autoBill: issued.autoBill ?? null,
          settledAtZero: issued.settledAtZero ?? false,
          data: issued.invoiceSourceId
            ? getResource(ctx.db, "invoices", issued.invoiceSourceId)
            : null,
        };
      } catch (err) {
        const { status, details } = err as { status?: number; details?: Record<string, unknown> };
        throw new OpError(
          typeof status === "number" ? status : 400,
          err instanceof Error ? err.message : String(err),
          details,
        );
      }
    }
    if (input.action === "send_reminder") {
      try {
        const email = await sendReminderNow(
          { db: ctx.db, sqlite: ctx.sqlite, appUrl: ctx.env.appUrl },
          input.sourceId,
          { toEmail: typeof body.toEmail === "string" ? body.toEmail : null },
        );
        ctx.services.recordEvent("invoices.send_reminder", "local-action", {
          userSourceId: ctx.session?.userSourceId ?? null,
          sourceId: input.sourceId,
        });
        return { ok: true, email, data: getResource(ctx.db, "invoices", input.sourceId) };
      } catch (err) {
        const { status, details } = err as { status?: number; details?: Record<string, unknown> };
        throw new OpError(
          typeof status === "number" ? status : 400,
          err instanceof Error ? err.message : String(err),
          details,
        );
      }
    }
    // Lock Date: actions that change a transaction in the locked period (sending a draft into the
    // books, bringing a deleted one back) are refused like an edit.
    if (LOCKED_PERIOD_ACTIONS.has(input.action))
      assertTransactionUnlocked(ctx.db, resource, input.sourceId);
    // The document's attachments go with the email, like FreshBooks includes them with the PDF.
    // On by default whenever the PDF is attached; `includeAttachments: false` leaves them out.
    const attachmentKind =
      resource === "invoices" ? "invoice" : resource === "estimates" ? "estimate" : null;
    const emailAttachments =
      input.action === "send_by_email" &&
      attachmentKind &&
      (body.includeAttachments ?? body.attachPdf ?? true) !== false
        ? await loadDocumentAttachments(ctx, attachmentKind, input.sourceId)
        : undefined;
    if (resource === "retainers" && input.action === "generate_invoice") {
      // The next retainer period, invoiced now (src/server/recurring/retainers.ts).
      const { early } = input.body as { early?: unknown };
      const result = await generateRetainerInvoice(
        { db: ctx.db, sqlite: ctx.sqlite },
        input.sourceId,
        { early },
      );
      ctx.services.recordEvent("retainers.generate_invoice", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: input.sourceId,
        ok: result.ok,
        invoiceSourceId: result.invoiceSourceId ?? null,
        // The invoice it made, for the audit trail.
        ...(result.ok
          ? recordAudit(ctx.db, "invoices", stringOrNull(result.invoiceSourceId), null)
          : {}),
      });
      if (!result.ok) ctx.setStatus(400);
      return result;
    }
    if (input.action === "invoice_excess") {
      // A period's excess hours at the excess rate, once the period has ended.
      const result = invoiceRetainerExcess(ctx.db, input.sourceId, {
        periodStart: (input.body as { periodStart?: unknown }).periodStart,
      });
      ctx.services.recordEvent("retainers.invoice_excess", "local-action", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: input.sourceId,
        ok: result.ok,
        invoiceSourceId: result.invoiceSourceId ?? null,
        // The invoice it made, for the audit trail.
        ...(result.ok
          ? recordAudit(ctx.db, "invoices", stringOrNull(result.invoiceSourceId), null)
          : {}),
      });
      if (!result.ok) ctx.setStatus(400);
      return result;
    }
    const before = auditSnapshot(ctx.db, resource, input.sourceId);
    const clientWasDeleted =
      resource === "clients" &&
      RESTORE_ACTIONS.has(input.action) &&
      Number(
        (getResource(ctx.db, resource, input.sourceId) as Record<string, unknown> | undefined)
          ?.visibilityState ?? 0,
      ) === 1;
    const templateBefore =
      (resource === "recurringProfiles" || resource === "invoiceProfiles") &&
      RESTORE_ACTIONS.has(input.action)
        ? (getResource(ctx.db, resource, input.sourceId) as Record<string, unknown> | undefined)
        : undefined;
    // Email errors (not configured 503 / invalid recipient 400 / delivery failure 502) keep their status.
    const result = await executeResourceAction(
      ctx.db,
      resource,
      input.sourceId,
      input.action,
      body,
      { actor: actorOf(ctx), emailAttachments },
    );
    // A restored template picks up from today, without billing the dates it missed (#325).
    if (templateBefore && result.ok) resumeTemplateSchedule(ctx.db, input.sourceId, templateBefore);
    if (clientWasDeleted && result.ok) {
      resumeClientTemplates(ctx.db, input.sourceId);
      resumeClientRetainers(ctx.db, input.sourceId);
    }
    ctx.services.recordEvent(`${resource}.${input.action}`, "local-action", {
      userSourceId: ctx.session?.userSourceId ?? null,
      resource,
      sourceId: input.sourceId,
      action: input.action,
      ok: result.ok,
      // What the action changed on this record (a restore, a status, an applied credit).
      ...(result.ok
        ? recordAudit(
            ctx.db,
            resource,
            input.sourceId,
            before,
            RESTORE_ACTIONS.has(input.action) ? "restore" : undefined,
          )
        : {}),
      // A record the action made (a duplicate, an invoice from an estimate or time): webhooks send its create event.
      createdSourceId: (result as { sourceId?: unknown }).sourceId ?? null,
      invoiceSourceId: (result as { invoiceSourceId?: unknown }).invoiceSourceId ?? null,
      // A credit refund: which one, and whether to email the client (src/server/notifications).
      ...(input.action === "refund_credit" && result.ok
        ? {
            refundId: (result as { refund?: { id?: unknown } }).refund?.id ?? null,
            ...(sendsClientNotification(body) ? { sendClientNotification: true } : {}),
          }
        : {}),
    });
    if (!result.ok) ctx.setStatus(400);
    if (expenseCounts && result.ok) Object.assign(result, expenseCounts);
    // A project manager made the draft but can't open invoices: they get its id, not the invoice.
    if (asManager) {
      const { data: _invoice, ...rest } = result as Record<string, unknown>;
      return { ...rest, ok: result.ok };
    }
    return result;
  },
});
