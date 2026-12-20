import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** GET /api/public/agreements/:token: the signing page's agreement, by a signer's private link. */
export const Route = createFileRoute("/api/public/agreements/$token")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) => callDb(request, "public.agreement", { token: params.token }),
    }),
  },
});
