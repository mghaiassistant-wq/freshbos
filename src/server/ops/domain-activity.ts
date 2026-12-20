/** Sent emails (/api/emails, /api/emails/send) and per-user notifications (/api/notifications*). */
import { quoteWording, usesQuotes } from "../../shared/document-i18n";
import { formatBusinessDate } from "../../shared/field-date-format";
import { statementPeriodProblem } from "../../shared/client-statement";
import { and, desc, eq, gte, lt, notLike } from "drizzle-orm";
import { AUTOMATIC_AUDIT_PREFIX } from "../audit/record-changes";
import { z } from "zod";
import {
  agreements,
  appEvents,
  clients,
  documentComments,
  estimates,
  invoices,
  payments,
  projects,
  retainers,
  timeEntries,
} from "../../db/schema";
import { isAccountEmailType } from "../../shared/account-emails";
import { resolveEmailTemplate } from "../../shared/email-templates";
import { LOCKED_SKIP_EVENT, lockedSkipsNotification } from "../recurring/locked-skips";
import { listReadNotificationIds, markNotificationsRead, rateLimit } from "../services/auth-store";
import { listSentEmails, sendEmail } from "../services/email-service";
import { getTeamMemberByUserId } from "../services/auth-service";
import { moduleForEvent } from "../notifications/event-modules";
import { formatMoney, getBusinessProfile, readSettings } from "../settings-store";
import { isoDateField, isRecord, sessionOf, stringOrNull } from "./domain-shared";
import {
  assertClientRefsVisible,
  assertVisible,
  canSeeSentEmail,
  clientFilterOf,
  filterVisible,
  scopeOf,
  visibleSentEmail,
} from "./record-scope";
import { isUnscoped } from "../services/record-scope";
import {
  readNotificationsSeenAt,
  readUserPreferences,
  writeNotificationsSeenAt,
  writeUserPreferences,
} from "../notifications/preferences";
import {
  PERSONAL_NOTIFICATION_KEYS,
  readNotificationSettings,
  TEAM_NOTIFICATION_KEYS,
  userNotificationSettings,
} from "../notifications/notification-emails";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

export const ListEmailsInput = z.object({
  entityType: z.string().max(100).optional(),
  entitySourceId: z.string().max(300).optional(),
  clientSourceId: z.string().max(300).optional(),
  q: z.string().max(500).optional(),
});

export const listEmails = defineOp({
  access: "session",
  input: ListEmailsInput,
  run: (ctx, filters) => {
    // Invite, reset and sign-in emails: owners only (canSeeSentEmail).
    const rows = listSentEmails(ctx.db, filters).filter((row) => canSeeSentEmail(ctx, row));
    // Client Access: emails to clients the member can't see are left out.
    const allow = clientFilterOf(ctx);
    const shown = allow
      ? rows.filter((r) => allow((r as { clientSourceId?: string | null }).clientSourceId ?? null))
      : rows;
    // Members who see only the clients they work with see only those clients' emails.
    return { data: filterVisible(ctx, "sentEmails", shown).map((r) => visibleSentEmail(ctx, r)) };
  },
});

const recipients = z
  .union([z.string().max(5000), z.array(z.string().max(500)).max(100)])
  .nullable()
  .optional();
const text = (max: number) => z.string().max(max).nullable().optional();

/** Body of POST /api/emails/send. Several aliases are accepted for the recipient and message fields. */
export const SendEmailBody = z.object({
  clientSourceId: text(300),
  entityType: text(100),
  entitySourceId: text(300),
  toEmail: recipients,
  to: recipients,
  email: recipients,
  ccEmails: recipients,
  ccEmail: recipients,
  cc: recipients,
  subject: text(1000),
  body: text(200_000),
  message: text(200_000),
  bodyHtml: text(200_000),
  bodyText: text(200_000),
  attachPdf: z.boolean().optional(),
  /** Statement period (YYYY-MM-DD) for client statements. */
  periodStart: isoDateField().nullable().optional(),
  periodEnd: isoDateField().nullable().optional(),
});

const joinList = (v: string | string[] | null | undefined) => (Array.isArray(v) ? v.join(", ") : v);

/**
 * GET /api/emails/templates: the invoice, estimate and statement templates from Settings → Email,
 * for the send dialog. Readable
 * by anyone who can send invoices or estimates (the Settings endpoints need the Settings module).
 * Template variables ({{invoice_number}}, {{client_first_name}}, ...) are filled in on send.
 */
export const emailTemplates = defineOp({
  access: "session",
  run: ({ db }) => {
    const settings = readSettings(db) as Record<string, any>;
    const emails = settings.emails ?? {};
    // Empty subject or message: the send dialog uses the built-in text in the client's language.
    const invoice = resolveEmailTemplate(settings, "invoice");
    const estimate = resolveEmailTemplate(settings, "estimate");
    const statement = resolveEmailTemplate(settings, "statement");
    return {
      ok: true as const,
      data: {
        invoiceSubject: invoice.subject,
        invoiceMessage: invoice.body,
        estimateSubject: estimate.subject,
        estimateMessage: estimate.body,
        statementSubject: statement.subject,
        statementMessage: statement.body,
        signature: typeof emails.emailSignature === "string" ? emails.emailSignature : "",
        /** Each type's signature: its own, else the one above. */
        signatures: {
          invoice: invoice.effectiveSignature,
          estimate: estimate.effectiveSignature,
          statement: statement.effectiveSignature,
        },
        ccSelf: emails.ccSelf === true,
        attachPdf: emails.attachPdf !== false,
      },
    };
  },
});

export const sendEmailOp = defineOp({
  access: "session",
  input: SendEmailBody,
  run: async (ctx, payload) => {
    const auth = sessionOf(ctx);
    if (!rateLimit(ctx.sqlite, `email-send:${auth.userSourceId}`, 60, 60 * 60 * 1000)) {
      throw new OpError(429, "Too many emails sent. Try again later.");
    }
    // Invite, reset and sign-in emails are sent by the app only (and shown to owners only).
    if (isAccountEmailType(payload.entityType))
      throw new OpError(400, "This email type is sent by the app and can't be sent here");
    // Client Access: no emails to (or about the documents of) clients the member can't see.
    assertClientRefsVisible(ctx, {
      clientSourceId: payload.clientSourceId ?? null,
      ...(payload.entityType === "invoice" ? { invoiceSourceId: payload.entitySourceId } : {}),
      ...(payload.entityType === "estimate" || payload.entityType === "proposal"
        ? { estimateSourceId: payload.entitySourceId }
        : {}),
      ...(payload.entityType === "statement" || payload.entityType === "client_statement"
        ? { clientSourceId: payload.clientSourceId ?? payload.entitySourceId }
        : {}),
    });
    if (payload.entityType === "statement" || payload.entityType === "client_statement") {
      const periodProblem = statementPeriodProblem(payload.periodStart, payload.periodEnd);
      if (periodProblem) throw new OpError(400, periodProblem);
    }
    // sendEmail throws EmailNotConfiguredError (503), EmailValidationError (400) or
    // EmailDeliveryError (502); executeOp keeps those statuses.
    const sent = await sendEmail(ctx.db, {
      clientSourceId: payload.clientSourceId ?? null,
      entityType: payload.entityType ?? "custom",
      entitySourceId: payload.entitySourceId ?? null,
      toEmail: joinList(payload.toEmail ?? payload.to ?? payload.email),
      ccEmail: joinList(payload.ccEmail ?? payload.cc ?? payload.ccEmails ?? null),
      subject: payload.subject ?? null,
      body: payload.body ?? payload.message ?? payload.bodyText ?? payload.bodyHtml ?? "",
      attachPdf: payload.attachPdf,
      periodStart: payload.periodStart ?? null,
      periodEnd: payload.periodEnd ?? null,
    });
    ctx.services.recordEvent("emails.send", "domain-api", {
      userSourceId: auth.userSourceId,
      entityType: sent.entityType,
      sourceId: sent.entitySourceId,
      subject: sent.subject,
    });
    return { ok: true as const, data: sent };
  },
});

