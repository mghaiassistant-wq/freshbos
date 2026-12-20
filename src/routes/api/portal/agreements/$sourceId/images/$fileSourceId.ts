import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/** GET /api/portal/agreements/:sourceId/images/:fileSourceId: an image in one of the signed-in client's agreements. */
export const Route = createFileRoute("/api/portal/agreements/$sourceId/images/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "portal.agreementImage", {
            sourceId: params.sourceId,
            fileSourceId: params.fileSourceId,
          }),
        ),
    }),
  },
});
