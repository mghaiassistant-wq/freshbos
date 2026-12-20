import { createFileRoute } from "@tanstack/react-router";
import { query } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/reports/:type?start=&end=&currency=&method=&asOf=&compare=&account=&record=&paymentFor=&teamMember=&project=&cursor= */
export const Route = createFileRoute("/api/reports/$type")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "reports.run", {
          type: params.type,
          start: query(request, "start"),
          end: query(request, "end"),
          currency: query(request, "currency"),
          method: query(request, "method"),
          asOf: query(request, "asOf"),
          compare: query(request, "compare"),
          account: query(request, "account"),
          record: query(request, "record"),
          paymentFor: query(request, "paymentFor"),
          teamMember: query(request, "teamMember"),
          project: query(request, "project"),
          cursor: query(request, "cursor"),
        }),
    }),
  },
});
