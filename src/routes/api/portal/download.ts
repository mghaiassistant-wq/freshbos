import { createFileRoute } from "@tanstack/react-router";
import { PortalDownloadInput } from "../../../server/ops/client-portal-download";
import { ApiError, apiHandlers, callOp, opResponse, readJson } from "../../../server/rpc";
import { zipDownloadResponse } from "../../../server/zip-download";

/**
 * POST /api/portal/download { invoices: [token], estimates: [token] }: the signed-in client's
 * selected invoices and estimates as one ZIP of PDFs. The Durable Object checks the selection,
 * then makes each PDF in its own call; the ZIP is streamed from here in the Worker, so it can
 * pass the 32 MiB a single Durable Object result may hold.
 */
export const Route = createFileRoute("/api/portal/download")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        const listed = await callOp(
          request,
          "portal.download",
          await readJson(request, PortalDownloadInput),
        );
        if (!listed.ok) return opResponse(listed);
        return zipDownloadResponse(
          "Documents",
          listed.data.documents,
          async (doc) => {
            const made = await callOp(request, "portal.downloadDocument", {
              kind: doc.kind,
              token: doc.token,
            });
            if (!made.ok) throw new ApiError(made.status, made.error);
            return { name: doc.name, data: made.data.bytes };
          },
          "Nothing to download.",
        );
      },
    }),
  },
});
