/**
 * What a business's own links need to know about it (#290): its id, and whether it is business #1.
 * Kept with its database (perDatabase), set when it registers with the directory
 * (src/server/directory/identity.ts).
 *
 * Business #1's links stay as they always were. Another business's public tokens start with its id
 * (`<businessId>.<random>`), and its client portal links carry `?business=<id>`, so the Worker can
 * send them to its Durable Object (src/server/business-routing.ts).
 */
import { perDatabase } from "./runtime/per-database";

type BusinessContext = { businessId: string | null; primary: boolean };

const contextOf = perDatabase<BusinessContext>(() => ({ businessId: null, primary: true }));

export function setBusinessContext(db: object, context: BusinessContext): void {
  Object.assign(contextOf(db), context);
}

/** `<businessId>.` for a business other than #1, else "" (prepended to new public tokens). */
export function publicTokenPrefix(db: object): string {
  const ctx = contextOf(db);
  return !ctx.primary && ctx.businessId ? `${ctx.businessId}.` : "";
}

/**
 * The client portal's path for this business: `/portal`, plus `?business=<id>` for a business
 * other than #1, with `query` (e.g. `card=saved`) added.
 */
export function portalPath(db: object, query = ""): string {
  const ctx = contextOf(db);
  const params = new URLSearchParams(query.replace(/^\?/, ""));
  if (!ctx.primary && ctx.businessId) params.set("business", ctx.businessId);
  const qs = params.toString();
  return qs ? `/portal?${qs}` : "/portal";
}

/** The business id when this isn't business #1 (for links that need it), else null. */
export function nonPrimaryBusinessId(db: object): string | null {
  const ctx = contextOf(db);
  return ctx.primary ? null : ctx.businessId;
}

/**
 * `&business=<id>` for a sign-in link (`/login?reset=…`) of a business other than #1, else "" (#749):
 * the page then sends its requests to that business, where the person is a member.
 */
export function businessLinkParam(db: object): string {
  const id = nonPrimaryBusinessId(db);
  return id ? `&business=${encodeURIComponent(id)}` : "";
}
