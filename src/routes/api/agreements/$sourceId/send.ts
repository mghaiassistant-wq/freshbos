import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/send: fills the merge fields, freezes the text and emails the signers. */
export const Route = createFileRoute("/api/agreements/$sourceId/send")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "agreements.send", { sourceId: params.sourceId }),
    }),
  },
});
