import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/portal/agreements: the signed-in client's sent agreements, with their status. */
export const Route = createFileRoute("/api/portal/agreements")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "portal.agreements"),
    }),
  },
});
