import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * POST /api/banking/connections/:sourceId/disconnect (owners and admins). Stops a Plaid or SimpleFIN
 * feed and revokes its credentials; the account keeps its transactions and expenses.
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId/disconnect")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.disconnect", { sourceId: params.sourceId }),
    }),
  },
});
