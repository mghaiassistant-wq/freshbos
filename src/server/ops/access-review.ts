/**
 * After a password reset: "is anything else still signed in as you?"
 *
 * A reset signs out every session, but personal access tokens and connected apps (MCP OAuth
 * grants) keep working, and an intruder may have created one. Revoking them automatically would
 * break working integrations, so a reset marks the member for review instead (markAccessReview);
 * the app then shows them the list once with "Revoke all" or "Keep them".
 *
 *   GET  /api/auth/access-review            { pending, since, tokens, apps }
 *   POST /api/auth/access-review { revokeAll }  revoke everything (or keep it) and clear the notice
 */
import { z } from "zod";
import { getMeta, setMeta } from "../services/auth-store";
import type { SqlLike } from "../services/auth-store";
import { requireBrowserSession } from "./connected-apps";
import { defineOp } from "./types";
import type { OpContext } from "./types";

const reviewKey = (userSourceId: string) => `access-review:${userSourceId}`;

/** What still has access to the account, besides browser sessions. */
export async function accessItems(ctx: OpContext, userSourceId: string) {
  const identity = ctx.services.identity;
  const [tokens, apps] = await Promise.all([
    identity.listApiTokens(userSourceId),
    identity.listConnectedApps(userSourceId),
  ]);
  return {
    tokens: tokens.map((t) => ({
      id: t.id,
      name: t.name,
      tokenPrefix: t.tokenPrefix,
      readOnly: t.readOnly,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
    })),
    apps: apps.map((a) => ({
      id: a.id,
      clientName: a.clientName,
      redirectHost: a.redirectHost,
      readOnly: a.readOnly,
      createdAt: a.createdAt,
      lastUsedAt: a.lastUsedAt,
    })),
  };
}

/** Asks the member to review their tokens and apps next time they're signed in. */
export function markAccessReview(sqlite: SqlLike, userSourceId: string): void {
  setMeta(sqlite, reviewKey(userSourceId), new Date().toISOString());
}

function clearAccessReview(sqlite: SqlLike, userSourceId: string): void {
  sqlite.prepare("DELETE FROM app_meta WHERE key = ?").run(reviewKey(userSourceId));
}

/** GET /api/auth/access-review */
export const get = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = requireBrowserSession(ctx);
    const since = getMeta(ctx.sqlite, reviewKey(auth.userSourceId));
    if (!since) return { pending: false, since: null, tokens: [], apps: [] };
    const items = await accessItems(ctx, auth.userSourceId);
    if (items.tokens.length === 0 && items.apps.length === 0) {
      // Nothing left to review (revoked on Settings → AI Assistants in the meantime).
      clearAccessReview(ctx.sqlite, auth.userSourceId);
      return { pending: false, since: null, tokens: [], apps: [] };
    }
    return { pending: true, since, ...items };
  },
});

export const ResolveAccessReviewInput = z.object({ revokeAll: z.boolean() });

/** POST /api/auth/access-review { revokeAll } */
export const resolve = defineOp({
  access: "session",
  input: ResolveAccessReviewInput,
  run: async (ctx, { revokeAll }) => {
    const auth = requireBrowserSession(ctx);
    const userSourceId = auth.userSourceId;
    let tokens = 0;
    let apps = 0;
    if (revokeAll) {
      const items = await accessItems(ctx, userSourceId);
      tokens = items.tokens.length;
      await ctx.services.identity.revokeApiTokens(userSourceId);
      apps = await ctx.services.identity.disconnectAllApps(userSourceId);
    }
    clearAccessReview(ctx.sqlite, userSourceId);
    ctx.services.recordEvent(
      revokeAll ? "auth.access_review.revoke_all" : "auth.access_review.keep",
      "auth-api",
      { userSourceId, tokens, apps },
    );
    return { ok: true as const, revokedTokens: tokens, revokedApps: apps };
  },
});
