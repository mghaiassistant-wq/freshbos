/**
 * Applies the row-level rules of src/server/services/record-scope.ts to op input and output.
 * Used by the generic resources ops, the expense ops and the AI ops; the MCP tools run those same
 * ops, so REST, actions and MCP all get one behaviour.
 *
 * Records outside a member's scope answer 404 (not 403), so IDs of other people's records leak nothing.
 */
import { eq } from "drizzle-orm";
import { JSON_LIST_SQL, inJsonArray, jsonListParam } from "../../db/sql-lists";
import { projects, users } from "../../db/schema";
import {
  canSeeProject,
  canSeeRow,
  clientAllowed,
  clientLinkOf,
  CLIENT_LINKED_RESOURCES,
  isOwnTimeEntry,
  isUnscoped,
  pickedClient,
  ownsExpense,
  READ_ONLY_CLIENT_RESOURCES,
  recordScopeFor,
  SCOPED_RESOURCES,
} from "../services/record-scope";
import type { ClientParentTable, RecordScope } from "../services/record-scope";
import {
  isAccountEmailType,
  redactDocumentLinks,
  sentEmailModuleAllows,
} from "../../shared/account-emails";
import { listTeamMembers } from "../services/auth-service";
import { sessionOf } from "./domain-shared";
import { OpError } from "./types";
import type { OpContext } from "./types";

export function scopeOf(ctx: OpContext): RecordScope {
  const { member } = sessionOf(ctx);
  const user = ctx.db
    .select({ identityUuid: users.identityUuid })
    .from(users)
    .where(eq(users.sourceId, member.userSourceId))
    .get();
  const ownerIds = [member.userSourceId, user?.identityUuid].filter((v): v is string => Boolean(v));
  // The projects this member manages (Projects → Edit → Project manager).
  const managed = ownerIds.length
    ? ctx.db
        .select({ sourceId: projects.sourceId })
        .from(projects)
        .where(inJsonArray(projects.projectManagerId, ownerIds))
        .all()
        .map((p) => p.sourceId)
    : [];
  return recordScopeFor(member, [user?.identityUuid], managed);
}

function expenseOwnedLookup(ctx: OpContext, scope: RecordScope) {
  const cache = new Map<string, boolean>();
  return (expenseSourceId: string) => {
    let owned = cache.get(expenseSourceId);
    if (owned === undefined) {
      const row = ctx.sqlite
        .prepare("SELECT staff_source_id FROM expenses WHERE source_id = ?")
        .get(expenseSourceId) as Record<string, unknown> | undefined;
      owned = Boolean(row) && ownsExpense(scope, row!);
      cache.set(expenseSourceId, owned);
    }
    return owned;
  };
}

/**
 * The clients tied to a member's work: clients of the projects they're assigned to, and of the
 * time entries and expenses they logged (directly, or through the entry's project).
 */
export function relatedClientIds(ctx: OpContext, scope: RecordScope): Set<string> {
  const owners = [...scope.ownerIds];
  const projects = [...scope.assignedProjectIds, ...scope.managedProjectIds];
  // Each list is one JSON parameter: Durable Object SQLite allows 100 bound parameters per statement.
  const rows = ctx.sqlite
    .prepare(
      `SELECT client_source_id AS id FROM projects WHERE source_id IN ${JSON_LIST_SQL}
       UNION SELECT client_source_id FROM time_entries WHERE identity_source_id IN ${JSON_LIST_SQL}
       UNION SELECT p.client_source_id FROM time_entries t JOIN projects p ON p.source_id = t.project_source_id
         WHERE t.identity_source_id IN ${JSON_LIST_SQL}
       UNION SELECT client_source_id FROM expenses WHERE staff_source_id IN ${JSON_LIST_SQL}`,
    )
    .all(
      jsonListParam(projects),
      jsonListParam(owners),
      jsonListParam(owners),
      jsonListParam(owners),
    ) as Array<{ id: string | null }>;
  return new Set(rows.map((r) => r.id).filter((id): id is string => Boolean(id)));
}

function clientRelatedLookup(ctx: OpContext, scope: RecordScope) {
  let ids: Set<string> | null = null;
  return (clientSourceId: string) => {
    if (scope.clients === "all") return true;
    ids ??= relatedClientIds(ctx, scope);
    return ids.has(clientSourceId) || pickedClient(scope, clientSourceId);
  };
}

