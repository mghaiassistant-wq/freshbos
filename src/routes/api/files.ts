import { createFileRoute } from "@tanstack/react-router";
import { queryInt } from "../../server/ops/domain-http";
import { apiHandlers, callDbList } from "../../server/rpc";

/**
 * GET /api/files?limit=&offset=: the stored files with their links. Without `limit` the whole list
 * is streamed a page at a time, so it's never one Durable Object result (capped at 32 MiB).
 */
export const Route = createFileRoute("/api/files")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) =>
        callDbList(request, "files.list", {
          limit: queryInt(request, "limit"),
          offset: queryInt(request, "offset"),
        }),
    }),
  },
});
