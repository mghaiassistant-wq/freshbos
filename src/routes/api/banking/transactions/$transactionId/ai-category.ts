import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * GET /api/banking/transactions/:transactionId/ai-category: the AI's category for an unmatched
 * charge and why (when AI categorization is set up), cached on the transaction.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/ai-category")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.transactions.aiCategory", {
          transactionId: params.transactionId,
        }),
    }),
  },
});
