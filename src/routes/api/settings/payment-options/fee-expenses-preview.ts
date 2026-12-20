import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * GET /api/settings/payment-options/fee-expenses-preview?from=YYYY-MM-DD: how many processing-fee
 * expenses saving Payment Options with that date adds (src/server/ops/fee-expenses-preview.ts).
 * Owners and admins.
 */
export const Route = createFileRoute("/api/settings/payment-options/fee-expenses-preview")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "settings.feeExpensesPreview", {
          from: new URL(request.url).searchParams.get("from") ?? "",
        }),
    }),
  },
});
