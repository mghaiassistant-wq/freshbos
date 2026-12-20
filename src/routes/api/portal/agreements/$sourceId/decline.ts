import { createFileRoute } from "@tanstack/react-router";
import { PortalAgreementDeclineInput } from "../../../../../server/ops/client-portal-agreements";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

/** POST /api/portal/agreements/:sourceId/decline { reason? } */
export const Route = createFileRoute("/api/portal/agreements/$sourceId/decline")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, PortalAgreementDeclineInput.omit({ sourceId: true }));
        return callDb(request, "portal.agreementDecline", { ...body, sourceId: params.sourceId });
      },
    }),
  },
});
