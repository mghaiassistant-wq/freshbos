import { createFileRoute } from "@tanstack/react-router";
import { projectFileUploadResponse } from "../../../../server/project-file-upload";
import { apiHandlers, callDb, callOp } from "../../../../server/rpc";

/**
 * GET /api/projects/:sourceId/files: the project's files. POST adds one: the raw file as the body
 * (`X-Filename` names it; up to 50 MB, streamed to R2), or multipart `file` / JSON base64 (10 MB).
 * PDF, images, Word, Excel, PowerPoint, CSV, text and ZIP files (src/server/project-file-upload.ts).
 */
export const Route = createFileRoute("/api/projects/$sourceId/files")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "attachments.list", { kind: "project", sourceId: params.sourceId }),
      POST: ({ request, params }) =>
        projectFileUploadResponse(request, {
          bytes: ({ filename, bytes }) =>
            callDb(request, "attachments.upload", {
              kind: "project",
              sourceId: params.sourceId,
              filename,
              bytes,
            }),
          start: (input) =>
            callOp(request, "attachments.projectUploadStart", {
              sourceId: params.sourceId,
              ...input,
            }),
          finish: (input) =>
            callOp(request, "attachments.projectUploadFinish", {
              sourceId: params.sourceId,
              ...input,
            }),
        }),
    }),
  },
});
