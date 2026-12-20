import { createFileRoute } from "@tanstack/react-router";
import { NewPlaidAccountsBody } from "../../../../../server/ops/domain-banking";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * POST /api/banking/connections/:sourceId/new-accounts (owners and admins), after Plaid's
 * NEW_ACCOUNTS_AVAILABLE (#340): fetches the login's accounts again and clears "New accounts
 * available". { dismiss: true } only clears it.
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId/new-accounts")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.newPlaidAccounts", {
          sourceId: params.sourceId,
          body: await readJson(request, NewPlaidAccountsBody),
        }),
    }),
  },
});
