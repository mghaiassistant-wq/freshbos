import { createFileRoute } from "@tanstack/react-router";
import { AgreementBody } from "../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET, PUT (a draft) and DELETE /api/agreements/:sourceId. */
export const Route = createFileRoute("/api/agreements/$sourceId")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "agreements.get", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) =>
        callDb(request, "agreements.update", {
          sourceId: params.sourceId,
          body: await readJson(request, AgreementBody),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "agreements.delete", { sourceId: params.sourceId }),
    }),
  },
});
