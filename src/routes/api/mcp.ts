import { createFileRoute } from "@tanstack/react-router";
import { mcpPost } from "../../server/mcp/http";
import { apiHandlers, callOp } from "../../server/rpc";

/**
 * POST /api/mcp — Freshbos MCP (Model Context Protocol) Streamable HTTP endpoint.
 *
 * Authenticates via `Authorization: Bearer <fbos_...>` (personal access token), an OAuth access
 * token from a connected app (a JWT from Better Auth, src/server/auth/mcp-token.ts) or a Freshbos session
 * cookie/bearer token, and dispatches JSON-RPC 2.0 messages inside the Durable Object. A 401 points
 * OAuth clients at the protected resource metadata (RFC 9728), which starts sign-in in Claude.
 */
export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) =>
        mcpPost(request, (payload) => callOp(request, "mcp.handle", { payload })),
    }),
  },
});
