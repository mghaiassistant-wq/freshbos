/**
 * Images in agreement text (#409), like images in proposal sections (../services/proposal-images.ts):
 * the text refers to a stored file by id (`<img data-file-id="…">`). Signers read them through their
 * own link (only the files the agreement shows), the PDF embeds them, and each image's SHA-256 is
 * part of the content fingerprint, so changing an image's bytes after sending counts as changing the
 * agreement. The PDF can only draw PNG (not interlaced) and JPEG, so an agreement that shows any
 * other image (GIF, WebP…) can't be sent: the signed PDF must show what the signer saw.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { files } from "../../db/schema";
import { sha256Hex } from "../../shared/agreements";
import type { AgreementImageDigest } from "../../shared/agreements";
import { richTextFileIds } from "../../shared/rich-text";
import type { FileStorage } from "../file-storage";
import { INLINE_SAFE_TYPES } from "../file-storage";
import { pdfImageFrom } from "../services/pdf-image";
import type { PdfImage } from "../services/pdf-image";

/** Images per agreement, at most: the rest are left out of the text. */
export const MAX_AGREEMENT_IMAGES = 30;

/** The file ids the agreement text shows, in order. */
export function agreementImageIds(html: string | null | undefined): string[] {
  return richTextFileIds(html ?? "").slice(0, MAX_AGREEMENT_IMAGES);
}

/** Whether a file id is a stored file (for the sanitizer's allowFileId). */
export function storedFileExists(db: DatabaseClient, fileSourceId: string): boolean {
  return Boolean(
    db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get(),
  );
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

async function fileBytes(
  db: DatabaseClient,
  storage: FileStorage,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; row: typeof files.$inferSelect } | null> {
  const row = db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  if (!row?.localPath) return null;
  const obj = await storage.get(row.localPath);
  if (!obj) return null;
  return { bytes: await readAll(obj.body), row };
}

/**
 * The SHA-256 of each image the text shows, in order, for the content fingerprint. An image whose
 * file is gone hashes as "missing", so a deleted image also breaks the fingerprint.
 */
export async function agreementImageDigests(
  db: DatabaseClient,
  storage: FileStorage,
  html: string | null | undefined,
): Promise<AgreementImageDigest[]> {
  const out: AgreementImageDigest[] = [];
  for (const fileId of agreementImageIds(html)) {
    const found = await fileBytes(db, storage, fileId).catch(() => null);
    out.push({ fileId, sha256: found ? await sha256Hex(found.bytes) : "missing" });
  }
  return out;
}

/**
 * An image the agreement text shows, for the signing page: null when the text doesn't show it, it
 * isn't an inline-safe image, or it's missing. Only keys from the database are read.
 */
export async function readAgreementImage(
  db: DatabaseClient,
  storage: FileStorage,
  html: string | null | undefined,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string } | null> {
  if (!agreementImageIds(html).includes(fileSourceId)) return null;
  const found = await fileBytes(db, storage, fileSourceId);
  if (!found) return null;
  const raw = found.row.mediaType ?? "";
  const mediaType = raw === "image/jpg" ? "image/jpeg" : raw;
  if (!mediaType.startsWith("image/") || !INLINE_SAFE_TYPES.has(mediaType)) return null;
  return { bytes: found.bytes, mediaType, filename: found.row.originalFilename ?? "image" };
}

/** The PNG and JPEG images of the text, decoded for the PDF, by file id. Others are left out. */
export async function loadAgreementPdfImages(
  db: DatabaseClient,
  storage: FileStorage | null,
  html: string | null | undefined,
): Promise<Map<string, PdfImage>> {
  const out = new Map<string, PdfImage>();
  if (!storage) return out;
  for (const id of agreementImageIds(html)) {
    try {
      const found = await readAgreementImage(db, storage, html, id);
      if (!found) continue;
      const img = await pdfImageFrom(found.bytes);
      if (img) out.set(id, img);
    } catch {
      // Unreadable image: left out (the PDF shows its alt text).
    }
  }
  return out;
}

/**
 * The images the text shows that the PDF can't draw (GIF, WebP, interlaced PNG, unreadable or
 * missing files), by file name, so sending can refuse them with a clear message.
 */
export async function undrawableAgreementImages(
  db: DatabaseClient,
  storage: FileStorage,
  html: string | null | undefined,
): Promise<string[]> {
  const out: string[] = [];
  for (const id of agreementImageIds(html)) {
    const found = await fileBytes(db, storage, id).catch(() => null);
    const name = found?.row.originalFilename || "image";
    const drawable = found ? await pdfImageFrom(found.bytes).catch(() => null) : null;
    if (!drawable) out.push(name);
  }
  return out;
}
