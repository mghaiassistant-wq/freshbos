import { createFileRoute } from "@tanstack/react-router";
import { TemplateBody } from "../../../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** PUT and DELETE /api/agreements/templates/:templateId */
export const Route = createFileRoute("/api/agreements/templates/$templateId")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) =>
        callDb(request, "agreements.saveTemplate", {
          sourceId: params.templateId,
          body: await readJson(request, TemplateBody),
        }),
      DELETE: ({ request, params }) =>
        callDb(request, "agreements.deleteTemplate", { sourceId: params.templateId }),
    }),
  },
});
