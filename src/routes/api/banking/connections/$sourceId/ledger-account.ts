import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * POST /api/banking/connections/:sourceId/ledger-account: adds an account for this bank account or
 * credit card to the chart of accounts and posts its matched transactions there.
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId/ledger-account")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.createLedgerAccount", { sourceId: params.sourceId }),
    }),
  },
});
