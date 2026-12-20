import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/other-income/list?view=&q=&sort=&dir=&offset=&limit=&all=1&ids=: the Payments page's
 * Other Income tab, filtered, sorted and paged on the server (src/server/ops/domain-list-pages-income.ts).
 */
export const Route = createFileRoute("/api/other-income/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "otherIncome.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          sort: query(request, "sort") as "source" | "date" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
          ids: query(request, "ids"),
        }),
    }),
  },
});
