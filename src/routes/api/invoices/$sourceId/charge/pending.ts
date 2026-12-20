import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/**
 * POST /api/invoices/:sourceId/charge/pending: owners and admins ask Stripe about a saved-method
 * charge left pending ("not known yet" whether it went through), after checking it in Stripe. It is
 * recorded, kept waiting, or cleared so the invoice can be paid again (#659).
 */
export const Route = createFileRoute("/api/invoices/$sourceId/charge/pending")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "invoices.chargeCheckPending", { sourceId: params.sourceId }),
    }),
  },
});
