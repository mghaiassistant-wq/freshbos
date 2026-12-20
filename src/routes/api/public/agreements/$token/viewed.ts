import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../../server/rpc";

/** POST /api/public/agreements/:token/viewed: the signer opened the agreement. */
export const Route = createFileRoute("/api/public/agreements/$token/viewed")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) =>
        callDb(request, "public.agreementViewed", { token: params.token }),
    }),
  },
});
