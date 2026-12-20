import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/estimates/next-number: the number a new estimate gets if it's saved now (#717). */
export const Route = createFileRoute("/api/estimates/next-number")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "estimates.nextNumber", {}),
    }),
  },
});
