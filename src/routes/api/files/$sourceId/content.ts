import { createFileRoute } from "@tanstack/react-router";
import { storedFileResponse } from "../../../../server/project-file-upload";
import { apiHandlers, callOp } from "../../../../server/rpc";

/**
 * GET /api/files/:sourceId/content: the stored bytes, with safe headers (attachment unless
 * inline-safe, nosniff, sandbox CSP), streamed from R2 (a project file can be up to 50 MB).
 */
export const Route = createFileRoute("/api/files/$sourceId/content")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) =>
        storedFileResponse(
          request,
          await callOp(request, "files.locate", { sourceId: params.sourceId }),
          () => callOp(request, "files.content", { sourceId: params.sourceId }),
        ),
    }),
  },
});
