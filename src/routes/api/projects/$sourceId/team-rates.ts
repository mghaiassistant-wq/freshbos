import { createFileRoute } from "@tanstack/react-router";
import { SetTeamRatesInput } from "../../../../server/ops/project-team-rates";
import { apiHandlers, callDb, readJson } from "../../../../server/rpc";

/** GET / PUT /api/projects/:sourceId/team-rates: the project's team member rates (owners, admins). */
export const Route = createFileRoute("/api/projects/$sourceId/team-rates")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "projects.teamRates", { sourceId: params.sourceId }),
      PUT: async ({ request, params }) => {
        const body = await readJson(request, SetTeamRatesInput.pick({ rates: true }));
        return callDb(request, "projects.setTeamRates", {
          sourceId: params.sourceId,
          rates: body.rates,
        });
      },
    }),
  },
});
