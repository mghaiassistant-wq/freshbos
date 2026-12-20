import { createFileRoute } from "@tanstack/react-router";
import type { z } from "zod";
import type { AdminSetPasswordInput } from "../../../server/ops/auth";
import { apiHandlers, callDb, readJson, requireAdminToken } from "../../../server/rpc";

/**
 * POST /api/admin/set-password { identifier, password }: set a user's password when they are locked
 * out and email is not configured. Needs `Authorization: Bearer <ADMIN_SEED_TOKEN>`; 404 without a token.
 * `pnpm run auth:set-password` calls this.
 *
 * The token is checked before the body is read (and again in the op), so callers without it get
 * 404/401 and never a validation error.
 */
export const Route = createFileRoute("/api/admin/set-password")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        requireAdminToken(request);
        return callDb(
          request,
          "auth.adminSetPassword",
          await readJson<z.output<typeof AdminSetPasswordInput>>(request),
        );
      },
    }),
  },
});
