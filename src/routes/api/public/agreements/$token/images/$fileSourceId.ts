import { createFileRoute } from "@tanstack/react-router";
import { attachmentOpResponse } from "../../../../../../server/ops/public-http";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/** GET /api/public/agreements/:token/images/:fileSourceId: an image in the agreement's text. Only reachable with a signer's link, and only for images the text shows. */
export const Route = createFileRoute("/api/public/agreements/$token/images/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        attachmentOpResponse(
          await callOp(request, "public.agreementImage", {
            token: params.token,
            fileSourceId: params.fileSourceId,
          }),
        ),
    }),
  },
});
