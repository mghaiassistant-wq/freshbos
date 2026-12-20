import { createFileRoute } from "@tanstack/react-router";
import { query, queryFlag, queryInt } from "../../server/ops/domain-http";
import { ExpenseWriteSchema } from "../../server/ops/domain-expenses";
import { apiHandlers, callDb, callDbList, readJson } from "../../server/rpc";

/** GET /api/expenses?vendor=&category=&receipt=&q=&includeArchived=&clientSourceId=&projectSourceId=&limit=&offset= and POST /api/expenses (allowlisted fields only). */
export const Route = createFileRoute("/api/expenses")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDbList(request, "expenses.list", {
          vendor: query(request, "vendor"),
          category: query(request, "category"),
          receipt: query(request, "receipt"),
          q: query(request, "q"),
          includeArchived: queryFlag(request, "includeArchived"),
          clientSourceId: query(request, "clientSourceId"),
          projectSourceId: query(request, "projectSourceId"),
          limit: queryInt(request, "limit"),
          offset: queryInt(request, "offset"),
        }),
      POST: async ({ request }) =>
        callDb(request, "expenses.create", await readJson(request, ExpenseWriteSchema)),
    }),
  },
});
