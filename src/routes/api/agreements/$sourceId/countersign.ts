import { createFileRoute } from "@tanstack/react-router";
import { SignBody } from "../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/countersign { signature, consent, contentHash }: owners and admins. */
export const Route = createFileRoute("/api/agreements/$sourceId/countersign")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, SignBody);
        return callDb(request, "agreements.countersign", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
