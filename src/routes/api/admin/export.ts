import { createFileRoute } from "@tanstack/react-router";
import { ExportTableInput } from "../../../server/ops/admin";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/**
 * Backups (`pnpm run backup`). Needs the ADMIN_SEED_TOKEN or BACKUP_TOKEN bearer token
 * (BACKUP_TOKEN works here and nowhere else).
 * GET: every exportable table and its row count. POST `{ table, afterRowid?, limit? }`: one page of rows.
 */
export const Route = createFileRoute("/api/admin/export")({
  server: {
    handlers: apiHandlers({
      GET: ({ request }) => callDb(request, "admin.exportTables"),
      POST: async ({ request }) =>
        callDb(request, "admin.exportTable", await readJson(request, ExportTableInput)),
    }),
  },
});
