import { createFileRoute } from "@tanstack/react-router";
import { ConfirmEmailInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/auth/verify-email { token }: confirms the sign-in email with the emailed link. */
export const Route = createFileRoute("/api/auth/verify-email")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(
          request,
          "auth.confirmEmailVerification",
          await readJson(request, ConfirmEmailInput),
        ),
    }),
  },
});
