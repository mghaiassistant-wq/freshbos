/**
 * Worker side of Better Auth: serialises the request, runs it in the database Durable Object (one
 * RPC, like `callDb`) and rebuilds the response.
 */
import { requestStub } from "../rpc";
import { isBusinessId } from "../business-id";
import { isBusinessMcpEndpoint } from "../business-routing";
import { BodyTooLargeError, readLimitedText } from "../request-body";
import type { SerializedRequest } from "./handler";

const MAX_BODY = 64 * 1024;

/**
 * The Better Auth endpoints Freshbos exposes. Password sign-in goes through /api/auth/login, which
 * checks the member's status and runs Better Auth's sign-in in-process. Everything else stays
 * closed: self sign-up, account
 * management (Freshbos has its own), and the OAuth provider's client and consent administration
 * (connected apps are managed through /api/auth/connected-apps).
 */
const BETTER_AUTH_PATHS = new Set([
  "/api/auth/get-session",
  "/api/auth/two-factor/enable",
  "/api/auth/two-factor/disable",
  "/api/auth/two-factor/verify-totp",
  "/api/auth/two-factor/verify-backup-code",
  "/api/auth/two-factor/generate-backup-codes",
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/consent",
  "/api/auth/oauth2/continue",
  "/api/auth/oauth2/public-client",
  "/api/auth/jwks",
  "/api/auth/.well-known/oauth-authorization-server",
  "/api/auth/.well-known/openid-configuration",
]);

export function isBetterAuthPath(pathname: string): boolean {
  return BETTER_AUTH_PATHS.has(pathname);
}

export async function forwardToAuth(request: Request): Promise<Response> {
  let body: string | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    try {
      // Bounded while reading: a chunked body without Content-Length is never buffered whole.
      body = await readLimitedText(request, MAX_BODY);
    } catch (err) {
      if (!(err instanceof BodyTooLargeError)) throw err;
      return new Response(JSON.stringify({ error: "Request body is too large" }), { status: 413 });
    }
  }
  const headers: Array<[string, string]> = [];
  request.headers.forEach((value, key) => headers.push([key, value]));
  const serialized: SerializedRequest = { method: request.method, url: request.url, headers, body };
  // Better Auth runs in the directory; the business records the audit events (the request's
  // business: the one switched to, or business #1).
  const target = await requestStub(request);
  if (!target) return new Response(JSON.stringify({ error: "Unknown business" }), { status: 404 });
  const res = await target.stub.auth(serialized, { doName: target.doName });
  const out = new Headers();
  for (const [key, value] of res.headers) out.append(key, value);
  out.set("X-Content-Type-Options", "nosniff");
  return new Response(res.status === 204 || res.status === 304 ? null : res.body, {
    status: res.status,
    headers: out,
  });
}

/**
 * OAuth discovery at the site root (`/.well-known/oauth-protected-resource[/api/mcp]`,
 * `/.well-known/oauth-authorization-server[/api/auth]`, `/.well-known/openid-configuration`):
 * answered by Better Auth in the Durable Object. Null for any other path.
 */
export function handleWellKnown(request: Request): Promise<Response> | null {
  const { pathname } = new URL(request.url);
  if (
    !pathname.startsWith("/.well-known/oauth-") &&
    !pathname.startsWith("/.well-known/openid-configuration")
  )
    return null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS")
    return Promise.resolve(new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }));
  const business = /^\/\.well-known\/oauth-protected-resource\/api\/mcp\/([^/]+)\/?$/.exec(
    pathname,
  )?.[1];
  if (business !== undefined) return businessResourceMetadata(request, business);
  return forwardToAuth(request);
}

/** Metadata of `/api/mcp/<id>`: only for a business that has that endpoint (#755), else 404. */
async function businessResourceMetadata(request: Request, businessId: string): Promise<Response> {
  if (!isBusinessId(businessId) || !(await isBusinessMcpEndpoint(businessId)))
    return mcpEndpointNotFound();
  return forwardToAuth(request);
}

/** No MCP endpoint at this path: an unknown business, or business #1 (whose endpoint is /api/mcp). */
export function mcpEndpointNotFound(): Response {
  return new Response(
    JSON.stringify({
      error:
        "No MCP endpoint here. Your first business uses /api/mcp; another business uses /api/mcp/<its id>, as shown in AI Assistants.",
    }),
    {
      status: 404,
      headers: { "content-type": "application/json", "X-Content-Type-Options": "nosniff" },
    },
  );
}
