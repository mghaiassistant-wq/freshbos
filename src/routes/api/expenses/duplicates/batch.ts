import { createFileRoute } from "@tanstack/react-router";
import { DuplicateCheckBatchInput } from "../../../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/expenses/duplicates/batch { rows: [{ date, amount, currencyCode, vendor }] }: the
 * duplicate check for an import, up to 500 rows at a time (#338). Saves nothing.
 */
export const Route = createFileRoute("/api/expenses/duplicates/batch")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "expenses.duplicateCheckBatch",
          await readJson(request, DuplicateCheckBatchInput),
        ),
    }),
  },
});
