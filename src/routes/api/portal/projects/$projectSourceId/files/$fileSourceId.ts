import { createFileRoute } from "@tanstack/react-router";
import { storedFileResponse } from "../../../../../../server/project-file-upload";
import { apiHandlers, callDb, callOp } from "../../../../../../server/rpc";

/**
 * GET /api/portal/projects/:projectSourceId/files/:fileSourceId: a file of a project the signed-in
 * client was invited to (streamed from R2; documents download). DELETE removes a file they shared.
 */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) => {
        const ref = {
          projectSourceId: params.projectSourceId,
          fileSourceId: params.fileSourceId,
        };
        return storedFileResponse(
          request,
          await callOp(request, "portal.projectFileLocate", ref),
          () => callOp(request, "portal.projectFile", ref),
          { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
        );
      },
      DELETE: ({ request, params }) =>
        callDb(request, "portal.projectFileDelete", {
          projectSourceId: params.projectSourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
