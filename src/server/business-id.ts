/**
 * Business ids (#290): `biz_` and 10 hex characters, opaque (they never contain the Durable Object
 * name). Business #1 has one too, but a link or webhook without an id goes to business #1.
 */
const BUSINESS_ID = /^biz_[a-f0-9]{10}$/;

export function isBusinessId(value: string | null | undefined): value is string {
  return typeof value === "string" && BUSINESS_ID.test(value);
}

/**
 * The business a public token names: tokens of a business other than #1 start with its id,
 * `<businessId>.<random>`. Null: no prefix (business #1).
 */
export function businessOfToken(token: string): string | null {
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const prefix = token.slice(0, dot);
  return isBusinessId(prefix) ? prefix : null;
}

export const BUSINESS_HEADER = "x-freshbos-business";
export const BUSINESS_COOKIE = "freshbos_business";
export const BUSINESS_QUERY = "business";

/** Path patterns that carry the business themselves. */
const PUBLIC_TOKEN_PATH = /^\/api\/public\/(?:invoices|estimates|agreements)\/([^/]+)/;
const FIRST_BUSINESS_PATH = /^\/api\/(?:webhooks\/(?:stripe|paypal|plaid)|mcp)\/?$/;
const ID_IN_PATH = /^\/api\/(?:webhooks\/(?:stripe|paypal|plaid)|mcp)\/([^/]+)\/?$/;
const CLIENT_FACING_PATH = /^\/api\/(?:public|portal)(?:\/|$)/;

function cookieValue(cookie: string | null, name: string): string | null {
  if (!cookie) return null;
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookie);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return null;
  }
}

/**
 * The business a request names: an id, null for business #1, or "invalid" when it names something
 * that isn't a business id.
 */
export function requestedBusiness(request: Request): string | null | "invalid" {
  return requestedBusinessWithSource(request).id;
}

/** Where the business a request names came from (see requestedBusiness). */
export type BusinessSource = "path" | "header" | "query" | "cookie" | null;

/**
 * requestedBusiness, and where the id came from. Only the `freshbos_business` cookie may be stale
 * (the business it remembers was archived, or the person left it): the Worker then ignores it.
 */
export function requestedBusinessWithSource(request: Request): {
  id: string | null | "invalid";
  source: BusinessSource;
} {
  return requestedBusinessOf(request);
}

function requestedBusinessOf(request: Request): {
  id: string | null | "invalid";
  source: BusinessSource;
} {
  const url = new URL(request.url);
  const path = url.pathname;
  const publicToken = PUBLIC_TOKEN_PATH.exec(path);
  if (publicToken) {
    let token = publicToken[1]!;
    try {
      token = decodeURIComponent(token);
    } catch {
      return { id: null, source: "path" };
    }
    return { id: businessOfToken(token), source: "path" };
  }
  const inPath = ID_IN_PATH.exec(path);
  if (inPath) return { id: isBusinessId(inPath[1]) ? inPath[1] : "invalid", source: "path" };
  // The bare MCP endpoint and webhook URLs are business #1's, whatever else the request names: a
  // connected app's token (or a webhook secret) is bound to its endpoint's business.
  if (FIRST_BUSINESS_PATH.test(path)) return { id: null, source: "path" };
  const named = (value: string | null): string | null | "invalid" =>
    value === null || value === "" ? null : isBusinessId(value) ? value : "invalid";
  const header = named(request.headers.get(BUSINESS_HEADER));
  if (header !== null) return { id: header, source: "header" };
  const query = named(url.searchParams.get(BUSINESS_QUERY));
  if (query !== null) return { id: query, source: "query" };
  // A client's page never follows the staff member's last choice of business.
  if (CLIENT_FACING_PATH.test(path)) return { id: null, source: null };
  const cookie = named(cookieValue(request.headers.get("cookie"), BUSINESS_COOKIE));
  return { id: cookie, source: cookie === null ? null : "cookie" };
}

/** Forgets the remembered business (a stale `freshbos_business` cookie). */
export const CLEAR_BUSINESS_COOKIE = `${BUSINESS_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`;

/** Set on an answer to someone signed in who isn't a member of the business (rpc.ts callOp). */
export const NOT_MEMBER_HEADER = "X-Freshbos-Not-Member";
