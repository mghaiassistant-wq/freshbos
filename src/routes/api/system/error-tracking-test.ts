import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** POST /api/system/error-tracking-test: sends a test error to Sentry (owner only; Settings). */
export const Route = createFileRoute("/api/system/error-tracking-test")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "system.errorTrackingTest"),
    }),
  },
});
