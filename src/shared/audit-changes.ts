/**
 * Field-level audit trail for financial records (#171): the shape stored in an `app_events`
 * payload's `audit` key, and how it reads in the Audit Log report and a record's history.
 *
 * Each change to an invoice, estimate, payment, credit, expense, bill, bill payment, journal entry,
 * other income, tax payment, time entry or recurring template (and their lines, each by position,
 * with its category, amounts and taxes) says what kind of change it was
 * (created, edited, deleted, restored) and the value of every accounting field before and after:
 * amounts, dates, taxes, accounts, client and status. Taken in order, a record's events rebuild
 * every version it had. Only named fields are kept (src/server/audit/record-changes.ts): accounting
 * fields, notes and terms, never raw JSON or credentials.
 */

export type AuditAction = "create" | "update" | "delete" | "restore";

export type AuditValue = string | number | boolean | null;

/** One field that changed: its value before and after. `null` means it had none. */
export type AuditFieldChange = { field: string; from: AuditValue; to: AuditValue };

export type RecordAudit = {
  action: AuditAction;
  /** The record type (`expenses`, `invoices`, ...), as in /api/resources/:resource. */
  resource: string;
  sourceId: string;
  /** Empty for a save that changed nothing. */
  changes: AuditFieldChange[];
};

export const AUDIT_ACTION_LABELS: Record<AuditAction, string> = {
  create: "Created",
  update: "Edited",
  delete: "Deleted",
  restore: "Restored",
};

/** Singular names of the audited record types. */
export const AUDIT_RESOURCE_LABELS: Record<string, string> = {
  invoices: "Invoice",
  invoiceLines: "Invoice line",
  estimates: "Estimate",
  estimateLines: "Estimate line",
  payments: "Payment",
  creditNotes: "Credit",
  creditNoteLines: "Credit line",
  expenses: "Expense",
  expenseTaxes: "Expense tax",
  bills: "Bill",
  billLines: "Bill line",
  billPayments: "Bill payment",
  manualJournalEntries: "Journal entry",
  journalEntryDetails: "Journal entry line",
  otherIncomes: "Other income",
  otherIncome: "Other income",
  taxPayments: "Tax payment",
  recurringProfiles: "Recurring template",
  timeEntries: "Time entry",
};

const FIELD_LABELS: Record<string, string> = {
  amount: "Amount",
  subtotalAmount: "Subtotal",
  totalDebit: "Total debit",
  totalCredit: "Total credit",
  taxTotal: "Tax total",
  paidAmount: "Paid",
  remainingAmount: "Remaining",
  discountValue: "Discount %",
  discountTotal: "Discount",
  depositAmount: "Deposit",
  markupPercent: "Markup %",
  date: "Date",
  createDate: "Issue date",
  issueDate: "Issue date",
  dueDate: "Due date",
  userEnteredDate: "Date",
  startedAt: "Started",
  periodStart: "Period start",
  periodEnd: "Period end",
  duration: "Duration (seconds)",
  currencyCode: "Currency",
  status: "Status",
  visibilityState: "State",
  clientSourceId: "Client ID",
  organization: "Client",
  vendor: "Merchant",
  vendorSourceId: "Vendor ID",
  sourceName: "Source",
  categorySourceId: "Category ID",
  categoryName: "Category",
  category: "Category",
  accountSourceId: "Account ID",
  accountName: "Account",
  subAccountSourceId: "Sub-account ID",
  projectSourceId: "Project ID",
  serviceSourceId: "Service ID",
  taskSourceId: "Task ID",
  identitySourceId: "Team member ID",
  invoiceSourceId: "Invoice ID",
  billSourceId: "Bill ID",
  creditNoteSourceId: "Credit ID",
  invoiceNumber: "Invoice number",
  estimateNumber: "Estimate number",
  creditNumber: "Credit number",
  billNumber: "Bill number",
  creditType: "Credit type",
  type: "Method",
  paymentType: "Method",
  billable: "Billable",
  billed: "Billed",
  accepted: "Accepted",
  invoiced: "Invoiced",
  isCogs: "Cost of goods sold",
  name: "Name",
  description: "Description",
  quantity: "Quantity",
  unitCostAmount: "Rate",
  debit: "Debit",
  credit: "Credit",
  taxName: "Tax",
  taxName1: "Tax 1",
  taxName2: "Tax 2",
  taxRate1: "Tax 1 %",
  taxRate2: "Tax 2 %",
  taxPercent: "Tax %",
  percent: "Tax %",
  taxAmount: "Tax amount",
  taxAmount1: "Tax 1 amount",
  taxAmount2: "Tax 2 amount",
  reference: "Reference",
  nextDate: "Next issue date",
  frequency: "Frequency",
  occurrences: "Occurrences",
  autoBill: "Auto-bill",
  profileNumber: "Template number",
  notes: "Notes",
  note: "Note",
  terms: "Terms",
};

