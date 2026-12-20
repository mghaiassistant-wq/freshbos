/**
 * Each team member's own notification switches and "bell opened" mark (#569, #595), as FreshBooks:
 * "Email notifications allow owners and admins to each choose which account activity they'd like to
 * be kept updated on through emails."
 *
 * Stored per user in `notification_preferences` (created at startup with the auth tables,
 * src/server/services/auth-store.ts). A switch the member never set follows the business-wide value
 * in Settings → Notifications (the `notifications` settings section), so installs from before #569
 * keep what they chose. The client-email switches stay business-wide.
 */
import type { SqlLike } from "../services/auth-store";

export type StoredPreferences = Record<string, boolean>;

type Row = { user_source_id: string; prefs_json: string | null; seen_at: string | null };

function parse(json: string | null | undefined): StoredPreferences {
  if (!json) return {};
  try {
    const value = JSON.parse(json) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: StoredPreferences = {};
    for (const [k, v] of Object.entries(value)) if (typeof v === "boolean") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** The switches `userSourceId` set themselves (only the ones they changed). */
export function readUserPreferences(sqlite: SqlLike, userSourceId: string): StoredPreferences {
  const row = sqlite
    .prepare("SELECT prefs_json FROM notification_preferences WHERE user_source_id = ?")
    .get(userSourceId) as Row | undefined;
  return parse(row?.prefs_json);
}

/** Every member's own switches, keyed by user: one query for a notification's recipients. */
export function readAllUserPreferences(sqlite: SqlLike): Map<string, StoredPreferences> {
  const rows = sqlite
    .prepare("SELECT user_source_id, prefs_json FROM notification_preferences")
    .all() as Row[];
  return new Map(rows.map((r) => [r.user_source_id, parse(r.prefs_json)]));
}

/** Saves some of `userSourceId`'s switches, keeping the rest. Returns what is stored now. */
export function writeUserPreferences(
  sqlite: SqlLike,
  userSourceId: string,
  patch: StoredPreferences,
): StoredPreferences {
  const next = { ...readUserPreferences(sqlite, userSourceId), ...patch };
  sqlite
    .prepare(
      `INSERT INTO notification_preferences (user_source_id, prefs_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_source_id) DO UPDATE SET prefs_json = excluded.prefs_json, updated_at = excluded.updated_at`,
    )
    .run(userSourceId, JSON.stringify(next), new Date().toISOString());
  return next;
}

/** When `userSourceId` last opened the bell, on any device (an ISO time; "" for never). */
export function readNotificationsSeenAt(sqlite: SqlLike, userSourceId: string): string {
  const row = sqlite
    .prepare("SELECT seen_at FROM notification_preferences WHERE user_source_id = ?")
    .get(userSourceId) as Row | undefined;
  return row?.seen_at ?? "";
}

/** Records that the bell was opened, up to `at`. Never moves the mark back. */
export function writeNotificationsSeenAt(sqlite: SqlLike, userSourceId: string, at: string): void {
  sqlite
    .prepare(
      `INSERT INTO notification_preferences (user_source_id, prefs_json, seen_at, updated_at) VALUES (?, '{}', ?, ?)
       ON CONFLICT(user_source_id) DO UPDATE SET
         seen_at = CASE WHEN coalesce(notification_preferences.seen_at, '') < excluded.seen_at
                        THEN excluded.seen_at ELSE notification_preferences.seen_at END,
         updated_at = excluded.updated_at`,
    )
    .run(userSourceId, at, new Date().toISOString());
}

/**
 * Claims a one-time alert (a document not viewed after a week, an invoice now overdue): false when
 * it was already recorded, so a repeated alarm never records it twice.
 */
export function claimNotificationAlert(sqlite: SqlLike, key: string): boolean {
  const res = sqlite
    .prepare("INSERT OR IGNORE INTO notification_alerts (alert_key, created_at) VALUES (?, ?)")
    .run(key, new Date().toISOString()) as { changes?: number };
  return (res.changes ?? 0) > 0;
}
