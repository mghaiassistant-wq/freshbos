// "History and Comments" timeline for invoices and estimates. Only real records are shown:
// audit-log rows that belong to exactly this document, with the actor stored on the record.
import { useQuery } from "@tanstack/react-query";
import type { AuditAction, AuditFieldChange } from "../../../shared/audit-changes";
import { todayISO } from "../../../shared/business";
import { apiGet } from "../../lib/api";
import { formatDate } from "../../lib/format";

type Raw = Record<string, unknown>;
type AuditRow = {
  title?: string | null;
  type?: string | null;
  issueDate?: string | null;
  updatedAt?: string | null;
  rawJson?: unknown;
} & Record<string, unknown>;

export type HistoryEvent = { sortKey: string; date: string; actor: string; text: string };

/** Display name of the signed-in user (from GET /api/auth/session), or "" while unknown. */
export function useCurrentUserName(): string {
  const q = useQuery({
    queryKey: ["auth-session-user"],
    queryFn: async () => {
      const res = await fetch("/api/auth/session", { credentials: "same-origin" });
      if (!res.ok) return null;
      const body = (await res.json()) as { user?: Raw | null };
      return body.user ?? null;
    },
    staleTime: 60_000,
  });
  const u = q.data;
  if (!u) return "";
  const full = [u.firstName ?? u.first_name, u.lastName ?? u.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  return String(full || u.name || u.fullName || u.email || "");
}

/**
 * Audit-log rows that belong to this document: matched on the exact entity id, never by searching
 * descriptions (short numbers like "1" would match unrelated rows).
 */
export function documentAuditEvents(
  rows: AuditRow[] | undefined,
  entityType: "invoice" | "estimate",
  sourceId: string,
  timeZone = "UTC",
): HistoryEvent[] {
  const idKeys =
    entityType === "invoice"
      ? ["invoiceId", "invoiceSourceId", "invoiceid"]
      : ["estimateId", "estimateSourceId", "estimateid"];
  return (rows ?? [])
    .filter((a) => {
      if (!sourceId) return false;
      const r = (a.rawJson ?? {}) as Raw;
      if (
        String(r.entityType ?? a.entityType ?? "") === entityType &&
        String(r.entitySourceId ?? a.entitySourceId ?? "") === sourceId
      ) {
        return true;
      }
      return idKeys.some((k) => String(r[k] ?? a[k] ?? "") === sourceId && sourceId !== "");
    })
    .map((a) => {
      const r = (a.rawJson ?? {}) as Raw;
      const when = String(r.createdAt ?? r.created_at ?? a.issueDate ?? a.updatedAt ?? "");
      return {
        sortKey: when,
        date: historyDate(when, timeZone),
        actor: String(r.actorName ?? r.userName ?? r.user_name ?? r.author ?? ""),
        text: String(r.description ?? a.title ?? ""),
      };
    })
    .filter((e) => e.text);
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A moment written as ISO (with "Z" or an offset) or "YYYY-MM-DD HH:MM:SS" (UTC), in epoch ms. */
function momentOf(value: string): number | null {
  const iso = value.trim().replace(" ", "T");
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : null;
}

/** "YYYY-MM-DDTHH:MM:SS" on the business's wall clock. */
function wallClock(ms: number, timeZone: string): string {
  const format = (tz: string) => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ms));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  };
  try {
    return format(timeZone);
  } catch {
    return format("UTC");
  }
}

/**
 * A comparable time ("YYYY-MM-DDTHH:MM:SS") for a history entry, on the business's wall clock.
 * Sources write times differently: a date alone ("2027-01-05", an invoice or payment date) is
 * already the business's own day and counts as its start; a moment ("2027-01-05 10:00:00" or ISO
 * with "Z" or an offset) is converted to the business's time zone, so the two compare correctly.
 */
export function historySortKey(value: string, timeZone = "UTC"): string {
  const v = value.trim();
  if (DATE_ONLY.test(v)) return `${v}T00:00:00`;
  const ms = momentOf(v);
  return ms === null ? v : wallClock(ms, timeZone);
}

/**
 * The date shown for a history entry: a moment's date in the business's time zone (an email sent at
 * 10:30 pm in Toronto is that day's, not the next day's in UTC); a date alone as written.
 */
export function historyDate(value: string | null | undefined, timeZone = "UTC"): string {
  const v = String(value ?? "").trim();
  if (!v || DATE_ONLY.test(v)) return formatDate(v);
  const ms = momentOf(v);
  return formatDate(ms === null ? v.slice(0, 10) : todayISO(timeZone, new Date(ms)));
}

