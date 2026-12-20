import { createFileRoute } from "@tanstack/react-router";
import { queryValue } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/dashboard/unbilled-time?year=&start=&end=&currency=: the dashboard's Unbilled Time card (unbilled hours and
 * their value), without the rest of GET /api/dashboard (src/server/ops/domain-reporting.ts).
 */
export const Route = createFileRoute("/api/dashboard/unbilled-time")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const year = Number(queryValue(request, "year"));
        const currency = queryValue(request, "currency");
        const start = queryValue(request, "start");
        const end = queryValue(request, "end");
        return callDb(request, "dashboard.unbilledTime", {
          year: Number.isInteger(year) && year >= 1900 && year <= 9999 ? year : undefined,
          ...(currency ? { currency } : {}),
          ...(start ? { start } : {}),
          ...(end ? { end } : {}),
        });
      },
    }),
  },
});
