import { createFileRoute } from "@tanstack/react-router";
import { RemindInput } from "../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/agreements/:sourceId/remind { signerSourceId? }: emails the signers whose turn it is. */
export const Route = createFileRoute("/api/agreements/$sourceId/remind")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, RemindInput.omit({ sourceId: true }));
        return callDb(request, "agreements.remind", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
