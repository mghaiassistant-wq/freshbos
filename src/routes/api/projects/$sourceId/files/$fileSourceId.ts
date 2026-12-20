import { createFileRoute } from "@tanstack/react-router";
import { storedFileResponse } from "../../../../../server/project-file-upload";
import { apiHandlers, callDb, callOp } from "../../../../../server/rpc";

/**
 * GET /api/projects/:sourceId/files/:fileSourceId: the file (safe headers; documents download,
 * streamed from R2). DELETE removes it from the project.
 */
export const Route = createFileRoute("/api/projects/$sourceId/files/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) => {
        const ref = {
          kind: "project" as const,
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        };
        return storedFileResponse(request, await callOp(request, "attachments.locate", ref), () =>
          callOp(request, "attachments.content", ref),
        );
      },
      DELETE: ({ request, params }) =>
        callDb(request, "attachments.delete", {
          kind: "project",
          sourceId: params.sourceId,
          fileSourceId: params.fileSourceId,
        }),
    }),
  },
});
