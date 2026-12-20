import { createFileRoute } from "@tanstack/react-router";
import { query, queryInt } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * GET /api/banking/transactions/list (each account's transaction count) or
 * ?connection=&q=&offset=&limit= (one page of an account's transactions): Banking, without every
 * bank line (src/server/ops/domain-banking-list.ts).
 */
export const Route = createFileRoute("/api/banking/transactions/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "banking.transactionsPage", {
          connection: query(request, "connection"),
          q: query(request, "q"),
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
        }),
    }),
  },
});
