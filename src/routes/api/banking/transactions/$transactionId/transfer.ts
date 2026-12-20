import { createFileRoute } from "@tanstack/react-router";
import { TransferBody } from "../../../../../server/ops/domain-reconciliation";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/**
 * POST /api/banking/transactions/:transactionId/transfer { counterpartSourceId }: marks it and the
 * other side (in another of your accounts) as one transfer.
 */
export const Route = createFileRoute("/api/banking/transactions/$transactionId/transfer")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) =>
        callDb(request, "banking.transactions.transfer", {
          transactionId: params.transactionId,
          body: await readJson(request, TransferBody),
        }),
    }),
  },
});
