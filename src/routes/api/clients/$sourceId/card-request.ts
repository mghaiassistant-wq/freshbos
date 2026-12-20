import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/clients/:sourceId/card-request: emails the client a link to add a card or bank account. */
export const Route = createFileRoute("/api/clients/$sourceId/card-request")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "clients.requestCard", { sourceId: params.sourceId }),
    }),
  },
});
