import { createFileRoute } from "@tanstack/react-router";
import { CreateExpenseBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * GET /api/banking/transactions/:transactionId/create-expense: what the Create expense dialog fills
 * in (the suggested category, vendor, tax). POST { categorySourceId?, vendor?, taxName1?, ... }:
 * record an unmatched charge as a new expense, matched to it. 409 when it's already matched.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/create-expense")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.transactions.expenseSuggestion", {
          transactionId: params.transactionId,
        }),
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.createExpense", {
          transactionId: params.transactionId,
          body: await readJson(request, CreateExpenseBody),
        }),
    }),
  },
});