const PARENT_TABLES: Record<ClientParentTable, true> = {
  invoices: true,
  estimates: true,
  credit_notes: true,
  projects: true,
  expenses: true,
};

/** The client of a parent record (an invoice of a line, the project of a time entry, ...), cached. */
function parentClientLookup(ctx: OpContext) {
  const cache = new Map<string, string | null>();
  return (table: ClientParentTable, sourceId: string): string | null => {
    if (!PARENT_TABLES[table]) return null;
    const key = `${table}:${sourceId}`;
    if (!cache.has(key)) {
      const row = ctx.sqlite
        .prepare(`SELECT client_source_id AS id FROM ${table} WHERE source_id = ?`)
        .get(sourceId) as { id: string | null } | undefined;
      cache.set(key, row?.id ?? null);
    }
    return cache.get(key) ?? null;
  };
}

/**
 * Client Access check for rows of `resource`: true when the row's client (its own, or its parent's)
 * is one the member may see, or it has none.
 */
function clientAccessLookup(ctx: OpContext, scope: RecordScope) {
  const parentClient = parentClientLookup(ctx);
  return (resource: string, row: Record<string, unknown>): boolean => {
    if (!scope.clientAccess || !CLIENT_LINKED_RESOURCES.has(resource)) return true;
    const link = clientLinkOf(resource, row);
    if (link.kind === "client") return clientAllowed(scope, link.clientSourceId);
    if (link.kind === "parent")
      return clientAllowed(scope, link.sourceId ? parentClient(link.table, link.sourceId) : null);
    return true;
  };
}

/**
 * Whether Client Access lets the member see a client's records (always true for members who see
 * every client). For ops that work on one client or a record they've already loaded.
 */
export function canSeeClient(ctx: OpContext, clientSourceId: string | null | undefined): boolean {
  if (!ctx.session) return true;
  return clientAllowed(scopeOf(ctx), clientSourceId ? String(clientSourceId) : null);
}

/**
 * A predicate for reports and the dashboard: whether rows of this client may be counted, or null
 * when the member sees every client (no filtering needed).
 */
export function clientFilterOf(
  ctx: OpContext,
): ((clientSourceId: string | null) => boolean) | null {
  if (!ctx.session) return null;
  const scope = scopeOf(ctx);
  if (!scope.clientAccess) return null;
  return (clientSourceId) => clientAllowed(scope, clientSourceId);
}

/**
 * Invite, password reset and sign-in emails (src/shared/account-emails.ts) are shown only to
 * owners: they're about who can get into the account, whatever module the member can see.
 * Agreement emails (#361) need the module agreements sit in (Estimates), as /api/agreements does:
 * they carry the agreement's title, its signers and its text.
 */
export function canSeeSentEmail(ctx: OpContext, row: unknown): boolean {
  if (!ctx.session || ctx.session.member.role === "owner") return true;
  if (!isRecord(row)) return false;
  const type = String(row.entityType ?? row.entity_type ?? "") || null;
  if (isAccountEmailType(type)) return false;
  // Every other email needs the module of the document it belongs to (sentEmailModuleAllows):
  // invoice emails need Invoices, whichever page lists them (Clients → Sent Emails included).
  return sentEmailModuleAllows(type, ctx.session.member.permissions.modules);
}

/**
 * A sent email as this member may read it: links in its body that open a document they can't see
 * without signing in are removed (redactDocumentLinks). Owners see it as stored.
 */
export function visibleSentEmail<T>(ctx: OpContext, row: T): T {
  if (!ctx.session || ctx.session.member.role === "owner" || !isRecord(row)) return row;
  const modules = ctx.session.member.permissions.modules;
  const out: Record<string, unknown> = { ...row };
  for (const k of ["body", "bodyHtml", "body_html", "message", "previewUrl", "preview_url"])
    if (typeof out[k] === "string") out[k] = redactDocumentLinks(out[k] as string, modules);
  if (isRecord(out.rawJson)) {
    const raw: Record<string, unknown> = { ...out.rawJson };
    for (const k of ["body", "message", "body_html", "bodyHtml"])
      if (typeof raw[k] === "string") raw[k] = redactDocumentLinks(raw[k] as string, modules);
    out.rawJson = raw;
  }
  return out as T;
}

