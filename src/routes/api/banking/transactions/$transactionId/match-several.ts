import { createFileRoute } from "@tanstack/react-router";
import { MatchSeveralBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * POST /api/banking/transactions/:transactionId/match-several { records: [{ type, sourceId }] }:
 * match it to several records that add up to its amount (money in less money out).
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/match-several")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.matchSeveral", {
          transactionId: params.transactionId,
          body: await readJson(request, MatchSeveralBody),
        }),
    }),
  },
});