const LIST_LABELS: Record<string, string> = {
  lines: "Line",
  taxes: "Tax",
};

function humanize(key: string): string {
  const id = key.endsWith("SourceId");
  const words = (id ? key.slice(0, -"SourceId".length) : key)
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1) + (id ? " ID" : "");
}

/** "amount" → "Amount"; "lines.2.unitCostAmount" → "Line 2 · Rate". */
export function auditFieldLabel(field: string): string {
  const parts = field.split(".");
  if (parts.length === 3) {
    const [list, n, key] = parts as [string, string, string];
    return `${LIST_LABELS[list] ?? humanize(list)} ${n} · ${FIELD_LABELS[key] ?? humanize(key)}`;
  }
  return FIELD_LABELS[field] ?? humanize(field);
}

const LONG_TEXT_FIELDS = new Set(["notes", "note", "terms"]);

const VISIBILITY: Record<string, string> = { "0": "Active", "1": "Deleted", "2": "Archived" };

export function formatAuditValue(field: string, value: AuditValue): string {
  if (value === null || value === "") return "(none)";
  if (field === "visibilityState") return VISIBILITY[String(value)] ?? String(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const text = String(value);
  // Notes can be long: the stored value is whole, the line shows the start of it.
  if (LONG_TEXT_FIELDS.has(field) && text.length > 120) return `"${text.slice(0, 117)}…"`;
  return LONG_TEXT_FIELDS.has(field) ? `"${text}"` : text;
}

export function describeAuditChange(c: AuditFieldChange): string {
  return `${auditFieldLabel(c.field)}: ${formatAuditValue(c.field, c.from)} → ${formatAuditValue(c.field, c.to)}`;
}

/** A save that changed none of the tracked fields (accounting fields, notes and terms). */
export const NO_TRACKED_CHANGES = "Saved; no tracked fields changed";

/** One line for a report or history: "Edited: Amount: 100.00 → 140.00; Date: …". */
export function describeAudit(audit: RecordAudit): string {
  const label = AUDIT_ACTION_LABELS[audit.action];
  if (audit.changes.length === 0) return audit.action === "update" ? NO_TRACKED_CHANGES : label;
  // A new record lists what it was created with; a deleted one, what it had.
  const shown =
    audit.action === "create"
      ? audit.changes.map((c) => `${auditFieldLabel(c.field)}: ${formatAuditValue(c.field, c.to)}`)
      : audit.action === "delete" && audit.changes.every((c) => c.to === null)
        ? audit.changes.map(
            (c) => `${auditFieldLabel(c.field)}: ${formatAuditValue(c.field, c.from)}`,
          )
        : audit.changes.map(describeAuditChange);
  return `${label}: ${shown.join("; ")}`;
}

function isAuditValue(v: unknown): v is AuditValue {
  return v === null || ["string", "number", "boolean"].includes(typeof v);
}

/** The `audit` of an event payload, or null when it has none (or it isn't well formed). */
export function readAudit(payload: unknown): RecordAudit | null {
  if (!payload || typeof payload !== "object") return null;
  const a = (payload as Record<string, unknown>).audit;
  if (!a || typeof a !== "object") return null;
  const { action, resource, sourceId, changes } = a as Record<string, unknown>;
  if (
    typeof action !== "string" ||
    !(action in AUDIT_ACTION_LABELS) ||
    typeof resource !== "string" ||
    !Array.isArray(changes)
  )
    return null;
  return {
    action: action as AuditAction,
    resource,
    sourceId: String(sourceId ?? ""),
    changes: changes.filter(
      (c): c is AuditFieldChange =>
        !!c &&
        typeof c === "object" &&
        typeof (c as AuditFieldChange).field === "string" &&
        isAuditValue((c as AuditFieldChange).from) &&
        isAuditValue((c as AuditFieldChange).to),
    ),
  };
}

/** Keys whose values are never written to the audit log (only that they changed). */
const HIDDEN_VALUE_KEY =
  /(pass|password|secret|apikey|token|privatekey|credentials?|signingkey|webhooksecret)$/i;

/** Keys that are bookkeeping, not something a person changed. */
const SKIPPED_KEYS = new Set(["rawJson", "raw_json", "updatedAt", "updated_at", "id", "sourceId"]);

function plainValue(key: string, value: unknown): AuditValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (key === "clientAccess" && typeof value === "object") {
    const { mode, clientIds } = value as { mode?: unknown; clientIds?: unknown };
    const n = Array.isArray(clientIds) ? clientIds.length : 0;
    if (mode === "specific") return `Only specific clients (${n})`;
    return n ? `All clients except ${n}` : "All clients";
  }
  if (Array.isArray(value) && value.every((v) => ["string", "number"].includes(typeof v)))
    return value.join(", ") || null;
  try {
    const json = JSON.stringify(value);
    return json.length > 160 ? `${json.slice(0, 157)}…` : json;
  } catch {
    return null;
  }
}

