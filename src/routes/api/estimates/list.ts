import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/estimates/list?view=&q=&status=&client=&currency=&docType=&sort=&dir=&offset=&limit=&all=1:
 * the Estimates and Proposals list, filtered, sorted and paged on the server
 * (src/server/ops/domain-list-pages-documents.ts).
 */
export const Route = createFileRoute("/api/estimates/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "estimates.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          status: query(request, "status"),
          client: query(request, "client"),
          currency: query(request, "currency"),
          docType: query(request, "docType") as "estimate" | "proposal" | undefined,
          sort: query(request, "sort") as "client" | "date" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