// ---------------------------------------------------------------------------
// Notifications (read state is per user)
// ---------------------------------------------------------------------------

/** Notifications the bell shows. */
const RECENT_EVENTS = 40;
/** Events read per query while looking for the caller's notifications. */
const EVENT_PAGE = 200;
/** Most events read for one bell, so a very busy account can't make it slow. */
const MAX_EVENTS_SCANNED = 5000;
/** How far back the bell looks. FreshBooks: "Notifications older than 5 months are automatically deleted". */
const NOTIFICATION_MONTHS = 5;

/**
 * Events that are never notifications: sign-ins happen all day and are not news, and the rest are
 * the audit trail of something whose outcome has its own notice (a charge started is followed by
 * "Payment received" or "didn't go through"; #696).
 */
const QUIET_EVENTS = new Set([
  "auth.login",
  "auth.two_factor.failed",
  "auth.profile.update",
  "invoice.card_charge_started",
  "invoice.card_charge_canceled",
  "client_portal.checkout_started",
  "client_portal.saved_method_charge_started",
  "client_portal.saved_method_paid",
  "client_portal.link_requested",
  // Each invoice it paid has its own "Payment received" (the emails are one per charge, #721).
  "invoices.paid_together",
  // A PayPal payment recorded on a later check: its "Payment received" is the news (#834).
  "paypal.order_reconciled",
]);

/** The app page of a record named by a generic event (`projects.update` with its `sourceId`). */
const RECORD_PAGES: Record<string, { entityType: string; path: string }> = {
  invoices: { entityType: "invoice", path: "/invoices" },
  estimates: { entityType: "estimate", path: "/estimates" },
  clients: { entityType: "client", path: "/clients" },
  projects: { entityType: "project", path: "/projects" },
  expenses: { entityType: "expense", path: "/expenses" },
  agreements: { entityType: "agreement", path: "/agreements" },
  recurringProfiles: { entityType: "recurring_template", path: "/recurring-templates" },
};

type AppEventRow = typeof appEvents.$inferSelect;

/** Whether the caller is told about `ev`: their modules cover it, it isn't quiet, and they didn't do it. */
function concernsCaller(ctx: OpContext, ev: AppEventRow): boolean {
  const auth = sessionOf(ctx);
  if (QUIET_EVENTS.has(ev.type)) return false;
  const payload = isRecord(ev.payloadJson) ? ev.payloadJson : {};
  if (payload.userSourceId && payload.userSourceId === auth.userSourceId) return false;
  // Meant for one member ("added you to the project", #571): nobody else's news.
  if (payload.recipientUserSourceId && payload.recipientUserSourceId !== auth.userSourceId)
    return false;
  // A team reply recorded before replies carried their author (#353): not news to anyone.
  if (
    ev.type === "document.comment_added" &&
    payload.authorType === "staff" &&
    !payload.userSourceId
  )
    return false;
  // Events carry client names and amounts: only show the ones the caller's modules cover.
  const modules = auth.member.permissions.modules;
  const module = moduleForEvent(ev.type, payload);
  return module ? modules[module] === true : modules.settings === true;
}

/** The oldest event time the bell shows: five months ago. */
function notificationCutoff(now = new Date()): string {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - NOTIFICATION_MONTHS);
  return d.toISOString();
}

/**
 * The caller's latest notifications, newest first: the events of the last five months that concern
 * them and that `build` turns into an item (null: hidden from them, e.g. Client Access), up to
 * `limit`. The events are read a page at a time and filtered before the limit, so a run of other
 * work (41 new clients) can't push the caller's notifications out of the bell.
 */
function collectNotifications<T>(
  ctx: OpContext,
  build: (ev: AppEventRow) => T | null,
  limit = RECENT_EVENTS,
): T[] {
  const cutoff = notificationCutoff();
  const out: T[] = [];
  let before: number | null = null;
  let scanned = 0;
  while (out.length < limit && scanned < MAX_EVENTS_SCANNED) {
    const conditions = [
      // The audit trail of automatic changes (src/server/audit/record-changes.ts) is not news.
      notLike(appEvents.type, `${AUTOMATIC_AUDIT_PREFIX}%`),
      gte(appEvents.receivedAt, cutoff),
    ];
    if (before !== null) conditions.push(lt(appEvents.id, before));
    const page = ctx.db
      .select()
      .from(appEvents)
      .where(and(...conditions))
      .orderBy(desc(appEvents.id))
      .limit(EVENT_PAGE)
      .all();
    for (const ev of page) {
      if (!concernsCaller(ctx, ev)) continue;
      const item = build(ev);
      if (item !== null) out.push(item);
      if (out.length >= limit) break;
    }
    scanned += page.length;
    if (page.length < EVENT_PAGE) break;
    before = page[page.length - 1].id;
  }
  return out;
}

const EVENT_TITLES: Record<string, string> = {
  "auth.login": "Signed in",
  "auth.password_reset_requested": "Password reset requested",
  "auth.password_reset": "Password reset",
  "auth.invite_accepted": "Invite accepted",
  "auth.change_password": "Password changed",
  "auth.profile.update": "Profile updated",
  "auth.admin_set_password": "Password set by the owner",
  "auth.token.create": "API token created",
  "auth.token.revoke": "API token revoked",
  "auth.two_factor.failed": "Wrong two-factor code",
  "auth.two_factor.locked": "Two-factor sign-in locked after too many wrong codes",
  "setup.completed": "Setup completed",
  "business_profile.update": "Business profile updated",
  "team_members.create": "Team member invited",
  "team_members.update": "Team member updated",
  "team_members.permissions.update": "Team member access changed",
  "team_members.delete": "Team member removed",
  "team_members.invite_declined": "Invite declined",
  "payments.recorded_as_credit": "Payment recorded as credit",
  "freshbooks.connected": "FreshBooks connected",
  "freshbooks.disconnected": "FreshBooks disconnected",
  "freshbooks.import.started": "FreshBooks import started",
  "ai.categorize": "Expenses categorized by AI",
  "ai.categorize.error": "AI categorization failed",
  "apps.expense_categorizer.run": "Expense categorizer ran",
  "files.upload": "File uploaded",
  "files.link": "File attached",
  "banking.simplefin.connect": "Bank connected",
  "banking.plaid.exchange": "Bank connected",
  "banking.plaid.sandbox_connect": "Bank connected",
};

