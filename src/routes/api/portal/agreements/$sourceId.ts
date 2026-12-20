import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/portal/agreements/:sourceId: one of the signed-in client's agreements, to read and sign. */
export const Route = createFileRoute("/api/portal/agreements/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "portal.agreement", { sourceId: params.sourceId }),
    }),
  },
});
