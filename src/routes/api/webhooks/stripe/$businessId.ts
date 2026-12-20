import { createFileRoute } from "@tanstack/react-router";
import { stripeWebhook } from "../../../../server/ops/public-http";
import { apiHandlers } from "../../../../server/rpc";

/**
 * POST /api/webhooks/stripe/:businessId: Stripe events for a business other than #1, verified with that
 * business's own secret (the Worker routes by the id in the path, src/server/business-routing.ts).
 * Business #1 keeps /api/webhooks/stripe.
 */
export const Route = createFileRoute("/api/webhooks/stripe/$businessId")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => stripeWebhook(request),
    }),
  },
});
