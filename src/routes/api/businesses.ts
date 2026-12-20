import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_HEADER } from "../../server/business-id";
import { CreateBusinessInput } from "../../server/ops/business";
import { apiHandlers, callDb, callOp, jsonResponse, opResponse, readJson } from "../../server/rpc";

/**
 * GET /api/businesses: the signed-in person's businesses and invitations (the business switcher).
 * POST /api/businesses `{ name, country, currency, timezone }`: an owner creates another business;
 * it is set up in its own Durable Object with them as owner, and answered with its id.
 */
export const Route = createFileRoute("/api/businesses")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "business.list"),
      POST: async ({ request }) => {
        const business = await readJson(request, CreateBusinessInput);
        const created = await callOp(request, "business.create", business);
        if (!created.ok) return opResponse(created);
        // The new business's own object, named by its id.
        const headers = new Headers(request.headers);
        headers.set(BUSINESS_HEADER, created.data.businessId);
        const there = new Request(request.url, { method: "POST", headers });
        const initialized = await callOp(there, "business.initialize", {
          business,
          owner: created.data.owner,
          emails: created.data.emails,
        });
        if (!initialized.ok) return opResponse(initialized);
        return jsonResponse({ ok: true, businessId: created.data.businessId }, { status: 201 });
      },
    }),
  },
});
