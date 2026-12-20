import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/payments/list?view=&q=&clientOrInvoice=&method=&currency=&dateFrom=&dateTo=&checkout=1
 * &sort=&dir=&offset=&limit=&all=1: the Invoice Payments and Checkout Link Payments lists, filtered,
 * sorted and paged on the server (src/server/ops/domain-list-pages.ts).
 */
export const Route = createFileRoute("/api/payments/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "payments.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          clientOrInvoice: query(request, "clientOrInvoice"),
          method: query(request, "method"),
          currency: query(request, "currency"),
          dateFrom: query(request, "dateFrom"),
          dateTo: query(request, "dateTo"),
          checkout: queryFlag(request, "checkout") || undefined,
          sort: query(request, "sort") as
            | "client_invoice"
            | "date"
            | "type_gateway"
            | "amount"
            | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
