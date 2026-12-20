import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/**
 * POST /api/system/run-alarm: development only; makes AutoPay retries due and runs the
 * alarm now (?invoiceSourceId= for one invoice's). See ops/system.ts runAlarm.
 */
export const Route = createFileRoute("/api/system/run-alarm")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) =>
        callDb(request, "system.runAlarm", {
          invoiceSourceId: new URL(request.url).searchParams.get("invoiceSourceId") || undefined,
        }),
    }),
  },
});
