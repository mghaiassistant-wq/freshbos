import { createFileRoute } from "@tanstack/react-router";
import { MatchBody } from "../../../../../server/ops/domain-reconciliation";
import { query } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * GET /api/banking/transactions/:transactionId/match: records it could match. With ?several=1,
 * records of any amount, to match more than one of them (…/match-several), and &q= searches them.
 * POST { type, sourceId? }: match it to a record, or mark it as a transfer, owner's equity or loan.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/match")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.transactions.matchCandidates", {
          transactionId: params.transactionId,
          several: query(request, "several") === "1",
          search: query(request, "q")?.slice(0, 200) || undefined,
        }),
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.match", {
          transactionId: params.transactionId,
          body: await readJson(request, MatchBody),
        }),
    }),
  },
});
