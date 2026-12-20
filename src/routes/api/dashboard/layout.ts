import { createFileRoute } from "@tanstack/react-router";
import { DashboardLayoutInput } from "../../../server/ops/dashboard-layout";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * GET/PUT/DELETE /api/dashboard/layout: the signed-in member's dashboard layout ({ order, hidden }),
 * so it follows them to every device (src/server/ops/dashboard-layout.ts). DELETE resets it.
 */
export const Route = createFileRoute("/api/dashboard/layout")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "dashboard.layout"),
      PUT: async ({ request }) =>
        callDb(request, "dashboard.saveLayout", await readJson(request, DashboardLayoutInput)),
      DELETE: ({ request }) => callDb(request, "dashboard.resetLayout"),
    }),
  },
});
