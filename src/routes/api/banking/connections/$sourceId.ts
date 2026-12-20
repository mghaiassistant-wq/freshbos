import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * GET /api/banking/connections/:sourceId: what removing the account would delete and keep.
 * DELETE /api/banking/connections/:sourceId: remove the account, its imported transactions and the
 * expenses created from them that were never changed (feeds: owners and admins).
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.removalPreview", { sourceId: params.sourceId }),
      DELETE: ({ request, params }) =>
        callDb(request, "banking.removeConnection", { sourceId: params.sourceId }),
    }),
  },
});
