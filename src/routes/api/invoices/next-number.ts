import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/invoices/next-number: the number a new invoice gets if it's saved now (#717). */
export const Route = createFileRoute("/api/invoices/next-number")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "invoices.nextNumber", {}),
    }),
  },
});