const VERBS: Record<string, string> = {
  create: "created",
  update: "updated",
  delete: "deleted",
  archive: "archived",
  restore: "restored",
  undelete: "restored",
  duplicate: "duplicated",
  mark_sent: "marked sent",
  mark_billed: "marked billed",
  send_by_email: "emailed",
  share_link: "shared",
  accept: "accepted",
  decline: "declined",
  convert_to_invoice: "converted to an invoice",
  apply_credit: "credit applied",
  start_timer: "timer started",
  stop_timer: "timer stopped",
  generate_invoice: "invoiced",
  resolve_duplicate: "duplicate resolved",
};

/** "manualJournalEntries" → "Manual journal entry", "time_entries" → "Time entry". */
function recordLabel(name: string): string {
  const words = name
    .replaceAll(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  const singular = words
    .replace(/ies$/, "y")
    .replace(/(ss)es$/, "$1")
    .replace(/([^s])s$/, "$1");
  return singular.charAt(0).toUpperCase() + singular.slice(1);
}

/**
 * The owner's notice for a client's online payment that couldn't start: which invoice, and Stripe's
 * reason in plain words (an unsupported currency says so), so it can be fixed.
 */
export function checkoutFailedNotification(p: Record<string, unknown>): {
  title: string;
  message: string;
} {
  const number = stringOrNull(p.invoiceNumber);
  const currency = stringOrNull(p.currencyCode);
  const reason = String(p.message ?? "")
    .replace(/^Stripe:\s*/i, "")
    .trim();
  const title = `A client's online payment couldn't be started${number ? ` for invoice ${number}` : ""}`;
  if (/invalid currency|currenc(y|ies) .*not supported|supports these currencies/i.test(reason))
    return {
      title,
      message: `Your Stripe account can't take payments in ${currency ?? "this currency"}. Add the currency in Stripe, or ask the client to pay another way. Stripe said: ${reason}`,
    };
  return {
    title,
    message: reason
      ? `Stripe said: ${reason}`
      : "Stripe didn't say why. Check the Stripe dashboard.",
  };
}

/** A readable title for an event type, e.g. "settings.emails.update" → "Settings changed: Emails". */
export function eventTitle(type: string): string {
  if (EVENT_TITLES[type]) return EVENT_TITLES[type];
  const parts = type.split(".");
  if (parts[0] === "settings" && parts.length >= 2)
    return `Settings changed: ${recordLabel(parts[1])}`;
  if (parts.length === 2 && VERBS[parts[1]]) return `${recordLabel(parts[0])} ${VERBS[parts[1]]}`;
  const words = recordLabel(parts.join(" "));
  return words || "Activity";
}

type NotificationItem = {
  id: string;
  eventId: number;
  type: string;
  title: string;
  message: string;
  entityType: string | null;
  entitySourceId: string | null;
  clientSourceId: string | null;
  linkUrl: string;
  /** A follow-up shown under the item: "Follow-up" (send it again), "Send a thank you" (#570). */
  action: { label: string; linkUrl: string } | null;
  createdAt: string;
};

/** A time entry's length in seconds as "1h 30m", "45m" or "2h". */
function formatDuration(seconds: number | null | undefined): string {
  const minutes = Math.max(0, Math.round((Number(seconds) || 0) / 60));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** The first lines of a comment, for a notification. */
function preview(body: unknown, max = 140): string {
  const flat = String(body ?? "")
    .replaceAll(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Turns an event into the caller's notification, or null when it's about something hidden from them. */
function notificationBuilder(ctx: OpContext): (ev: AppEventRow) => NotificationItem | null {
  const { db } = ctx;
  const profile = getBusinessProfile(db);
  const scoped = Boolean(clientFilterOf(ctx)) || !isUnscoped(scopeOf(ctx));
  const build = buildNotification(ctx, profile);
  return (ev) => {
    const item = build(ev);
    // Nothing to say and nowhere to go: not a notification (#762).
    if (item.linkUrl === "/" && !item.message) return null;
    return !scoped || notificationVisible(ctx, item) ? item : null;
  };
}

function buildNotification(
  ctx: OpContext,
  profile: ReturnType<typeof getBusinessProfile>,
): (ev: AppEventRow) => NotificationItem {
  const { db } = ctx;
  const quotes = usesQuotes(profile.locale);
  const money = (amount: unknown, currency: unknown) =>
    formatMoney(Number(amount) || 0, String(currency || profile.currency), profile.locale);
  // Dates in the business's date format (#692).
  const day = (value: unknown) =>
    formatBusinessDate(String(value), profile.locale || "en-US", profile.dateFormat);

  const invoiceOf = (id: string | null) =>
    id
      ? db
          .select({ number: invoices.invoiceNumber, currencyCode: invoices.currencyCode })
          .from(invoices)
          .where(eq(invoices.sourceId, id))
          .get()
      : undefined;
  // "Acme Inc." or "Jane Doe": who a client event is about.
  const clientNameOf = (id: string | null) => {
    if (!id) return null;
    const c = db
      .select({
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
      })
      .from(clients)
      .where(eq(clients.sourceId, id))
      .get();
    if (!c) return null;
    return (
      c.organization?.trim() || [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || null
    );
  };
  // "Website", "Invoice 0042", "Acme Inc.": what a generic record event is about.
  const recordName = (resource: string, id: string): string | null => {
    if (resource === "projects")
      return (
        db.select({ t: projects.title }).from(projects).where(eq(projects.sourceId, id)).get()?.t ??
        null
      );
    if (resource === "clients") return clientNameOf(id);
    if (resource === "invoices") {
      const n = invoiceOf(id)?.number;
      return n ? `Invoice ${n}` : null;
    }
    if (resource === "estimates") {
      const n = db
        .select({ n: estimates.estimateNumber })
        .from(estimates)
        .where(eq(estimates.sourceId, id))
        .get()?.n;
      return n ? `Estimate ${n}` : null;
    }
    return null;
  };
  // "Jane Doe": the team member an event names.
  const memberNameOf = (id: unknown) => {
    const member = typeof id === "string" && id ? getTeamMemberByUserId(db, id) : null;
    return member ? member.fullName?.trim() || member.email || null : null;
  };
  const retainerTitle = (id: string | null) =>
    id
      ? (db.select({ t: retainers.title }).from(retainers).where(eq(retainers.sourceId, id)).get()
          ?.t ?? null)
      : null;

  return (ev) => {
    const p = isRecord(ev.payloadJson) ? ev.payloadJson : {};
    let title = eventTitle(ev.type);
    let message = "";
    let entityType: string | null = null;
    let entitySourceId: string | null = null;
    const clientSourceId: string | null = stringOrNull(p.clientSourceId);
    let linkUrl = "/";
    let action: NotificationItem["action"] = null;

    if (ev.type === "invoice.paid") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      title = `Payment received${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
      // The balance when it was paid (src/server/app-context.ts): partial, or paid in full.
      if (p.invoiceOutstanding !== undefined)
        title =
          Number(p.invoiceOutstanding) > 0
            ? `Partial payment received${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`
            : `Invoice ${p.invoiceNumber ?? ""} paid in full`.replaceAll(/\s+/g, " ");
      message = p.autoBill
        ? `${p.organization || "A client"}'s saved ${p.autoBillMethod === "bank" ? "bank account was debited" : "card was charged"} ${p.amount ? money(p.amount, p.currencyCode) : "for the invoice"}.`
        : `${p.organization || "A client"} paid ${p.amount ? money(p.amount, p.currencyCode) : "an invoice"}.`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/payments";
      // FreshBooks: "Send a thank you" emails the client a thank-you for this payment (#629).
      const paymentId = stringOrNull(p.paymentSourceId);
      // Not for a payment refunded in full since (#699): there's nothing left to thank them for.
      const left = paymentId
        ? db
            .select({ amount: payments.amount, vis: payments.visibilityState })
            .from(payments)
            .where(eq(payments.sourceId, paymentId))
            .get()
        : undefined;
      if (entitySourceId && paymentId && left && (left.vis ?? 0) !== 1 && Number(left.amount) > 0)
        action = {
          label: "Send a thank you",
          linkUrl: `/invoices/${entitySourceId}?email=thanks&payment=${encodeURIComponent(paymentId)}`,
        };
    } else if (ev.type === "invoice.not_viewed" || ev.type === "estimate.not_viewed") {
      // "[Client] still hasn't viewed the invoice you sent last week. Follow-up" (FreshBooks, #570).
      const kind = ev.type === "invoice.not_viewed" ? "invoice" : "estimate";
      entityType = kind;
      entitySourceId = stringOrNull(p[`${kind}SourceId`]);
      const who = clientNameOf(clientSourceId) || stringOrNull(p.organization) || "Your client";
      title = `${who} still hasn't viewed the ${kind} you sent last week`;
      const number = stringOrNull(p[`${kind}Number`]);
      message = `${kind === "invoice" ? "Invoice" : "Estimate"}${number ? ` ${number}` : ""}${p.amount ? ` (${money(p.amount, p.currencyCode)})` : ""}`;
      linkUrl = entitySourceId ? `/${kind}s/${entitySourceId}` : `/${kind}s`;
      if (entitySourceId)
        action = { label: "Follow-up", linkUrl: `/${kind}s/${entitySourceId}?email=send` };
    } else if (ev.type === "invoice.overdue") {
      // "[Client] is now late to pay invoice [number] ([amount])" (FreshBooks, #570).
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const who = clientNameOf(clientSourceId) || stringOrNull(p.organization) || "A client";
      title =
        `${who} is now late to pay invoice ${p.invoiceNumber ?? ""}${p.outstanding ? ` (${money(p.outstanding, p.currencyCode)})` : ""}`
          .replaceAll(/\s+/g, " ")
          .trim();
      message = p.dueDate ? `It was due ${day(p.dueDate)}.` : "";
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
      if (entitySourceId)
        action = { label: "Follow-up", linkUrl: `/invoices/${entitySourceId}?email=send` };
    } else if (ev.type === "invoice.online_payment_declined") {
      // "[Client] has attempted to process a payment of [amount] on invoice [number]. This payment
      // was declined." (FreshBooks, #572)
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const who = clientNameOf(clientSourceId) || stringOrNull(p.organization) || "A client";
      title = `${who}'s online payment${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""} was declined`;
      message = `${who} tried to pay ${p.amount ? money(p.amount, p.currencyCode) : "the invoice"}. ${p.message ? String(p.message) : "The payment was declined."}`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "project.member_added") {
      // "[Person] added you to the project [Project]" (FreshBooks, #571).
      entityType = "project";
      entitySourceId = stringOrNull(p.projectSourceId);
      const proj = entitySourceId
        ? db
            .select({ title: projects.title })
            .from(projects)
            .where(eq(projects.sourceId, entitySourceId))
            .get()
        : undefined;
      title =
        `${stringOrNull(p.actorName) ?? "Someone"} added you to the project ${proj?.title || stringOrNull(p.projectTitle) || ""}`.trim();
      linkUrl = entitySourceId ? `/projects/${entitySourceId}` : "/projects";
    } else if (ev.type === "payments.refunded" || ev.type === "payments.refund_not_applied") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const label = p.invoiceNumber ? ` on invoice ${p.invoiceNumber}` : "";
      if (ev.type === "payments.refunded") {
        title = `Payment ${p.full ? "refunded" : "partly refunded"}${label}`;
        message = `${p.amount ? money(p.amount, p.currencyCode) : "A payment"} was refunded${p.source === "stripe" ? " in Stripe" : p.source === "paypal" ? " in PayPal" : ""}${p.organization ? ` to ${p.organization}` : ""}.`;
        // A dashboard refund of one charge for several invoices, put on this one (#766).
        const shared = Array.isArray(p.sharedChargeInvoices)
          ? p.sharedChargeInvoices.map(String)
          : [];
        if (shared.length > 1)
          message += ` It was one charge for invoices ${shared.join(", ")}, and the refund was taken off invoice ${p.invoiceNumber ?? "this one"}. If it was for another, record it there instead.`;
      } else {
        title = `A Stripe refund couldn't be recorded${label}`;
        message = String(p.message ?? "");
      }
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/payments";
    } else if (ev.type === LOCKED_SKIP_EVENT) {
      ({ title, message } = lockedSkipsNotification(p));
      linkUrl = "/settings/accounting";
    } else if (ev.type === "invoice.autobill_retrying") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      title = `Automatic payment failed, retrying${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
      message = `${p.organization ? `${p.organization}: ` : ""}${p.message ?? "The payment failed."} It will be tried again${typeof p.retryAt === "string" ? ` on ${day(p.retryAt)}` : " within 24 hours"}.`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "invoice.saved_charge_cleared") {
      // A charge "being confirmed" turned out not to have taken money (#659).
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const what = `${p.kind === "autobill" ? "automatic " : ""}${p.method === "bank" ? "debit" : "charge"}`;
      title = `${what.charAt(0).toUpperCase()}${what.slice(1)} wasn't made${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
      message = String(p.message ?? "Nothing was charged.");
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "invoice.autobill_failed") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      title =
        p.unknown === true
          ? `Automatic ${p.method === "bank" ? "debit" : "charge"} being confirmed${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`
          : `Automatic charge didn't go through${p.invoiceNumber ? ` for invoice ${p.invoiceNumber}` : ""}`;
      message = `${p.organization ? `${p.organization}: ` : ""}${p.message ?? "The saved card wasn't charged."}`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "invoice.card_charge_failed") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      // One debit for several invoices in the client portal: one notification listing them (#620).
      const many = Array.isArray(p.invoiceSourceIds) && p.invoiceSourceIds.length > 1;
      title = `${p.method === "bank" ? "Bank debit" : "Card charge"} didn't go through${p.invoiceNumber ? ` for invoice${many ? "s" : ""} ${p.invoiceNumber}` : ""}`;
      message = `${p.organization ? `${p.organization}: ` : ""}${p.card ? `${p.card}: ` : ""}${p.message ?? "The payment failed."}`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "clients.card_saved" || ev.type === "clients.card_removed") {
      entityType = "client";
      entitySourceId = stringOrNull(p.clientSourceId);
      title =
        ev.type === "clients.card_saved"
          ? "Payment method saved for automatic billing"
          : p.reason === "mandate_inactive"
            ? "Bank debit authorization revoked"
            : "Saved payment method removed";
      const who = clientNameOf(entitySourceId);
      message = [who, p.card ? String(p.card) : ""].filter(Boolean).join(": ");
      linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
    } else if (
      ev.type === "clients.card_setup_started" ||
      ev.type === "clients.card_requested" ||
      ev.type === "client_portal.login"
    ) {
      entityType = "client";
      entitySourceId = stringOrNull(p.clientSourceId);
      const who = clientNameOf(entitySourceId) ?? "A client";
      if (ev.type === "clients.card_setup_started") {
        title = `${who} started adding a payment method`;
        message = "They were sent to Stripe's secure page. You're told again when it's saved.";
      } else if (ev.type === "clients.card_requested") {
        title = `Card details requested from ${who}`;
      } else {
        title = `${who} signed in to their client account`;
      }
      linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
    } else if (ev.type === "clients.merged") {
      entityType = "client";
      entitySourceId = stringOrNull(p.clientSourceId);
      title = "Clients merged";
      message = `${p.mergedClientName || "A client"} was merged into ${p.clientName || "another client"}.`;
      linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
    } else if (
      ev.type === "client_portal.team_invited" ||
      ev.type === "client_portal.team_removed"
    ) {
      entityType = "client";
      entitySourceId = stringOrNull(p.clientSourceId);
      title =
        ev.type === "client_portal.team_invited"
          ? "Client invited a team member"
          : "Client portal team member removed";
      message = String(p.email ?? "");
      linkUrl = entitySourceId ? `/clients/${entitySourceId}` : "/clients";
    } else if (ev.type === "invoice.viewed") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      title = `Invoice ${p.invoiceNumber || ""} viewed`.replaceAll(/\s+/g, " ");
      message = `${p.organization || "A client"} opened the invoice.`;
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "estimate.viewed") {
      entityType = "estimate";
      entitySourceId = stringOrNull(p.estimateSourceId);
      title = `Estimate ${p.estimateNumber || ""} viewed`.replaceAll(/\s+/g, " ");
      message = `${p.organization || "A client"} opened the estimate.`;
      linkUrl = entitySourceId ? `/estimates/${entitySourceId}` : "/estimates";
    } else if (ev.type === "estimate.accepted" || ev.type === "estimates.mark_accepted") {
      entityType = "estimate";
      entitySourceId = stringOrNull(p.estimateSourceId ?? p.sourceId);
      title = `Estimate ${p.estimateNumber || ""} accepted`.replaceAll(/\s+/g, " ");
      message = p.signatureName ? `Accepted by ${p.signatureName}.` : "The estimate was accepted.";
      linkUrl = entitySourceId ? `/estimates/${entitySourceId}` : "/estimates";
    } else if (ev.type === "checkout_link.paid") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      title = "Checkout link payment received";
      message = `${p.customerName || "A customer"} paid ${money(p.amount, p.currencyCode)}.`;
      linkUrl = "/payments";
    } else if (ev.type === "banking.connection_broken") {
      entityType = "banking";
      entitySourceId = stringOrNull(p.connectionSourceId);
      title = "Bank connection needs attention";
      message = `${p.institutionName || "A bank account"} stopped syncing. Reconnect it to keep importing transactions.`;
      linkUrl = "/banking";
    } else if (ev.type === "banking.sync" || ev.type === "banking.import_statement") {
      entityType = "banking";
      entitySourceId = stringOrNull(p.sourceId ?? p.bankConnectionSourceId);
      title = ev.type === "banking.sync" ? "Bank feed synced" : "Bank statement imported";
      message = `${p.syncedTransactions ?? p.importedTransactionsCount ?? 0} transactions processed.`;
      linkUrl = "/accounting";
    } else if (ev.type === "team_members.invite_declined") {
      const who = stringOrNull(p.name) || stringOrNull(p.email);
      message = `${who ?? "Someone you invited"} declined the invitation to join your team.`;
      linkUrl = "/team-members";
    } else if (ev.type === "payments.recorded_as_credit") {
      // An online payment for an invoice that was deleted (or can't take it) became client credit.
      const who = clientNameOf(clientSourceId) || stringOrNull(p.organization) || "A client";
      const number = stringOrNull(p.invoiceNumber);
      const what = number
        ? `${p.invoiceDeleted === true ? "deleted " : ""}invoice ${number}`
        : "an invoice";
      title = `Payment recorded as credit${number ? ` for invoice ${number}` : ""}`;
      message = `${who} paid ${p.amount ? money(p.amount, p.currencyCode) : "online"} for ${what}. It is their credit now: apply it to another invoice or refund it.`;
      entityType = clientSourceId ? "client" : null;
      entitySourceId = clientSourceId;
      linkUrl = clientSourceId ? `/clients/${clientSourceId}` : "/payments";
    } else if (ev.type === "auth.invite_accepted" && typeof p.userSourceId === "string") {
      const member = getTeamMemberByUserId(db, p.userSourceId);
      if (member) message = `${member.fullName || member.email} joined as ${member.roleLabel}.`;
      linkUrl = "/team-members";
    } else if (
      ev.type === "recurring.invoice_sent" ||
      ev.type === "recurring.send_failed" ||
      ev.type === "invoices.reminder" ||
      ev.type === "invoices.late_fee"
    ) {
      // Sent on their own by the alarm: recurring templates, retainer periods, reminders, late fees.
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const inv = invoiceOf(entitySourceId);
      const number = inv?.number ?? "";
      const retainerId = stringOrNull(p.retainerSourceId);
      const kind = retainerId ? "Retainer invoice" : "Recurring invoice";
      if (ev.type === "recurring.invoice_sent") {
        title = `${kind} ${number} sent`.replaceAll(/\s+/g, " ").trim();
        message = retainerId
          ? `Created for the retainer "${retainerTitle(retainerId) || "Retainer"}" and emailed to the client.`
          : "Created from a recurring template and emailed to the client.";
      } else if (ev.type === "recurring.send_failed") {
        title = `${kind} ${number} couldn't be emailed`.replaceAll(/\s+/g, " ").trim();
        message = String(p.message ?? "");
      } else if (ev.type === "invoices.reminder") {
        title = `Payment reminder sent for invoice ${number}`.trim();
      } else {
        title = `Late fee added to invoice ${number}`.trim();
        message = p.amount ? `${money(p.amount, inv?.currencyCode)} late fee.` : "";
      }
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/invoices";
    } else if (ev.type === "recurring.unbilled_skipped") {
      // A template's unbilled line left time off (no rate, no flat-rate price): say why (#313).
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const number = invoiceOf(entitySourceId)?.number ?? "";
      title = `Recurring invoice ${number} left some time off`.replaceAll(/\s+/g, " ");
      message = Array.isArray(p.reasons) ? p.reasons.map(String).join(" ") : "";
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/recurring-templates";
    } else if (ev.type === "recurring.error") {
      // An issue date whose invoice couldn't be made; it is tried again (#313).
      entityType = "recurring_template";
      entitySourceId = stringOrNull(p.profileSourceId);
      title = `A recurring invoice${p.label ? ` for ${String(p.label)}` : ""} couldn't be created`;
      message = `${String(p.message ?? "")} It will be tried again tomorrow, or as soon as the template is saved.`;
      linkUrl = entitySourceId
        ? `/recurring-templates/${entitySourceId}/edit`
        : "/recurring-templates";
    } else if (ev.type === "stripe.checkout_failed") {
      // A client's online payment couldn't start: tell the owner why (R5 bug 6).
      ({ title, message } = checkoutFailedNotification(p));
      const invoiceId = stringOrNull(p.invoiceSourceId);
      const clientId = stringOrNull(p.clientSourceId);
      entityType = invoiceId ? "invoice" : clientId ? "client" : null;
      entitySourceId = invoiceId ?? clientId;
      linkUrl = invoiceId
        ? `/invoices/${invoiceId}`
        : clientId
          ? `/clients/${clientId}`
          : "/settings/payments";
    } else if (ev.type.startsWith("agreements.") && stringOrNull(p.sourceId)) {
      // Agreements (#361): which one, who, and a link to it.
      entityType = "agreement";
      entitySourceId = stringOrNull(p.sourceId);
      const a = db
        .select({
          number: agreements.agreementNumber,
          title: agreements.title,
          clientSourceId: agreements.clientSourceId,
        })
        .from(agreements)
        .where(eq(agreements.sourceId, entitySourceId!))
        .get();
      const label = a
        ? `${a.number}${a.title ? ` (${a.title})` : ""}`
        : String(p.agreementNumber ?? "an agreement");
      const who = String(p.signer ?? "").trim() || clientNameOf(a?.clientSourceId ?? null) || "";
      const by = who || "A signer";
      const agreementTitles: Record<string, string> = {
        "agreements.signed": `${by} signed ${label}`,
        "agreements.declined": `${by} declined ${label}`,
        "agreements.viewed": `${by} viewed ${label}`,
        "agreements.awaiting_countersign": `${label} is waiting for your countersignature`,
        "agreements.completed": `${label} is signed by everyone`,
        "agreements.expired": `${label} expired unsigned`,
        "agreements.voided": `${label} was voided`,
        "agreements.sent": `${label} was sent for signature`,
        "agreements.invoice_sent": `Invoice sent because ${label} was signed`,
        "agreements.recurring_activated": `Recurring template started because ${label} was signed`,
      };
      title = agreementTitles[ev.type] ?? title;
      if (ev.type === "agreements.declined" && p.reason) message = String(p.reason).slice(0, 300);
      linkUrl = `/agreements/${entitySourceId}`;
    } else if (ev.type === "document.comment_added") {
      // "[Client] commented on invoice 0042 ($500.00) - [preview]", as FreshBooks words it (#353).
      const kind = String(p.entityType ?? "");
      entityType = kind || null;
      entitySourceId = stringOrNull(p.entitySourceId);
      const commentId = stringOrNull(p.commentSourceId);
      const comment = commentId
        ? db
            .select({
              body: documentComments.body,
              authorName: documentComments.authorName,
              authorType: documentComments.authorType,
            })
            .from(documentComments)
            .where(eq(documentComments.sourceId, commentId))
            .get()
        : undefined;
      const fromClient = (comment?.authorType ?? p.authorType) === "client";
      const who =
        (fromClient ? clientNameOf(clientSourceId) : null) ||
        comment?.authorName?.trim() ||
        (fromClient ? "A client" : "A team member");
      let what = "a document";
      if (kind === "invoice" && entitySourceId) {
        const inv = db
          .select({
            number: invoices.invoiceNumber,
            amount: invoices.amount,
            currencyCode: invoices.currencyCode,
          })
          .from(invoices)
          .where(eq(invoices.sourceId, entitySourceId))
          .get();
        what = `invoice ${inv?.number ?? ""}${inv ? ` (${money(inv.amount, inv.currencyCode)})` : ""}`;
        linkUrl = `/invoices/${entitySourceId}`;
      } else if (kind === "estimate" && entitySourceId) {
        const est = db
          .select({
            number: estimates.estimateNumber,
            amount: estimates.amount,
            currencyCode: estimates.currencyCode,
          })
          .from(estimates)
          .where(eq(estimates.sourceId, entitySourceId))
          .get();
        what = `estimate ${est?.number ?? ""}${est ? ` (${money(est.amount, est.currencyCode)})` : ""}`;
        linkUrl = `/estimates/${entitySourceId}`;
      } else if (kind === "project" && entitySourceId) {
        const proj = db
          .select({ title: projects.title })
          .from(projects)
          .where(eq(projects.sourceId, entitySourceId))
          .get();
        what = `the project ${proj?.title || ""}`.trim();
        linkUrl = `/projects/${entitySourceId}`;
      }
      title = `${who} ${
        kind === "project"
          ? p.parentSourceId
            ? p.parentAuthorType === "staff" && p.recipientUserSourceId
              ? "commented on your post in"
              : "replied in"
            : "posted in"
          : "commented on"
      } ${what}`
        .replaceAll(/\s+/g, " ")
        .trim();
      message = preview(comment?.body);
    } else if (
      ev.type === "project.client_file_removed" ||
      ev.type === "project.client_invite_sent"
    ) {
      // "Acme Inc. removed a file from Website", "Invitation to Website sent to Acme Inc."
      entityType = "project";
      entitySourceId = stringOrNull(p.projectSourceId);
      const proj = entitySourceId
        ? db
            .select({ title: projects.title })
            .from(projects)
            .where(eq(projects.sourceId, entitySourceId))
            .get()
        : undefined;
      const projectTitle = proj?.title || "a project";
      const who = clientNameOf(clientSourceId) || "the client";
      if (ev.type === "project.client_file_removed") {
        title = `${who.charAt(0).toUpperCase()}${who.slice(1)} removed a file from ${projectTitle}`;
        message = String(p.filename ?? "");
      } else {
        title = `Invitation to ${projectTitle} sent to ${who}`;
      }
      linkUrl = entitySourceId ? `/projects/${entitySourceId}` : "/projects";
    } else if (ev.type === "project.client_file_added") {
      // "[Person] added files to [Project]" (FreshBooks).
      entityType = "project";
      entitySourceId = stringOrNull(p.projectSourceId);
      const proj = entitySourceId
        ? db
            .select({ title: projects.title })
            .from(projects)
            .where(eq(projects.sourceId, entitySourceId))
            .get()
        : undefined;
      const who = clientNameOf(clientSourceId) || stringOrNull(p.authorName) || "A client";
      title = `${who} added a file to ${proj?.title || "a project"}`;
      message = String(p.filename ?? "");
      linkUrl = entitySourceId ? `/projects/${entitySourceId}` : "/projects";
    } else if (ev.type === "project.attachment_added") {
      // "A file was added to Website" (#696).
      entityType = "project";
      entitySourceId = stringOrNull(p.projectSourceId);
      const proj = entitySourceId
        ? db
            .select({ title: projects.title })
            .from(projects)
            .where(eq(projects.sourceId, entitySourceId))
            .get()
        : undefined;
      title = `A file was added to ${proj?.title || "a project"}`;
      message = String(p.filename ?? "");
      linkUrl = entitySourceId ? `/projects/${entitySourceId}` : "/projects";
    } else if (ev.type === "client_portal.saved_method_charge_failed") {
      // "The $33.33 charge from Visa ending 0341 for invoices 0000280, 0000281 didn't go through." (#696)
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const ids = Array.isArray(p.invoiceSourceIds) ? p.invoiceSourceIds : [];
      const many = ids.length > 1;
      const who = clientNameOf(clientSourceId) || "A client";
      const numbers = stringOrNull(p.invoiceNumber);
      const card = stringOrNull(p.card ?? p.savedMethod);
      title = `${who}'s payment in the client portal didn't go through`;
      message = `The ${p.amount ? `${money(p.amount, p.currencyCode)} ` : ""}${p.method === "bank" ? "debit" : "charge"}${card ? ` from ${card}` : ""}${numbers ? ` for invoice${many ? "s" : ""} ${numbers}` : ""} didn't go through.${p.message ? ` ${String(p.message)}` : ""}`;
      linkUrl =
        entitySourceId && !many
          ? `/invoices/${entitySourceId}`
          : clientSourceId
            ? `/clients/${clientSourceId}`
            : "/invoices";
    } else if (ev.type === "recurringProfiles.generate_now") {
      entityType = "invoice";
      entitySourceId = stringOrNull(p.invoiceSourceId);
      const number = invoiceOf(entitySourceId)?.number;
      title = `Invoice ${number ?? ""} created from a recurring template`.replaceAll(/\s+/g, " ");
      linkUrl = entitySourceId ? `/invoices/${entitySourceId}` : "/recurring-templates";
    } else if (ev.type.startsWith("timeEntries.") && stringOrNull(p.sourceId)) {
      // "Jane Doe logged 1h 30m on Website", linked to the project or Time Tracking (#762).
      const entry = db
        .select({
          duration: timeEntries.duration,
          projectSourceId: timeEntries.projectSourceId,
          clientSourceId: timeEntries.clientSourceId,
        })
        .from(timeEntries)
        .where(eq(timeEntries.sourceId, stringOrNull(p.sourceId)!))
        .get();
      const projectId = entry?.projectSourceId ?? null;
      const projectTitle = projectId
        ? db
            .select({ t: projects.title })
            .from(projects)
            .where(eq(projects.sourceId, projectId))
            .get()?.t
        : null;
      const who = memberNameOf(p.userSourceId) ?? "A team member";
      const where = projectTitle || clientNameOf(entry?.clientSourceId ?? null);
      // The title says what happened ("Time entry updated"): the message says who, and where.
      message =
        ev.type === "timeEntries.create" && entry
          ? `${who} logged ${formatDuration(entry.duration)}${where ? ` on ${where}` : ""}.`
          : `${who}${where ? `: ${where}` : ""}`;
      if (projectId) {
        entityType = "project";
        entitySourceId = projectId;
        linkUrl = `/projects/${projectId}`;
      } else linkUrl = "/time-tracking";
    } else if (ev.type.startsWith("auth.") && typeof p.userSourceId === "string") {
      // "Jane Doe reset their password" (#762): who, and Team Members, never a bare "/".
      const who = memberNameOf(p.userSourceId);
      if (ev.type === "auth.password_reset") message = who ? `${who} reset their password.` : "";
      else if (who) message = who;
      linkUrl = "/team-members";
    } else if (ev.type === "emails.send" || ev.type === "invoices.send_by_email") {
      entityType = stringOrNull(p.entityType) ?? "invoice";
      entitySourceId = stringOrNull(p.sourceId);
      title = "Email sent";
      message = String(p.subject ?? "");
      linkUrl = entitySourceId && entityType === "invoice" ? `/invoices/${entitySourceId}` : "/";
    }

    // Any other event about one record links to it, and names it (#696): never a bare "/".
    if (linkUrl === "/") {
      const resource = stringOrNull(p.resource) ?? ev.type.split(".")[0];
      const page = RECORD_PAGES[resource];
      const id = stringOrNull(p.sourceId);
      if (page && id && !ev.type.endsWith(".delete")) {
        entityType ??= page.entityType;
        entitySourceId ??= id;
        linkUrl =
          resource === "recurringProfiles" ? `${page.path}/${id}/edit` : `${page.path}/${id}`;
        if (!message) message = recordName(resource, id) ?? "";
      } else {
        const [kind, ref] = stringOrNull(p.invoiceSourceId)
          ? ["invoice", stringOrNull(p.invoiceSourceId)]
          : stringOrNull(p.estimateSourceId)
            ? ["estimate", stringOrNull(p.estimateSourceId)]
            : stringOrNull(p.projectSourceId)
              ? ["project", stringOrNull(p.projectSourceId)]
              : clientSourceId
                ? ["client", clientSourceId]
                : [null, null];
        if (kind && ref) {
          entityType ??= kind;
          entitySourceId ??= ref;
          linkUrl = `/${kind}s/${ref}`;
        } else if (page) linkUrl = page.path;
      }
    }

    // Settings changed by another admin: Settings, not the dashboard.
    if (linkUrl === "/" && /^(settings|business_profile|team_members)\./.test(ev.type))
      linkUrl = ev.type.startsWith("team_members.") ? "/team-members" : "/settings";

    // An English (UK) account says Quote for Estimate (#514, #583), in the app's own words only.
    if (quotes && (entityType === "estimate" || /estimate/i.test(ev.type))) {
      title = quoteWording(title);
      if (ev.type !== "emails.send") message = quoteWording(message);
    }

    return {
      id: `event-${ev.id}`,
      eventId: ev.id,
      type: ev.type,
      title,
      message,
      entityType,
      entitySourceId,
      clientSourceId,
      linkUrl,
      action,
      createdAt: ev.receivedAt,
    };
  };
}

