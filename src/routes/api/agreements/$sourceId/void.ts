import { createFileRoute } from "@tanstack/react-router";
import { VoidInput } from "../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/void { reason? }: cancels an agreement out for signature. */
export const Route = createFileRoute("/api/agreements/$sourceId/void")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, VoidInput.omit({ sourceId: true }));
        return callDb(request, "agreements.void", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
