import { createFileRoute } from "@tanstack/react-router";
import { MarkExpensesAsBillPaymentInput } from "../../../server/ops/expense-bill-payment";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/expenses/mark-bill-payment { sourceIds, billSourceId }: Expenses → Bulk Actions → Mark
 * as Bill Payment (#303). Each expense becomes a payment of the bill and leaves the expense list.
 */
export const Route = createFileRoute("/api/expenses/mark-bill-payment")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "expenses.markAsBillPayment",
          await readJson(request, MarkExpensesAsBillPaymentInput),
        ),
    }),
  },
});