export const listNotifications = defineOp({
  access: "session",
  run: (ctx) => {
    const auth = sessionOf(ctx);
    // Client Access and assigned projects: notifications about records the member can't see are left out.
    const items = collectNotifications(ctx, notificationBuilder(ctx));
    const readIds = listReadNotificationIds(
      ctx.sqlite,
      auth.userSourceId,
      items.map((i) => i.eventId),
    );
    const data = items.map(({ eventId, ...item }) => ({ ...item, read: readIds.has(eventId) }));
    // When the bell was last opened, on any device (#595): the red count is what came in since.
    const seenAt = readNotificationsSeenAt(ctx.sqlite, auth.userSourceId);
    return {
      ok: true as const,
      unreadCount: data.filter((i) => !i.read).length,
      seenAt,
      unseenCount: data.filter((i) => !i.read && i.createdAt > seenAt).length,
      data,
    };
  },
});

function notificationVisible(
  ctx: OpContext,
  item: { entityType: string | null; entitySourceId: string | null },
): boolean {
  let id = item.entitySourceId;
  if (!id) return true;
  if (item.entityType === "agreement") {
    // Who the agreement is with decides it, as for its client's documents.
    const client = ctx.db
      .select({ c: agreements.clientSourceId })
      .from(agreements)
      .where(eq(agreements.sourceId, id))
      .get()?.c;
    if (!client) return true;
    item = { entityType: "client", entitySourceId: client };
    id = client;
  }
  const key =
    item.entityType === "invoice"
      ? "invoiceSourceId"
      : item.entityType === "estimate" || item.entityType === "proposal"
        ? "estimateSourceId"
        : item.entityType === "client"
          ? "clientSourceId"
          : null;
  if (item.entityType === "project") {
    // Assigned projects only (employees, contractors), and Client Access.
    const project = ctx.db.select().from(projects).where(eq(projects.sourceId, id)).get();
    if (!project) return true;
    try {
      assertVisible(ctx, "projects", project);
      assertClientRefsVisible(ctx, { clientSourceId: project.clientSourceId ?? null });
      return true;
    } catch {
      return false;
    }
  }
  if (!key) return true;
  try {
    assertClientRefsVisible(ctx, { [key]: id });
    return true;
  } catch {
    return false;
  }
}

