import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/clients/pick?q=&limit=&includeArchived=1 (a page of clients matching a search) or
 * ?ids=a,b (just these clients) or ?names=["Acme Inc."] (the clients with these names): the client
 * pickers (src/server/ops/domain-pickers.ts).
 */
export const Route = createFileRoute("/api/clients/pick")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "clients.pick", {
          q: query(request, "q"),
          ids: query(request, "ids"),
          names: query(request, "names"),
          limit: queryInt(request, "limit"),
          includeArchived: queryFlag(request, "includeArchived") || undefined,
        }),
    }),
  },
});
