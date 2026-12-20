import { createFileRoute } from "@tanstack/react-router";
import { ThankYouInput } from "../../../../server/ops/payment-thank-you";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

const ThankYouBody = ThankYouInput.omit({ sourceId: true });

/** GET / POST /api/payments/:sourceId/thank-you: "Send a thank you" for a payment (#629). */
export const Route = createFileRoute("/api/payments/$sourceId/thank-you")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "payments.thankYouInfo", { sourceId: params.sourceId }),
      POST: async ({ request, params }) =>
        callDb(request, "payments.thankYou", {
          ...(await readJson(request, ThankYouBody)),
          sourceId: params.sourceId,
        }),
    }),
  },
});
