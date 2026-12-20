import { createFileRoute } from "@tanstack/react-router";
import { queryValue } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/dashboard/revenue-expenses?currency=: the dashboard's Revenue and Expenses widget, six
 * months of invoices (received and outstanding) and bills (paid and outstanding)
 * (src/server/ops/dashboard-revenue-expenses.ts).
 */
export const Route = createFileRoute("/api/dashboard/revenue-expenses")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "dashboard.revenueExpenses", {
          currency: queryValue(request, "currency"),
        }),
    }),
  },
});
