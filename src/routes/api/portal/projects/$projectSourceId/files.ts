import { createFileRoute } from "@tanstack/react-router";
import { queryFlag } from "../../../../../server/ops/domain-http";
import { projectFileUploadResponse } from "../../../../../server/project-file-upload";
import { apiHandlers, callDb, callOp } from "../../../../../server/rpc";

/**
 * POST /api/portal/projects/:projectSourceId/files: an invited client shares a file on the project.
 * The raw file as the body (`X-Filename`; up to 50 MB, streamed to R2) or multipart `file` (10 MB);
 * PDF, images, Word, Excel, PowerPoint, CSV, text and ZIP files. `?forPost=1`: it goes with a
 * discussion post, whose email tells the team (no separate "shared a file" email).
 */
export const Route = createFileRoute("/api/portal/projects/$projectSourceId/files")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => {
        const forPost = queryFlag(request, "forPost");
        const projectSourceId = params.projectSourceId;
        return projectFileUploadResponse(request, {
          bytes: ({ filename, bytes }) =>
            callDb(request, "portal.projectFileUpload", {
              projectSourceId,
              filename,
              bytes,
              forPost,
            }),
          start: (input) =>
            callOp(request, "portal.projectFileUploadStart", { projectSourceId, ...input }),
          finish: (input) =>
            callOp(request, "portal.projectFileUploadFinish", {
              projectSourceId,
              forPost,
              ...input,
            }),
        });
      },
    }),
  },
});
