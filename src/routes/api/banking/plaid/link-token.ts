import { createFileRoute } from "@tanstack/react-router";
import { PlaidLinkTokenInput } from "../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/banking/plaid/link-token { connectionSourceId? } (owners and admins). With
 * connectionSourceId, Link opens in update mode to reconnect that account's login. Credentials come
 * only from the server.
 */
export const Route = createFileRoute("/api/banking/plaid/link-token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "banking.plaidLinkToken", await readJson(request, PlaidLinkTokenInput)),
    }),
  },
});
