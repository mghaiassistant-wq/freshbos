import { createFileRoute } from "@tanstack/react-router";
import { ONLINE_STATUSES } from "../../../shared/online-payment-list";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/online-payments/list?status=&q=&currency=&dateFrom=&dateTo=&dir=&offset=&limit=&all=1:
 * the Online Payments list, matched to clients and invoices, filtered, sorted and paged on the
 * server, with the overview card's totals and the status tabs' counts
 * (src/server/ops/domain-list-pages.ts).
 */
export const Route = createFileRoute("/api/online-payments/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const status = query(request, "status");
        return callDb(request, "onlinePayments.listPage", {
          status: ONLINE_STATUSES.find((s) => s === status),
          q: query(request, "q"),
          currency: query(request, "currency"),
          dateFrom: query(request, "dateFrom"),
          dateTo: query(request, "dateTo"),
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        });
      },
    }),
  },
});
