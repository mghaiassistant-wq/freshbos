import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/duplicate: a new draft with the same text, links and signers. */
export const Route = createFileRoute("/api/agreements/$sourceId/duplicate")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "agreements.duplicate", { sourceId: params.sourceId }),
    }),
  },
});
