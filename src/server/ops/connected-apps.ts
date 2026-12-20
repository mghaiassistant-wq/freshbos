/**
 * Connected apps: MCP clients (Claude and others) a member approved through OAuth sign-in
 * (Better Auth's MCP plugin, src/server/auth/better-auth.ts). Settings → AI Assistants & MCP lists
 * them; disconnecting deletes the consent and revokes the app's tokens, which stops its access
 * tokens at once (src/server/auth/mcp-token.ts checks the consent on every request).
 *
 *   GET    /api/auth/connected-apps        the signed-in member's apps
 *   DELETE /api/auth/connected-apps/:id    disconnect one
 */
import { z } from "zod";
import { MCP_WRITE_SCOPE } from "../auth/better-auth";
import type { SqlLike } from "../services/auth-store";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export type ConnectedApp = {
  id: string;
  clientId: string;
  clientName: string;
  /** Host the app receives sign-ins at, e.g. claude.ai or localhost. */
  redirectHost: string;
  readOnly: boolean;
  createdAt: string | null;
  lastUsedAt: string | null;
  /** When the connection lapses unless the app refreshes it. */
  expiresAt: string | null;
};

function jsonList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return value.split(/\s+/).filter(Boolean);
  }
}

function hostOf(uri: string | undefined): string {
  if (!uri) return "";
  try {
    const url = new URL(uri);
    return url.host || `${url.protocol}//`;
  } catch {
    return uri;
  }
}

const iso = (ms: number | null) => (ms ? new Date(Number(ms)).toISOString() : null);

export function requireBrowserSession(ctx: OpContext) {
  const auth = ctx.session!;
  if (auth.apiTokenId || auth.oauthGrantId)
    throw new OpError(403, "Connected apps can only be managed from a signed-in session");
  return auth;
}

/** The member's connected apps, from an identity database (the directory's). */
export function listConnectedAppsIn(sqlite: SqlLike, userSourceId: string): ConnectedApp[] {
  const rows = sqlite
    .prepare(
      `SELECT c.id, c.client_id, c.scopes, c.created_at, o.name, o.redirect_uris,
         MAX(
           COALESCE((SELECT MAX(r.created_at) FROM oauth_refresh_token r
             WHERE r.user_id = c.user_id AND r.client_id = c.client_id), 0),
           COALESCE((SELECT u.last_used_at FROM oauth_app_usage u
             WHERE u.user_id = c.user_id AND u.client_id = c.client_id), 0)
         ) AS last_used_at,
         (SELECT MAX(r.expires_at) FROM oauth_refresh_token r
            WHERE r.user_id = c.user_id AND r.client_id = c.client_id AND r.revoked IS NULL) AS expires_at
       FROM oauth_consent c JOIN oauth_client o ON o.client_id = c.client_id
       WHERE c.user_id = ?
       ORDER BY c.created_at DESC`,
    )
    .all(userSourceId) as Array<{
    id: string;
    client_id: string;
    scopes: string;
    created_at: number | null;
    name: string | null;
    redirect_uris: string | null;
    last_used_at: number | null;
    expires_at: number | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    clientId: row.client_id,
    clientName: row.name || hostOf(row.client_id) || "Unnamed app",
    redirectHost: hostOf(jsonList(row.redirect_uris)[0]),
    readOnly: !jsonList(row.scopes).includes(MCP_WRITE_SCOPE),
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at),
    expiresAt: iso(row.expires_at),
  }));
}

/** Records that a connected app's token was used (at most once a minute per app, #755). */
export function markAppUsed(sqlite: SqlLike, userSourceId: string, clientId: string): void {
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO oauth_app_usage (user_id, client_id, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id, client_id) DO UPDATE SET last_used_at = excluded.last_used_at
       WHERE oauth_app_usage.last_used_at < excluded.last_used_at - 60000`,
    )
    .run(userSourceId, clientId, now);
}

/** Deletes the member's consent for an app and revokes its tokens, which stops it at once. */
export function disconnectAppIn(sqlite: SqlLike, userSourceId: string, clientId: string): void {
  const now = Date.now();
  sqlite
    .prepare("DELETE FROM oauth_consent WHERE user_id = ? AND client_id = ?")
    .run(userSourceId, clientId);
  sqlite
    .prepare("DELETE FROM oauth_app_usage WHERE user_id = ? AND client_id = ?")
    .run(userSourceId, clientId);
  for (const table of ["oauth_access_token", "oauth_refresh_token"])
    sqlite
      .prepare(
        `UPDATE ${table} SET revoked = ? WHERE user_id = ? AND client_id = ? AND revoked IS NULL`,
      )
      .run(now, userSourceId, clientId);
}

/** GET /api/auth/connected-apps */
export const list = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = requireBrowserSession(ctx);
    return { data: await ctx.services.identity.listConnectedApps(auth.userSourceId) };
  },
});

/** DELETE /api/auth/connected-apps/:id */
export const revoke = defineOp({
  access: "session",
  input: z.object({ id: z.string().min(1).max(100) }),
  run: async (ctx, { id }) => {
    const auth = requireBrowserSession(ctx);
    const clientId = await ctx.services.identity.disconnectConsent(auth.userSourceId, id);
    if (!clientId) throw new OpError(404, "Connected app not found");
    ctx.services.recordEvent("auth.oauth.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      clientId,
    });
    return { ok: true as const };
  },
});
