import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * GET / POST /api/invoices/:sourceId/charge/paypal-hold: a PayPal capture whose answer was lost holds
 * the invoice (#659). Owners and admins see it and, after checking the order in PayPal, release it.
 */
export const Route = createFileRoute("/api/invoices/$sourceId/charge/paypal-hold")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "invoices.paypalHold", { sourceId: params.sourceId }),
      POST: ({ request, params }) =>
        callDb(request, "invoices.releasePayPalHold", { sourceId: params.sourceId }),
    }),
  },
});
