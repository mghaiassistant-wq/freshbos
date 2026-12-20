import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import type { ClientsPageInput } from "../../../server/ops/domain-list-pages-clients";
import { apiHandlers, callDb } from "../../../server/rpc";
import type { z } from "zod";

type Input = z.infer<typeof ClientsPageInput>;

/**
 * GET /api/clients/list?tab=&view=&q=&company=&contact=&email=&currency=&balanceStatus=&kpiCurrency=
 * &sort=&dir=&offset=&limit=&all=1&full=1: the Clients list (and its Sent Emails tab, tab=emails),
 * filtered, sorted and paged on the server (src/server/ops/domain-list-pages-clients.ts).
 */
export const Route = createFileRoute("/api/clients/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "clients.listPage", {
          tab: query(request, "tab") as Input["tab"],
          view: query(request, "view") as Input["view"],
          q: query(request, "q"),
          company: query(request, "company"),
          contact: query(request, "contact"),
          email: query(request, "email"),
          currency: query(request, "currency"),
          balanceStatus: query(request, "balanceStatus") as Input["balanceStatus"],
          kpiCurrency: query(request, "kpiCurrency"),
          sort: query(request, "sort") as Input["sort"],
          dir: query(request, "dir") as Input["dir"],
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
          full: queryFlag(request, "full") || undefined,
        }),
    }),
  },
});
