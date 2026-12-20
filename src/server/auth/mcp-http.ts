/**
 * Small helpers shared by the Worker routes and the Durable Object for the MCP endpoint's OAuth:
 * the public origin of a request and the `WWW-Authenticate` challenge on a 401 (RFC 9728), which
 * points MCP clients at the protected resource metadata Better Auth serves.
 */
export const MCP_PATH = "/api/mcp";

/**
 * The MCP endpoint: `/api/mcp` (business #1) or `/api/mcp/<businessId>` (another business, #290).
 * Each is its own OAuth protected resource, so a connected app's token works for one business.
 */
export function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH || /^\/api\/mcp\/biz_[a-f0-9]{10}$/.test(pathname);
}

/** The public origin of a request (https when a TLS proxy says so). */
export function originOf(requestUrl: string, forwardedProto?: string | null): string {
  const url = new URL(requestUrl);
  if (url.protocol === "http:" && forwardedProto === "https") url.protocol = "https:";
  return url.origin;
}

/** `WWW-Authenticate` for a 401 from /api/mcp. */
export function mcpChallenge(
  origin: string,
  opts: { invalidToken?: boolean; path?: string } = {},
): string {
  const parts = [
    `resource_metadata="${origin}/.well-known/oauth-protected-resource${opts.path ?? MCP_PATH}"`,
    `scope="mcp:read mcp:write"`,
  ];
  if (opts.invalidToken)
    parts.push(
      'error="invalid_token"',
      'error_description="The access token is invalid or expired"',
    );
  return `Bearer ${parts.join(", ")}`;
}
