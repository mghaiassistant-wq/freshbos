import { createFileRoute } from "@tanstack/react-router";
import { pdfOpResponse } from "../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../server/rpc";

/** GET /api/agreements/:sourceId/pdf: the signed PDF once everyone signed, else the PDF so far. */
export const Route = createFileRoute("/api/agreements/$sourceId/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        pdfOpResponse(await callOp(request, "agreements.pdf", { sourceId: params.sourceId })),
    }),
  },
});
