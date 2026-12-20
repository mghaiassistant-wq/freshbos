/**
 * The WHERE of `invoices_reminders_idx` (migration 48, #534), on its own so ./schema.ts,
 * ./migrations.ts and the reminders can all import it without an import cycle.
 */

/** One element of late_reminders_json may switch a reminder on: not an object, or `enabled` not false. */
const reminderAt = (i: number) =>
  `coalesce(json_type(late_reminders_json, '$[${i}]') <> 'object'
      or json_type(late_reminders_json, '$[${i}].enabled') not in ('false', 'null'), 0)`;

/**
 * Migration 48: the invoices that may have a reminder or late fee on (`invoices_reminders_idx`'s
 * WHERE). openInvoices (src/server/reminders/reminders.ts) repeats it word for word, which is how
 * SQLite knows it can read the index instead of every invoice: never change it here, add a migration
 * with a new index instead. Loose on purpose; the reminders' JavaScript check still decides:
 *  - open: not archived or deleted, a due date, not paid, not a draft by status;
 *  - a reminder may be on: a JSON string (an encoded list, parsed again in JavaScript), more than
 *    MAX_REMINDERS (3) items, or one of the first three not an object or with `enabled` not false
 *    (a partial index can't hold json_each, so the three are spelled out);
 *  - or a late fee may be on: a JSON string, or an object with `enabled` not false.
 */
export const INVOICE_REMINDERS_WHERE_SQL = `coalesce(visibility_state, 0) = 0
  and due_date is not null
  and coalesce(payment_status, '') <> 'paid'
  and coalesce(status, '') <> 'draft'
  and coalesce(v3_status, '') <> 'draft'
  and coalesce(display_status, '') <> 'draft'
  and ((case when json_valid(late_reminders_json) then
      json_type(late_reminders_json) = 'text'
      or (json_type(late_reminders_json) = 'array' and (json_array_length(late_reminders_json) > 3
        or ${reminderAt(0)}
        or ${reminderAt(1)}
        or ${reminderAt(2)}))
    else 0 end)
    or (case when json_valid(late_fee_json) then
      json_type(late_fee_json) = 'text'
      or (json_type(late_fee_json) = 'object'
        and coalesce(json_type(late_fee_json, '$.enabled') not in ('false', 'null'), 0))
    else 0 end))`;