/**
 * The fields that differ between two versions of a record or a settings section, for an event's
 * `changes` (shown in the Audit Log as "Field: before → after"). Credential-like keys show only
 * that they changed. `keys` limits the comparison (default: every key of either side).
 */
export function diffValues(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
  keys?: readonly string[],
): AuditFieldChange[] {
  const all = keys ?? [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changes: AuditFieldChange[] = [];
  for (const key of all) {
    if (SKIPPED_KEYS.has(key)) continue;
    const from = plainValue(key, before?.[key]);
    const to = plainValue(key, after?.[key]);
    if (from === to) continue;
    if (HIDDEN_VALUE_KEY.test(key.replaceAll(/[_-]/g, ""))) {
      changes.push({
        field: key,
        from: from === null ? null : "(hidden)",
        to: to === null ? null : "(hidden, changed)",
      });
      continue;
    }
    changes.push({ field: key, from, to });
  }
  return changes;
}

const PAYLOAD_SKIPPED = new Set(["userSourceId", "via", "changes", "audit"]);

/**
 * The Details column of the Audit Log for an event that isn't a financial record change: its
 * `changes` as "Field: before → after", else its payload as "Label: value" pairs (never raw JSON).
 */
export function describeEventPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const p = payload as Record<string, unknown>;
  const parts: string[] = [];
  if (Array.isArray(p.changes)) {
    const changes = p.changes.filter(
      (c): c is AuditFieldChange =>
        !!c &&
        typeof c === "object" &&
        typeof (c as AuditFieldChange).field === "string" &&
        isAuditValue((c as AuditFieldChange).from) &&
        isAuditValue((c as AuditFieldChange).to),
    );
    parts.push(
      changes.length ? changes.map(describeAuditChange).join("; ") : "Saved; nothing changed",
    );
  }
  for (const [key, value] of Object.entries(p)) {
    if (PAYLOAD_SKIPPED.has(key) || value === undefined || value === null || value === "") continue;
    // With before/after values, the list of field names adds nothing.
    if (key === "fields" && Array.isArray(p.changes)) continue;
    const shown = plainValue(key, value);
    if (shown === null) continue;
    parts.push(`${auditFieldLabel(key)}: ${formatAuditValue(key, shown)}`);
  }
  const text = parts.join(" · ");
  return text.length > 400 ? `${text.slice(0, 397)}…` : text;
}
