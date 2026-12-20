import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/expenses/page?view=&q=&category=&archived=&client=&billable=&receipt=&dateFrom=&dateTo=&merchant=&currency=
 * &sort=&dir=&offset=&limit=&all=1: the Expenses list, filtered, sorted and paged on the server
 * (src/server/ops/domain-list-pages.ts).
 */
export const Route = createFileRoute("/api/expenses/page")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "expenses.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          category: query(request, "category"),
          archived: query(request, "archived") === "include" ? "include" : undefined,
          client: query(request, "client"),
          billable: query(request, "billable") as "billable" | "non-billable" | undefined,
          receipt: query(request, "receipt") as "with-receipt" | "no-receipt" | undefined,
          dateFrom: query(request, "dateFrom"),
          dateTo: query(request, "dateTo"),
          merchant: query(request, "merchant"),
          currency: query(request, "currency"),
          sort: query(request, "sort") as "merchant" | "date" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