/** Entries oldest first, in the order they happened (ties keep their order). */
export function sortHistory(events: HistoryEvent[], timeZone = "UTC"): HistoryEvent[] {
  return events
    .map((e, i) => ({ e, i, key: historySortKey(e.sortKey, timeZone) }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.i - b.i)
    .map((x) => x.e);
}

/** What an email logged for a document was, by its kind (sent_emails.raw_json.type). */
const EMAIL_KINDS: Record<string, string> = {
  invoice: "Invoice",
  estimate: "Estimate",
  reminder: "Payment reminder",
  payment_receipt: "Payment receipt",
  payment_thank_you: "Payment thank you",
  refund: "Refund notice",
  credit_issued: "Credit notice",
  payment_failed_client: "Failed payment notice",
  comment_reply: "Comment reply",
  payment_received: "Payment notification",
  payment_recorded_as_credit: "Payment recorded as credit notification",
  payment_failed: "Failed payment notification",
  invoice_viewed: "Viewed notification",
  invoice_delivery_failed: "Delivery failure notification",
  client_comment: "Comment notification",
  client_file: "File notification",
  recurring_invoice_sent: "Recurring invoice notification",
  estimate_accepted: "Estimate accepted notification",
};

/** "Payment receipt sent by email to jane@example.com", or the failure, for a logged email. */
export function emailHistoryText(
  email: { type?: unknown; status?: unknown; toEmail?: unknown; ccEmail?: unknown },
  documentLabel = "Invoice",
): string {
  // Cc recipients are listed too (#704): "to jane@example.com, cc ops@example.com".
  const cc = String(email.ccEmail ?? "")
    .split(/[,;]/)
    .map((a) => a.trim())
    .filter(Boolean);
  const to = `${String(email.toEmail || "the client")}${cc.length ? `, cc ${cc.join(", ")}` : ""}`;
  const status = String(email.status ?? "sent");
  const type = typeof email.type === "string" && email.type ? email.type : null;
  const what = type ? (EMAIL_KINDS[type] ?? null) : documentLabel;
  if (status === "sent") return what ? `${what} sent by email to ${to}` : `Email sent to ${to}`;
  return `${what ? `${what} email` : "Email"} to ${to} not delivered (${status})`;
}

/** One audited change to a financial record (GET /api/resources/:resource/:sourceId/history). */
export type RecordChange = {
  id: number;
  at: string;
  /** When, in the business's timezone ("YYYY-MM-DD HH:MM"). */
  localAt: string;
  timeZone: string;
  type: string;
  action: AuditAction;
  actor: string;
  changes: AuditFieldChange[];
  summary: string;
};

/**
 * The record's audited changes, oldest first (#171): who changed which accounting field, from what
 * to what. `version` (say, the record's amount and updated time) refetches it after an edit.
 */
export function useRecordChanges(
  resource: string,
  sourceId: string | null | undefined,
  version?: unknown,
): RecordChange[] {
  const path =
    resource === "taxPayments"
      ? `/api/tax-payments/${encodeURIComponent(sourceId ?? "")}/history`
      : `/api/resources/${resource}/${encodeURIComponent(sourceId ?? "")}/history`;
  const q = useQuery({
    enabled: Boolean(sourceId),
    queryKey: ["record-history", resource, sourceId, version ?? null],
    queryFn: () => apiGet<{ data: RecordChange[] }>(path).then((r) => r.data),
    retry: false,
  });
  return q.data ?? [];
}

/**
 * A document's amount when it was created (#704), from its audited changes: the amount the create
 * saved, else what the first audited edit of the amount changed it from. `current` when neither says.
 */
export function createdAmount(changes: RecordChange[], current: number): number {
  const amountOf = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
  const created = changes.find((c) => c.action === "create");
  const atCreate = amountOf(created?.changes.find((f) => f.field === "amount")?.to);
  if (atCreate !== null && Number.isFinite(atCreate)) return atCreate;
  for (const c of changes) {
    const before = amountOf(c.changes.find((f) => f.field === "amount")?.from);
    if (before !== null && Number.isFinite(before)) return before;
  }
  return current;
}

/** Audited edits, deletions and restores as history rows (the document shows its own creation). */
export function recordChangeEvents(changes: RecordChange[]): HistoryEvent[] {
  return changes
    .filter((c) => c.action !== "create")
    .map((c) => ({
      sortKey: c.at,
      date: formatDate(c.localAt.slice(0, 10)),
      actor: c.actor,
      text: c.summary,
    }));
}
