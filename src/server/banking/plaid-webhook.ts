/**
 * Plaid webhooks (POST /api/webhooks/plaid, #285): new transactions are synced right away, and a
 * bank that needs the owner is flagged as soon as Plaid knows, instead of at the next daily refresh.
 *
 * Verification (https://plaid.com/docs/api/webhooks/webhook-verification/): the `Plaid-Verification`
 * header is an ES256 JWT signed with a key fetched by its `kid` from /webhook_verification_key/get.
 * Its `iat` must be under 5 minutes old and its `request_body_sha256` the SHA-256 of the raw body.
 * Anything else is rejected.
 *
 * Handled (anything else is acknowledged and ignored):
 * - TRANSACTIONS SYNC_UPDATES_AVAILABLE: the login's accounts are due for a sync now; the Durable
 *   Object alarm runs it (bank-refresh.ts), so Plaid gets its answer at once.
 * - ITEM ERROR with ITEM_LOGIN_REQUIRED (or another sign-in error), USER_PERMISSION_REVOKED,
 *   USER_ACCOUNT_REVOKED (one account): the accounts are marked Reconnect needed and the owners are
 *   told once (the same `banking.connection_broken` email and push as a failed daily refresh).
 * - ITEM PENDING_EXPIRATION / PENDING_DISCONNECT: the login still works, but consent ends soon. The
 *   accounts show a warning with Reconnect, and the owners are told once.
 * - ITEM LOGIN_REPAIRED: the warning or error is cleared and a sync is queued.
 * - ITEM NEW_ACCOUNTS_AVAILABLE (#340): the bank has an account the login doesn't share yet. The
 *   login's accounts are marked `newAccountsAvailable`; Banking shows "New accounts available" with
 *   Add accounts, which opens Link update mode with account selection
 *   (https://plaid.com/docs/link/update-mode/) and then Choose accounts.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bankConnections } from "../../db/schema";
import { UNLINKED_STATUS } from "../services/banking-service";
import { markConnectionBroken, needsReconnect } from "./bank-refresh";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;
type Connection = typeof bankConnections.$inferSelect;

export const PLAID_WEBHOOK_MAX_BYTES = 64 * 1024;
/** How old a webhook's `iat` may be (Plaid: "not more than 5 minutes old"). */
const MAX_AGE_SECONDS = 5 * 60;
const SOURCE = "plaid-webhook";

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function base64UrlBytes(part: string): Uint8Array<ArrayBuffer> {
  const b64 = part.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64UrlJson(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(base64UrlBytes(part))) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type PlaidJwk = {
  kty: string;
  crv: string;
  x: string;
  y: string;
  expired_at?: number | null;
};

/**
 * Checks a `Plaid-Verification` JWT against the raw body. Returns null when it is genuine, or why it
 * isn't. `getKey` fetches Plaid's key by id (cached by the caller).
 */
export async function verifyPlaidWebhook(input: {
  rawBody: string;
  token: string | null | undefined;
  getKey: (keyId: string) => Promise<PlaidJwk | null>;
  nowSeconds?: number;
}): Promise<string | null> {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const parts = (input.token ?? "").trim().split(".");
  if (parts.length !== 3) return "missing or malformed Plaid-Verification header";
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = base64UrlJson(headerPart);
  if (!header || header.alg !== "ES256") return "unexpected JWT algorithm";
  if (typeof header.kid !== "string" || !header.kid) return "JWT has no key id";
  const jwk = await input.getKey(header.kid);
  if (!jwk) return "unknown verification key";
  if (typeof jwk.expired_at === "number" && jwk.expired_at > 0 && jwk.expired_at < now)
    return "expired verification key";
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      base64UrlBytes(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return "invalid signature";
  const payload = base64UrlJson(payloadPart);
  if (!payload || typeof payload.iat !== "number") return "JWT has no issue time";
  if (now - payload.iat > MAX_AGE_SECONDS || payload.iat - now > MAX_AGE_SECONDS)
    return "webhook is too old";
  const expected =
    typeof payload.request_body_sha256 === "string" ? payload.request_body_sha256 : "";
  if (!constantTimeEqual(await sha256Hex(input.rawBody), expected.toLowerCase()))
    return "body does not match its signature";
  return null;
}

export type PlaidWebhookEvent = {
  webhook_type?: string;
  webhook_code?: string;
  item_id?: string;
  account_id?: string;
  error?: { error_code?: string; error_message?: string; display_message?: string } | null;
  consent_expiration_time?: string | null;
  disconnect_time?: string | null;
  reason?: string | null;
};

/** The accounts still linked on a Plaid login. */
function loginConnections(db: DatabaseClient, itemId: string): Connection[] {
  return db
    .select()
    .from(bankConnections)
    .all()
    .filter((row) => {
      const raw = isRecord(row.rawJson) ? row.rawJson : {};
      return raw.provider === "plaid" && raw.itemId === itemId && row.status !== UNLINKED_STATUS;
    });
}

function setRaw(
  db: DatabaseClient,
  conn: Connection,
  raw: Record<string, unknown>,
  status?: string,
) {
  db.update(bankConnections)
    .set({ rawJson: raw, ...(status ? { status } : {}) })
    .where(eq(bankConnections.sourceId, conn.sourceId))
    .run();
}

/** Due for a sync now; the Durable Object alarm runs it (bank-refresh.ts). */
function requestSync(db: DatabaseClient, conns: Connection[], at: string) {
  for (const conn of conns) {
    if (conn.status === "disconnected") continue;
    setRaw(db, conn, { ...(isRecord(conn.rawJson) ? conn.rawJson : {}), syncRequestedAt: at });
  }
}

const formatDay = (iso: string | null | undefined) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
};

export type PlaidWebhookOutcome =
  | { ok: true; ignored: true; reason: string }
  | {
      ok: true;
      action: "sync" | "reconnect_needed" | "expiring" | "repaired" | "new_accounts";
      accounts: number;
    };

/** Applies a verified Plaid webhook. */
export function handlePlaidWebhookEvent(
  deps: { db: DatabaseClient; recordEvent: RecordEvent },
  event: PlaidWebhookEvent,
  now: Date = new Date(),
): PlaidWebhookOutcome {
  const { db } = deps;
  const type = String(event.webhook_type ?? "");
  const code = String(event.webhook_code ?? "");
  const itemId = typeof event.item_id === "string" ? event.item_id : "";
  if (!itemId) return { ok: true, ignored: true, reason: "no item_id" };
  const conns = loginConnections(db, itemId);
  if (!conns.length) return { ok: true, ignored: true, reason: "unknown or disconnected login" };
  const at = now.toISOString();

  if (type === "TRANSACTIONS" && code === "SYNC_UPDATES_AVAILABLE") {
    requestSync(db, conns, at);
    return { ok: true, action: "sync", accounts: conns.length };
  }
  if (type !== "ITEM") return { ok: true, ignored: true, reason: `${type} ${code}` };

  const broken = (targets: Connection[], message: string) => {
    for (const conn of targets) markConnectionBroken(deps, conn, message, SOURCE, at);
    return { ok: true as const, action: "reconnect_needed" as const, accounts: targets.length };
  };

  switch (code) {
    case "ERROR": {
      const errorCode = event.error?.error_code ?? "";
      const err = Object.assign(new Error(errorCode), { plaidErrorCode: errorCode });
      if (!errorCode || !needsReconnect(err))
        return { ok: true, ignored: true, reason: `ITEM ERROR ${errorCode}` };
      return broken(
        conns,
        event.error?.display_message ||
          event.error?.error_message ||
          "The bank needs you to sign in again.",
      );
    }
    case "USER_PERMISSION_REVOKED":
      return broken(
        conns,
        "Access to this bank was revoked at the bank or in Plaid. Reconnect to keep importing.",
      );
    case "USER_ACCOUNT_REVOKED": {
      const account = conns.filter((c) => {
        const raw = isRecord(c.rawJson) ? c.rawJson : {};
        return raw.plaidAccountId === event.account_id;
      });
      if (!account.length) return { ok: true, ignored: true, reason: "account not imported" };
      return broken(
        account,
        "Access to this account was revoked at the bank. Reconnect to keep importing.",
      );
    }
    case "PENDING_EXPIRATION":
    case "PENDING_DISCONNECT": {
      const until = formatDay(event.consent_expiration_time ?? event.disconnect_time);
      const message = until
        ? `The bank connection expires on ${until}. Reconnect before then to keep importing.`
        : "The bank connection expires soon. Reconnect to keep importing.";
      let told = false;
      for (const conn of conns) {
        const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
        if (isRecord(raw.connection_warning)) continue; // the owners were told already
        setRaw(db, conn, { ...raw, connection_warning: { message, at, expiresAt: until } });
        if (told) continue;
        told = true;
        deps.recordEvent("banking.connection_broken", SOURCE, {
          connectionSourceId: conn.sourceId,
          institutionName: conn.institutionName,
          accountName: conn.accountName,
          message,
          brokenAt: at,
          expiring: true,
        });
      }
      return { ok: true, action: "expiring", accounts: conns.length };
    }
    case "LOGIN_REPAIRED": {
      for (const conn of conns) {
        const {
          connection_error: _e,
          connection_warning: _w,
          ...rest
        } = isRecord(conn.rawJson) ? conn.rawJson : {};
        setRaw(db, conn, { ...rest, syncRequestedAt: at }, "connected");
      }
      return { ok: true, action: "repaired", accounts: conns.length };
    }
    case "NEW_ACCOUNTS_AVAILABLE": {
      for (const conn of conns) {
        const raw = isRecord(conn.rawJson) ? conn.rawJson : {};
        if (raw.newAccountsAvailable) continue;
        setRaw(db, conn, { ...raw, newAccountsAvailable: at });
      }
      return { ok: true, action: "new_accounts", accounts: conns.length };
    }
    default:
      return { ok: true, ignored: true, reason: `ITEM ${code}` };
  }
}
