import { createFileRoute } from "@tanstack/react-router";
import { DuplicateCheckInput } from "../../../../server/ops/domain-expenses";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/**
 * POST /api/expenses/duplicates/check { amount, currencyCode, date, vendor, taxes...,
 * receiptFileSourceId?, excludeSourceId?, draftSourceId?, onlyUnmatchedManual? }: the expenses an
 * expense about to be saved looks like (#301), with a score and the reasons. Saves nothing.
 */
export const Route = createFileRoute("/api/expenses/duplicates/check")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "expenses.duplicateCheck", await readJson(request, DuplicateCheckInput)),
    }),
  },
});
