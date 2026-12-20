import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_HEADER } from "../../../../server/business-id";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/businesses/:businessId/decline: runs in that business's own Durable Object (#290). */
export const Route = createFileRoute("/api/businesses/$businessId/decline")({
  server: {
    handlers: apiHandlers({
      POST: ({ request: original, params }) => {
        // Answered by that business's own Durable Object.
        const headers = new Headers(original.headers);
        headers.set(BUSINESS_HEADER, params.businessId);
        const request = new Request(original.url, { method: "POST", headers });
        return callDb(request, "business.declineInvitation");
      },
    }),
  },
});
