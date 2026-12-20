import { createFileRoute } from "@tanstack/react-router";
import { SyncBody } from "../../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * POST /api/banking/connections/:sourceId/sync (owners and admins). `{ reconnect: true }` after Plaid
 * Link update mode also puts a Disconnected account back on its login before syncing.
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId/sync")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.sync", {
          sourceId: params.sourceId,
          ...(await readJson(request, SyncBody)),
        }),
    }),
  },
});