/** Drops the rows of `resource` the member may not see. */
export function filterVisible<T>(ctx: OpContext, resource: string, rows: T): T {
  if (resource === "sentEmails" && Array.isArray(rows))
    rows = rows.filter((row) => canSeeSentEmail(ctx, row)) as T;
  if (!SCOPED_RESOURCES.has(resource) || !Array.isArray(rows)) return rows;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return rows;
  const owned = expenseOwnedLookup(ctx, scope);
  const related = clientRelatedLookup(ctx, scope);
  const access = clientAccessLookup(ctx, scope);
  return rows.filter(
    (row) =>
      canSeeRow(scope, resource, row as Record<string, unknown>, owned, related) &&
      access(resource, row as Record<string, unknown>),
  ) as T;
}

/**
 * A delete by a member without Delete Records: allowed only for their own time entry, or their own
 * expense that isn't on an invoice (FreshBooks: employees manage only their own time and expenses). Every
 * other delete needs the capability. The API check lets these requests through to here
 * (OWN_WORK_DELETE in src/shared/api-permissions.ts).
 */
export function assertMayDelete(ctx: OpContext, resource: string, row: unknown): void {
  const perms = ctx.session?.member.permissions;
  if (!perms || perms.capabilities.canDeleteRecords) return;
  const denied = new OpError(
    403,
    `Role '${perms.role}' does not have permission to delete records`,
  );
  if (!isRecord(row)) throw denied;
  const scope = scopeOf(ctx);
  if (resource === "timeEntries") {
    // Billed time is refused by the delete itself (409), for every role.
    if (!isOwnTimeEntry(scope, row)) throw denied;
    return;
  }
  if (resource === "expenses") {
    const staff = row.staffSourceId ?? row.staff_source_id;
    if (staff === null || staff === undefined || !scope.ownerIds.has(String(staff))) throw denied;
    if (Number(row.status) === 2 || row.invoiceSourceId || row.invoice_source_id)
      throw new OpError(409, "This expense is on an invoice, so it can't be deleted");
    return;
  }
  throw denied;
}

