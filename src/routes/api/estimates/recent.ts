import { createFileRoute } from "@tanstack/react-router";
import { queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/estimates/recent?limit=: the estimates and proposals created most recently, newest first
 * (New Estimate → Create from Recent…, and the Terms a new estimate starts with).
 */
export const Route = createFileRoute("/api/estimates/recent")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "estimates.recent", { limit: queryInt(request, "limit") }),
    }),
  },
});
