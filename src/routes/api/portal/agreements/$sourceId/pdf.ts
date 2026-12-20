import { createFileRoute } from "@tanstack/react-router";
import { pdfOpResponse } from "../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../server/rpc";

/** GET /api/portal/agreements/:sourceId/pdf: the signed PDF, once everyone signed. */
export const Route = createFileRoute("/api/portal/agreements/$sourceId/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        pdfOpResponse(await callOp(request, "portal.agreementPdf", { sourceId: params.sourceId })),
    }),
  },
});
