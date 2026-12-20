import { createFileRoute } from "@tanstack/react-router";
import { plaidWebhook } from "../../../server/ops/public-http";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/webhooks/plaid: JWT-verified Plaid webhooks (new transactions, sign-in problems). */
export const Route = createFileRoute("/api/webhooks/plaid")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => plaidWebhook(request),
    }),
  },
});
