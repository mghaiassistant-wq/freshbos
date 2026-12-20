import { createFileRoute } from "@tanstack/react-router";
import { ApplyInput } from "../../../../server/ops/stripe-card-link";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/settings/stripe-saved-cards/apply: saves the chosen Stripe customers' cards as their
 * clients' saved payment methods (src/server/ops/stripe-card-link.ts). Never charges. Owners and admins.
 */
export const Route = createFileRoute("/api/settings/stripe-saved-cards/apply")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "payments.stripeCardLink.apply", await readJson(request, ApplyInput)),
    }),
  },
});
