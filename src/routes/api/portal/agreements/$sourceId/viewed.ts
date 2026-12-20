import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/portal/agreements/:sourceId/viewed: the signed-in signer opened the agreement. */
export const Route = createFileRoute("/api/portal/agreements/$sourceId/viewed")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "portal.agreementViewed", { sourceId: params.sourceId }),
    }),
  },
});
