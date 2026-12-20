import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/bills/vendors (open bill totals overall, per vendor and per vendor name),
 * ?vendor=<id> (one vendor's bills) or ?vendorName=&currency= (its open bills): the Vendors page and
 * Mark as Bill Payment, or ?open=1&currency= (every vendor's open bills: the Document inbox) (src/server/ops/domain-list-pages-documents.ts).
 */
export const Route = createFileRoute("/api/bills/vendors")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "bills.vendorBills", {
          vendor: query(request, "vendor"),
          vendorName: query(request, "vendorName"),
          currency: query(request, "currency"),
          open: queryFlag(request, "open"),
        }),
    }),
  },
});
