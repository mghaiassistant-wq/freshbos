import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../../server/rpc";

/** POST /api/auth/verify-email/send: emails a link to confirm the signed-in person's sign-in email. */
export const Route = createFileRoute("/api/auth/verify-email/send")({
  server: {
    handlers: apiHandlers({
      POST: ({ request }) => callDb(request, "auth.sendEmailVerification"),
    }),
  },
});
