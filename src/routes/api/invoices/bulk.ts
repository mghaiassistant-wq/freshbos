import { createFileRoute } from "@tanstack/react-router";
import { BulkInvoicesInput } from "../../../server/ops/domain-list-pages";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * POST /api/invoices/bulk { action: "archive" | "restore" | "delete", sourceIds } or
 * { action, allMatching: { filters, total, excluded } }: change many invoices at once and say how
 * many really changed. With `allMatching`, the server matches the list again and refuses (409) if
 * it no longer has `total` invoices (src/server/ops/domain-list-pages.ts).
 */
export const Route = createFileRoute("/api/invoices/bulk")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "invoices.bulk", await readJson(request, BulkInvoicesInput)),
    }),
  },
});
