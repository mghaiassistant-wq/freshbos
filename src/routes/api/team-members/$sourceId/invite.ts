import { createFileRoute } from "@tanstack/react-router";
import { JsonObject } from "../../../../server/ops/team";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** POST /api/team-members/:sourceId/invite: send a new invite link. Body: `{ message? }` (optional). */
export const Route = createFileRoute("/api/team-members/$sourceId/invite")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const body = await readJson(request, JsonObject);
        return callDb(request, "team.invite", {
          sourceId: params.sourceId,
          ...(typeof body.message === "string" ? { message: body.message } : {}),
        });
      },
    }),
  },
});
