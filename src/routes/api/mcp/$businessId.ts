import { createFileRoute } from "@tanstack/react-router";
import { mcpPost } from "../../../server/mcp/http";
import { apiHandlers, callOp } from "../../../server/rpc";
import { isBusinessId } from "../../../server/business-id";
import { isBusinessMcpEndpoint } from "../../../server/business-routing";
import { mcpEndpointNotFound } from "../../../server/auth/forward";

/**
 * POST /api/mcp/:businessId: the MCP endpoint of a business other than #1 (#290). Its own OAuth
 * protected resource: a connected app's token for another business doesn't work here. Business #1
 * keeps /api/mcp.
 */
export const Route = createFileRoute("/api/mcp/$businessId")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        // Unknown, or business #1 (whose endpoint is /api/mcp): no endpoint here (#755).
        if (!isBusinessId(params.businessId) || !(await isBusinessMcpEndpoint(params.businessId)))
          return mcpEndpointNotFound();
        return mcpPost(request, (payload) => callOp(request, "mcp.handle", { payload }));
      },
    }),
  },
});
