import { createFileRoute } from "@tanstack/react-router";
import { PortalCardSetupInput } from "../../../server/ops/card-setup";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/portal/card-setup { requestId? }: the signed-in client starts saving a card or bank account (a Stripe
 * Checkout in setup mode). GET: where their latest one stands, recorded now if its webhook is late.
 */
export const Route = createFileRoute("/api/portal/card-setup")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.cardSetupStatus"),
      POST: async ({ request }) =>
        callDb(request, "portal.startCardSetup", await readJson(request, PortalCardSetupInput)),
    }),
  },
});
