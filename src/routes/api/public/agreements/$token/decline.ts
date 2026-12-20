import { createFileRoute } from "@tanstack/react-router";
import { PublicDeclineInput } from "../../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/public/agreements/:token/decline { reason? } */
export const Route = createFileRoute("/api/public/agreements/$token/decline")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, PublicDeclineInput.omit({ token: true }));
        return callDb(request, "public.agreementDecline", { ...body, token: params.token });
      },
    }),
  },
});
