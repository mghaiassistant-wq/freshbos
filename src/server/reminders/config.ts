/**
 * Where an invoice's reminders and late fee come from, the way FreshBooks does it:
 *
 *  - Each invoice keeps its own copy (invoices.late_reminders_json / late_fee_json). It's set when
 *    the invoice is created and can be edited on the invoice ("Settings for this invoice").
 *  - A new invoice copies its client's settings when the client has their own, otherwise the defaults
 *    from Settings → Reminders. Changing the defaults only affects new invoices.
 *  - Turning reminders on or off for a client also updates that client's unpaid invoices, and so does
 *    switching the client back to the defaults. A client's late fee only applies to new invoices, and
 *    setting an invoice's late fee (creating or editing it) also saves it as the client's late fee for
 *    their future invoices.
 */
import { and, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { clients, invoices } from "../../db/schema";
import {
  lateFeeProblem,
  normalizeLateFee,
  normalizeReminders,
  normalizeRemindersSettings,
} from "../../shared/late-payments";
import type { LateFee, LateReminder, RemindersSettings } from "../../shared/late-payments";
import { readSettings } from "../settings-store";

/** Settings → Reminders, with defaults filled in. */
export function readRemindersSettings(db: DatabaseClient): RemindersSettings {
  const all = readSettings(db) as Record<string, unknown>;
  return normalizeRemindersSettings(all.reminders);
}

/** Body keys an invoice or client write may use to set reminders. */
export function remindersFromBody(
  body: Record<string, unknown>,
): LateReminder[] | null | undefined {
  const v = body.lateReminders ?? body.late_reminders;
  if (v === undefined) return undefined;
  return normalizeReminders(v);
}

/** Body keys an invoice or client write may use to set the late fee. */
export function lateFeeFromBody(
  body: Record<string, unknown>,
  /**
   * The currency the fee is charged in: a flat fee with more decimals than it keeps is a 400 (#804).
   * `false` for a fee that is already stored (not checked again).
   */
  currency?: string | null | false,
): LateFee | null | undefined {
  const v = body.lateFee ?? body.late_fee;
  if (v === undefined) return undefined;
  const problem = currency === false ? null : lateFeeProblem(v, currency);
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  return normalizeLateFee(v);
}

/** What a new invoice for this client starts with: the client's own settings, else the defaults. */
export function lateSettingsForNewInvoice(
  db: DatabaseClient,
  clientSourceId: string | null,
): { lateReminders: LateReminder[]; lateFee: LateFee } {
  const defaults = readRemindersSettings(db);
  const client = clientSourceId
    ? db
        .select({ r: clients.lateRemindersJson, f: clients.lateFeeJson })
        .from(clients)
        .where(eq(clients.sourceId, clientSourceId))
        .get()
    : undefined;
  return {
    lateReminders: normalizeReminders(client?.r) ?? defaults.reminders,
    lateFee: normalizeLateFee(client?.f) ?? defaults.lateFee,
  };
}

/**
 * A client's reminders changed: their unpaid invoices (drafts included) take them too, as in
 * FreshBooks, where turning reminders on for a client covers their existing invoices.
 */
export function applyClientRemindersToOpenInvoices(
  db: DatabaseClient,
  clientSourceId: string,
  reminders: LateReminder[] | null,
): void {
  if (!reminders) return;
  const open = db
    .select({ sourceId: invoices.sourceId, rawJson: invoices.rawJson })
    .from(invoices)
    .where(
      and(
        eq(invoices.clientSourceId, clientSourceId),
        sql`coalesce(${invoices.paymentStatus}, 'unpaid') != 'paid'`,
      ),
    )
    .all();
  for (const inv of open) {
    const raw =
      typeof inv.rawJson === "object" && inv.rawJson !== null && !Array.isArray(inv.rawJson)
        ? { ...(inv.rawJson as Record<string, unknown>) }
        : {};
    raw.late_reminders = reminders;
    db.update(invoices)
      .set({ lateRemindersJson: reminders, rawJson: raw })
      .where(eq(invoices.sourceId, inv.sourceId))
      .run();
  }
}

/** An invoice's late fee was set: it's the client's late fee for their future invoices (FreshBooks). */
export function saveClientLateFee(db: DatabaseClient, clientSourceId: string, fee: LateFee): void {
  const c = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!c) return;
  const raw =
    typeof c.rawJson === "object" && c.rawJson !== null && !Array.isArray(c.rawJson)
      ? { ...(c.rawJson as Record<string, unknown>) }
      : {};
  raw.late_fee = fee;
  db.update(clients)
    .set({ lateFeeJson: fee, rawJson: raw })
    .where(eq(clients.sourceId, clientSourceId))
    .run();
}
