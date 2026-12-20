import { createFileRoute } from "@tanstack/react-router";
import { BUSINESS_HEADER } from "../../../server/business-id";
import { ProfileUpdateInput } from "../../../server/ops/auth";
import { apiHandlers, callOp, opResponse, readJson } from "../../../server/rpc";

/**
 * POST/PUT /api/auth/profile: the signed-in user edits their own profile (email/password need the
 * current password). Name, email, phone and time zone are the person's in every business (#729):
 * each of their other businesses then takes the saved profile from the directory.
 */
const update = async ({ request }: { request: Request }) => {
  const result = await callOp(
    request,
    "auth.updateProfile",
    await readJson(request, ProfileUpdateInput),
  );
  if (result.ok) {
    for (const businessId of result.data.otherBusinesses ?? []) {
      const headers = new Headers(request.headers);
      headers.set(BUSINESS_HEADER, businessId);
      // Best effort: a business that misses it catches up on the next page load (auth.session).
      await callOp(new Request(request.url, { method: "POST", headers }), "auth.syncProfile").catch(
        () => undefined,
      );
    }
  }
  return opResponse(result);
};

export const Route = createFileRoute("/api/auth/profile")({
  server: {
    handlers: apiHandlers({ POST: update, PUT: update }),
  },
});
