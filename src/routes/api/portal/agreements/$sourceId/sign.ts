import { createFileRoute } from "@tanstack/react-router";
import { SignBody } from "../../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/portal/agreements/:sourceId/sign { signature, consent: true, contentHash } */
export const Route = createFileRoute("/api/portal/agreements/$sourceId/sign")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, SignBody);
        return callDb(request, "portal.agreementSign", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