export const MarkReadInput = z.object({
  ids: z.array(z.unknown()).optional(),
  all: z.boolean().optional(),
});

export const markRead = defineOp({
  access: "session",
  input: MarkReadInput,
  run: (ctx, body) => {
    const { sqlite } = ctx;
    const auth = sessionOf(ctx);
    const build = notificationBuilder(ctx);
    // "Mark all as read": the notifications the bell shows.
    const shown = () => collectNotifications(ctx, build).map((i) => i.eventId);
    const ids =
      body.all || !body.ids || body.ids.length === 0
        ? shown()
        : body.ids
            .slice(0, 500)
            .map((id) => Number(String(id).replace(/^event-/, "")))
            .filter((n) => Number.isInteger(n));
    markNotificationsRead(sqlite, auth.userSourceId, ids);
    const recent = body.all || !body.ids || body.ids.length === 0 ? ids : shown();
    const read = listReadNotificationIds(sqlite, auth.userSourceId, recent);
    return { ok: true as const, unreadCount: recent.filter((id) => !read.has(id)).length };
  },
});

export const MarkSeenInput = z.object({
  /** The newest notification shown when the bell was opened (an ISO time); unset: now. */
  at: z.string().max(40).optional(),
});

/** POST /api/notifications/seen: the bell was opened. Clears the red count on every device (#595). */
export const markSeen = defineOp({
  access: "session",
  input: MarkSeenInput,
  run: (ctx, body) => {
    const auth = sessionOf(ctx);
    const now = new Date().toISOString();
    // Never later than now, so a wrong clock can't hide notifications still to come.
    const at = body.at && !Number.isNaN(Date.parse(body.at)) && body.at < now ? body.at : now;
    writeNotificationsSeenAt(ctx.sqlite, auth.userSourceId, at);
    return { ok: true as const, seenAt: readNotificationsSeenAt(ctx.sqlite, auth.userSourceId) };
  },
});

