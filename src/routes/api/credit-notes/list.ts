import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/credit-notes/list?view=&q=&sort=&dir=&offset=&limit=&all=1&ids=: the Payments page's
 * Credit Notes tab, filtered, sorted and paged on the server (src/server/ops/domain-list-pages-income.ts).
 */
export const Route = createFileRoute("/api/credit-notes/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "creditNotes.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          sort: query(request, "sort") as "client_num" | "date_type" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
          ids: query(request, "ids"),
        }),
    }),
  },
});
