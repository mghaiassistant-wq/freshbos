import { createFileRoute } from "@tanstack/react-router";
import { PreferencesInput } from "../../../server/ops/domain-activity";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** GET/PUT /api/notifications/preferences: the signed-in member's own notification switches. */
export const Route = createFileRoute("/api/notifications/preferences")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "notifications.preferences"),
      PUT: async ({ request }) =>
        callDb(
          request,
          "notifications.updatePreferences",
          await readJson(request, PreferencesInput),
        ),
    }),
  },
});
