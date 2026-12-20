import { createFileRoute } from "@tanstack/react-router";
import { ResolveAccessReviewInput } from "../../../server/ops/access-review";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET / POST /api/auth/access-review: tokens and apps to review after a password reset. */
export const Route = createFileRoute("/api/auth/access-review")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "auth.accessReview.get"),
      POST: async ({ request }) =>
        callDb(
          request,
          "auth.accessReview.resolve",
          await readJson(request, ResolveAccessReviewInput),
        ),
    }),
  },
});