/** 404 when the record exists but is outside the member's scope. */
export function assertVisible(ctx: OpContext, resource: string, row: unknown): void {
  if (resource === "sentEmails" && !canSeeSentEmail(ctx, row)) throw new OpError(404, "Not found");
  if (!SCOPED_RESOURCES.has(resource) || !row || typeof row !== "object") return;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return;
  if (
    !canSeeRow(
      scope,
      resource,
      row as Record<string, unknown>,
      expenseOwnedLookup(ctx, scope),
      clientRelatedLookup(ctx, scope),
    ) ||
    !clientAccessLookup(ctx, scope)(resource, row as Record<string, unknown>)
  ) {
    throw new OpError(404, "Not found");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyValue(body: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  for (const k of keys) {
    if (body[k] !== undefined) return body[k] === null || body[k] === "" ? null : String(body[k]);
  }
  return undefined;
}

/**
 * Checks (and where needed rewrites) the body of a create or update on a scoped resource:
 * - members limited to their own time see only their own entries, so they can't log time for
 *   someone else: the entry is always theirs.
 * - members who see only their assigned projects can only log time on those (an entry already on a
 *   project they've since been taken off may keep it), and can't add projects or change their
 *   settings unless they manage the project (#681).
 * - child rows of an expense (taxes, attachments) need the expense to be in scope.
 * `existing` is the record being changed (omitted for a create). Returns the body to use.
 */
export function scopeWriteBody(
  ctx: OpContext,
  resource: string,
  body: Record<string, unknown>,
  existing?: unknown,
): Record<string, unknown> {
  if (!SCOPED_RESOURCES.has(resource)) return body;
  const scope = scopeOf(ctx);
  if (resource === "timeEntries") assertTimeEntryMember(ctx, scope, body, existing);
  if (isUnscoped(scope)) return body;
  // The repository also accepts the body wrapped as { time_entry: {...} }: check what it will use.
  const wrapped = resource === "timeEntries" && isRecord(body.time_entry);
  const out: Record<string, unknown> = wrapped
    ? { ...(body.time_entry as Record<string, unknown>) }
    : { ...body };

  // A contractor only views their projects, unless they're the project's manager (FreshBooks: the
  // project manager can edit the project).
  const managedTarget =
    resource === "projects"
      ? isRecord(existing)
        ? bodyValue(existing, "sourceId", "source_id")
        : undefined
      : bodyValue(out, "projectSourceId", "project_source_id", "project_id");
  const manages = Boolean(managedTarget && scope.managedProjectIds.has(managedTarget));
  if (resource === "projects" && scope.projects === "assigned" && !existing) {
    throw new OpError(
      403,
      "Your role works on the projects it's assigned to; an owner, admin or manager adds new ones",
    );
  }
  if (resource === "projectServices" && scope.projects === "assigned") {
    const projectId = bodyValue(out, "projectSourceId", "project_source_id", "project_id");
    if (projectId && !canSeeProject(scope, projectId)) throw new OpError(404, "Project not found");
  }
  // Members who see only their assigned projects (employees, contractors) view them and track time
  // on them; the project's rate, billing method, client, services and archiving are for owners,
  // admins and managers, or the project's own manager (FreshBooks; #681). Comments and files have
  // their own endpoints.
  if (
    (resource === "projects" || resource === "projectServices") &&
    (scope.projectsReadOnly || scope.projects === "assigned") &&
    !manages
  ) {
    throw new OpError(
      403,
      scope.projectsReadOnly
        ? "Your role can view its assigned projects but not change them"
        : "Your role can view its projects and track time on them; an owner, admin or manager changes their settings",
    );
  }

  if (READ_ONLY_CLIENT_RESOURCES.has(resource) && scope.clients === "related") {
    throw new OpError(403, "Your role can view the clients you work with but not change them");
  }

  if (resource === "timeEntries") {
    if (scope.timeEntries === "own") {
      // assertTimeEntryMember refused anyone else's id: their own entry stays theirs, and a
      // project manager changing a team member's entry leaves it that member's.
      delete out.identity_id;
      if (isRecord(existing)) {
        delete out.identitySourceId;
      } else {
        out.identitySourceId = scope.userSourceId;
      }
    }
    const projectId = bodyValue(out, "projectSourceId", "project_id");
    const current = isRecord(existing)
      ? bodyValue(existing, "projectSourceId", "project_source_id")
      : undefined;
    if (projectId && projectId !== current && !canSeeProject(scope, projectId)) {
      throw new OpError(403, "You can only log time on projects you're assigned to");
    }
  }

  if (resource === "expenseTaxes" || resource === "expenseAttachments") {
    const expenseId = bodyValue(out, "expenseSourceId", "expense_source_id");
    if (expenseId && !expenseOwnedLookup(ctx, scope)(expenseId))
      throw new OpError(404, "Expense not found");
  }

  if (CLIENT_LINKED_RESOURCES.has(resource))
    assertClientRefsVisible(ctx, out, { scope, skipClient: resource === "clients" });

  return out;
}

/**
 * Who a time entry is logged for (FreshBooks: owners, admins and managers log and edit time for
 * their team, https://support.freshbooks.com/hc/en-us/articles/360004025971, "except contractors,
 * who can only edit their own time", https://support.freshbooks.com/hc/en-us/articles/115002137288):
 * - members limited to their own time can only name themselves: anyone else is a 403;
 * - everyone else can name an active (or invited) member of the team who isn't a contractor.
 * An update that keeps the entry's member is fine (a member who has since left, or a project
 * manager editing a teammate's entry). Exported for copy_previous_week.
 */
export function assertTimeEntryMember(
  ctx: OpContext,
  scope: RecordScope,
  body: Record<string, unknown>,
  existing?: unknown,
): void {
  const fields = isRecord(body.time_entry) ? body.time_entry : body;
  const asked = bodyValue(fields, "identitySourceId", "identity_id");
  if (!asked || scope.ownerIds.has(asked)) return;
  if (isRecord(existing) && bodyValue(existing, "identitySourceId", "identity_source_id") === asked)
    return;
  if (scope.timeEntries === "own") throw new OpError(403, "You can only log your own time");
  const active = listTeamMembers(ctx.db).filter((m) => m.active);
  const identityUuid = new Map<string, string>();
  const userIds = active.map((m) => m.userSourceId).filter(Boolean);
  if (userIds.length) {
    for (const u of ctx.db
      .select({ sourceId: users.sourceId, identityUuid: users.identityUuid })
      .from(users)
      .where(inJsonArray(users.sourceId, userIds))
      .all())
      if (u.identityUuid) identityUuid.set(u.sourceId, u.identityUuid);
  }
  const member = active.find(
    (m) =>
      m.userSourceId === asked ||
      m.sourceId === asked ||
      identityUuid.get(m.userSourceId) === asked,
  );
  if (!member) throw new OpError(400, "Time can only be logged for an active member of your team");
  if (member.role === "contractor")
    throw new OpError(403, "Contractors log their own time, so time can't be logged for them");
}

/**
 * Client Access: a record can't be put on (or moved to) a client the member can't see, nor added
 * under or linked to a record (an invoice, a project, an expense, ...) of such a client. 404s, so
 * ids of hidden clients' records leak nothing.
 */
export function assertClientRefsVisible(
  ctx: OpContext,
  body: Record<string, unknown>,
  opts: { scope?: RecordScope; skipClient?: boolean } = {},
): void {
  if (!ctx.session) return;
  const scope = opts.scope ?? scopeOf(ctx);
  if (!scope.clientAccess) return;
  if (!opts.skipClient) {
    const clientId = bodyValue(body, ...CLIENT_KEYS);
    if (clientId && !clientAllowed(scope, clientId)) throw new OpError(404, "Client not found");
  }
  const parentClient = parentClientLookup(ctx);
  for (const [table, keys] of PARENT_KEYS) {
    const id = bodyValue(body, ...keys);
    if (id && !clientAllowed(scope, parentClient(table, id))) throw new OpError(404, "Not found");
  }
}

const CLIENT_KEYS = ["clientSourceId", "client_source_id", "customerid", "clientid", "client_id"];

/** Body keys that point at a record carrying a client, and that record's table. */
const PARENT_KEYS: Array<[ClientParentTable, string[]]> = [
  ["invoices", ["invoiceSourceId", "invoice_source_id", "invoiceid", "invoice_id"]],
  ["estimates", ["estimateSourceId", "estimate_source_id", "estimateid", "estimate_id"]],
  ["credit_notes", ["creditNoteSourceId", "credit_note_source_id", "creditid"]],
  ["projects", ["projectSourceId", "project_source_id", "projectid", "project_id"]],
  ["expenses", ["expenseSourceId", "expense_source_id", "expenseid", "expense_id"]],
];

/** For ops that work across every expense (AI categorization): only members who see all expenses. */
export function requireAllExpenses(ctx: OpContext): void {
  const scope = scopeOf(ctx);
  // Client Access: expenses of hidden clients are part of "every expense" too.
  if (scope.expenses !== "all" || scope.clientAccess) {
    throw new OpError(
      403,
      "This works on every expense in the business, so it's limited to roles that can see them all",
    );
  }
}

/** SQL fragment + params limiting `alias`.staff_source_id to the member's own expenses, or null for everyone. */
export function ownExpensesSql(
  ctx: OpContext,
  alias: string,
): { clause: string; params: string[] } | null {
  const scope = scopeOf(ctx);
  if (scope.expenses === "all") return null;
  const ids = [...scope.ownerIds];
  return { clause: `${alias}.staff_source_id IN ${JSON_LIST_SQL}`, params: [jsonListParam(ids)] };
}

/**
 * SQL fragment + params limiting a client column to the clients the member's Client Access lets
 * them see (rows with no client pass), or null when they see every client.
 */
export function clientAccessSql(
  ctx: OpContext,
  column: string,
): { clause: string; params: string[] } | null {
  if (!ctx.session) return null;
  const access = scopeOf(ctx).clientAccess;
  if (!access) return null;
  // The list is one JSON parameter: Durable Object SQLite allows 100 bound parameters per statement.
  const ids = access.clientIds;
  if (access.mode === "specific") {
    return ids.length
      ? {
          clause: `(${column} IS NULL OR ${column} = '' OR ${column} IN ${JSON_LIST_SQL})`,
          params: [jsonListParam(ids)],
        }
      : { clause: `(${column} IS NULL OR ${column} = '')`, params: [] };
  }
  return {
    clause: `(${column} IS NULL OR ${column} NOT IN ${JSON_LIST_SQL})`,
    params: [jsonListParam(ids)],
  };
}

/** Expenses the member may see (alias.staff_source_id and alias.client_source_id), or null for all. */
export function scopedExpensesSql(
  ctx: OpContext,
  alias: string,
): { clause: string; params: string[] } | null {
  const parts = [
    ownExpensesSql(ctx, alias),
    clientAccessSql(ctx, `${alias}.client_source_id`),
  ].filter((p): p is { clause: string; params: string[] } => p !== null);
  if (!parts.length) return null;
  return {
    clause: parts.map((p) => p.clause).join(" AND "),
    params: parts.flatMap((p) => p.params),
  };
}
