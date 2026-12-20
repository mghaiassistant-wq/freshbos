import { createFileRoute } from "@tanstack/react-router";
import { pdfOpResponse } from "../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../server/rpc";

/** GET /api/public/agreements/:token/pdf: the signed PDF once everyone signed, else the text. */
export const Route = createFileRoute("/api/public/agreements/$token/pdf")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        pdfOpResponse(await callOp(request, "public.agreementPdf", { token: params.token })),
    }),
  },
});
