import { createFileRoute } from "@tanstack/react-router";
import { AgreementBody } from "../../server/ops/agreements";
import { apiHandlers, callDb, readJson } from "../../server/rpc";

/** GET /api/agreements (?status=, ?clientSourceId=, ?estimateSourceId=, ?invoiceSourceId=,
 * ?recurringProfileSourceId=, ?projectSourceId=) and POST (a new draft). See ops/agreements.ts. */
export const Route = createFileRoute("/api/agreements")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => {
        const q = new URL(request.url).searchParams;
        return callDb(request, "agreements.list", {
          status: q.get("status") || undefined,
          clientSourceId: q.get("clientSourceId") || undefined,
          estimateSourceId: q.get("estimateSourceId") || undefined,
          invoiceSourceId: q.get("invoiceSourceId") || undefined,
          recurringProfileSourceId: q.get("recurringProfileSourceId") || undefined,
          projectSourceId: q.get("projectSourceId") || undefined,
        });
      },
      POST: async ({ request }) =>
        callDb(request, "agreements.create", await readJson(request, AgreementBody)),
    }),
  },
});
