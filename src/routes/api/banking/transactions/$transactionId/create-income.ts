import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * POST /api/banking/transactions/:transactionId/create-income: record unmatched money in as new
 * other income, matched to it. 409 when the transaction is already matched.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/create-income")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "banking.transactions.createIncome", {
          transactionId: params.transactionId,
        }),
    }),
  },
});
