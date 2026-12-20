/**
 * Images pasted into rich text (proposal sections) are uploaded before their record is saved.
 * Saving links them to the record (syncInlineImageLinks). One whose record was never saved, or
 * that was removed from the text, ends up linked to nothing: after a grace period the Durable
 * Object alarm deletes it (row and stored bytes). Only uploads marked `inlineImage` are touched;
 * receipts and documents waiting in Expenses → Uploads never are.
 */
import type { DatabaseClient } from "../../db/client";
import type { FileStorage } from "../file-storage";
import type { SqlLike } from "../services/auth-store";
import { deleteFileRecord } from "./files";

/** How long an unlinked pasted image is kept (an estimate being written can stay unsaved a while). */
export const ORPHAN_IMAGE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH = 50;

const ORPHANS = `FROM files f
  WHERE json_valid(f.raw_json) AND json_extract(f.raw_json, '$.inlineImage') = 1
    AND NOT EXISTS (SELECT 1 FROM file_links l WHERE l.file_source_id = f.source_id)`;

/** When the next unlinked pasted image passes its grace period, or null. */
export function orphanInlineImagesPendingAt(sqlite: SqlLike): number | null {
  const row = sqlite
    .prepare(`SELECT MIN(json_extract(f.raw_json, '$.uploadedAt')) AS at ${ORPHANS}`)
    .get() as { at?: string | null } | undefined;
  const uploaded = row?.at ? Date.parse(row.at) : Number.NaN;
  return Number.isFinite(uploaded) ? uploaded + ORPHAN_IMAGE_GRACE_MS : null;
}

/** Deletes unlinked pasted images older than the grace period. Returns when the next one is due. */
export async function purgeOrphanInlineImages(deps: {
  db: DatabaseClient;
  sqlite: SqlLike;
  storage: FileStorage;
  now?: number;
}): Promise<number | null> {
  const cutoff = new Date((deps.now ?? Date.now()) - ORPHAN_IMAGE_GRACE_MS).toISOString();
  const due = deps.sqlite
    .prepare(
      `SELECT f.source_id ${ORPHANS} AND json_extract(f.raw_json, '$.uploadedAt') <= ? LIMIT ${BATCH}`,
    )
    .all(cutoff) as Array<{ source_id: string }>;
  for (const { source_id } of due) {
    try {
      const { storageKey } = deleteFileRecord(deps.db, source_id);
      if (storageKey && deps.storage.delete)
        await deps.storage.delete(storageKey).catch(() => undefined);
    } catch {
      // Gone already, or linked meanwhile: left alone.
    }
  }
  if (due.length === BATCH) return deps.now ?? Date.now();
  return orphanInlineImagesPendingAt(deps.sqlite);
}