/** The switches the caller sets for themselves: all of them for owners and admins (#569). */
function personalKeys(ctx: OpContext): readonly string[] {
  const role = sessionOf(ctx).member.role;
  return role === "owner" || role === "admin" ? PERSONAL_NOTIFICATION_KEYS : TEAM_NOTIFICATION_KEYS;
}

function preferencesView(ctx: OpContext) {
  const auth = sessionOf(ctx);
  const keys = personalKeys(ctx);
  const own = readUserPreferences(ctx.sqlite, auth.userSourceId);
  const effective = userNotificationSettings(readNotificationSettings(ctx.db), own);
  const settings: Record<string, boolean> = {};
  for (const key of keys) settings[key] = effective[key as keyof typeof effective];
  return { ok: true as const, ownerEvents: keys === PERSONAL_NOTIFICATION_KEYS, settings };
}

/** GET /api/notifications/preferences: the caller's own notification switches. */
export const getPreferences = defineOp({
  access: "session",
  run: (ctx) => preferencesView(ctx),
});

export const PreferencesInput = z.record(z.string().max(40), z.boolean());

/** PUT /api/notifications/preferences: change some of the caller's own switches. */
export const updatePreferences = defineOp({
  access: "session",
  input: PreferencesInput,
  run: (ctx, body) => {
    const auth = sessionOf(ctx);
    if (auth.apiTokenId || auth.oauthGrantId)
      throw new OpError(403, "Notification settings are changed from a signed-in browser");
    const keys = new Set(personalKeys(ctx));
    const patch: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(body)) {
      if (!keys.has(key)) throw new OpError(400, `Unknown notification setting: ${key}`);
      patch[key] = value;
    }
    writeUserPreferences(ctx.sqlite, auth.userSourceId, patch);
    return preferencesView(ctx);
  },
});
