import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { apiHandlers, callDb, readJson } from "../../../../../server/rpc";

const AddAccountsBody = z.object({ accountIds: z.array(z.string().max(300)).max(100) });

/**
 * GET /api/banking/connections/:sourceId/accounts: the accounts on this Plaid login and which are
 * imported. POST { accountIds }: import more of them (owners and admins).
 */
export const Route = createFileRoute("/api/banking/connections/$sourceId/accounts")({
  server: {
    handlers: apiHandlers({
      GET: ({ request, params }) =>
        callDb(request, "banking.plaidItemAccounts", { sourceId: params.sourceId }),
      POST: async ({ request, params }) =>
        callDb(request, "banking.addPlaidAccounts", {
          sourceId: params.sourceId,
          accountIds: (await readJson(request, AddAccountsBody)).accountIds,
        }),
    }),
  },
});
