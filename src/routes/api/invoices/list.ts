import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/invoices/list?view=&q=&status=&client=&template=&currency=&from=&to=&bucket=&aging=
 * &kpiCurrency=&sort=&dir=&offset=&limit=&all=1: the Invoices page, filtered, sorted and paged on
 * the server (src/server/ops/domain-list-pages.ts). ?owed=1&q= is the owed-invoice picker's search;
 * ?numbers=["INV-1"] sends just the active invoices with these numbers (a payments CSV import).
 */
export const Route = createFileRoute("/api/invoices/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "invoices.listPage", {
          view: query(request, "view") as "active" | "archived" | "deleted" | undefined,
          q: query(request, "q"),
          status: query(request, "status"),
          client: query(request, "client"),
          template: query(request, "template"),
          currency: query(request, "currency"),
          from: query(request, "from"),
          to: query(request, "to"),
          bucket: query(request, "bucket") as "overdue" | "outstanding" | "draft" | undefined,
          aging: query(request, "aging"),
          kpiCurrency: query(request, "kpiCurrency"),
          sort: query(request, "sort") as "client" | "dates" | "amount" | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
          owed: queryFlag(request, "owed") || undefined,
          numbers: query(request, "numbers"),
        }),
    }),
  },
});
