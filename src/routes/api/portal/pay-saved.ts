import { createFileRoute } from "@tanstack/react-router";
import { PortalSavedPayInput } from "../../../server/ops/client-portal-saved-pay";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET /api/portal/pay-saved[?token=…]: the saved card or bank account the signed-in client can pay with.
 * POST /api/portal/pay-saved { token, amount?, requestId }: pays one of their invoices with it (#553).
 */
export const Route = createFileRoute("/api/portal/pay-saved")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const token = new URL(request.url).searchParams.get("token");
        return callDb(request, "portal.savedPayInfo", token ? { token } : {});
      },
      POST: async ({ request }) =>
        callDb(request, "portal.paySaved", await readJson(request, PortalSavedPayInput)),
    }),
  },
});
