import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/bills/list?view=&q=&status=&sort=&dir=&offset=&limit=&all=1: the Bills list, filtered,
 * sorted, paged and totalled on the server (src/server/ops/domain-list-pages-documents.ts).
 */
export const Route = createFileRoute("/api/bills/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "bills.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          status: query(request, "status"),
          sort: query(request, "sort") as "vendor" | "date" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
