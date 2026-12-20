import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/agreements/signers?clientSourceId=: the client's email and contacts, as signers. */
export const Route = createFileRoute("/api/agreements/signers")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDb(request, "agreements.signers", {
          clientSourceId: new URL(request.url).searchParams.get("clientSourceId") ?? "",
        }),
    }),
  },
});
