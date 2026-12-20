import { createFileRoute } from "@tanstack/react-router";
import { MarkSeenInput } from "../../../server/ops/domain-activity";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/notifications/seen { at?: string }: the bell was opened (clears the red count everywhere). */
export const Route = createFileRoute("/api/notifications/seen")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "notifications.markSeen", await readJson(request, MarkSeenInput)),
    }),
  },
});
