import { createFileRoute } from "@tanstack/react-router";
import { PreviewInput } from "../../../../server/ops/stripe-card-link";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/settings/stripe-saved-cards/preview: one page of Stripe customers and the clients they
 * match, a dry run (src/server/ops/stripe-card-link.ts). Owners and admins.
 */
export const Route = createFileRoute("/api/settings/stripe-saved-cards/preview")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "payments.stripeCardLink.preview", await readJson(request, PreviewInput)),
    }),
  },
});
