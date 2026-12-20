import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/banking/transfer-suggestions: likely transfers between your own accounts (both sides). */
export const Route = createFileRoute("/api/banking/transfer-suggestions")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "banking.transferSuggestions"),
    }),
  },
});
