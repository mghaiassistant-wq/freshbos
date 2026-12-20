import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * GET /api/time-entries/list?member=&q=&status=&project=&sort=&dir=&offset=&limit=&all=1, or
 * ?window=1&from=&to=&member= for a calendar's days: Time Tracking's entries, filtered, sorted and
 * paged on the server (src/server/ops/domain-list-pages.ts).
 */
export const Route = createFileRoute("/api/time-entries/list")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "timeEntries.listPage", {
          member: query(request, "member"),
          q: query(request, "q"),
          status: query(request, "status") as
            | "Billed"
            | "Unbilled"
            | "Billable"
            | "Non-Billable"
            | undefined,
          project: query(request, "project"),
          from: query(request, "from"),
          to: query(request, "to"),
          window: queryFlag(request, "window") || undefined,
          latestBefore: query(request, "latestBefore"),
          sort: query(request, "sort") as
            | "date"
            | "clientProject"
            | "serviceNote"
            | "durationStatus"
            | undefined,
          dir: query(request, "dir") as "asc" | "desc" | undefined,
          offset: queryInt(request, "offset"),
          limit: queryInt(request, "limit"),
          all: queryFlag(request, "all") || undefined,
        }),
    }),
  },
});
