import { MAX_PROJECT_FILE_BYTES } from "../shared/project-files";

/**
 * Storage for uploaded and generated files, kept in the R2 bucket bound as FILES (cloudflare.config.ts).
 * Keys always come from the database, never from a URL.
 */
export interface StoredObject {
  body: Uint8Array | ReadableStream;
  size?: number;
}

export interface FileStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete?(key: string): Promise<void>;
  /** The stored size, without reading the bytes (null when the object isn't there). */
  head?(key: string): Promise<{ size: number } | null>;
}

/**
 * The R2 key of a business's object (#290). Business #1 keeps the keys as they always were and may
 * not touch `b/…`; another business keeps everything under `b/<businessId>/`. A key already under
 * the business's own prefix is used as it is; any other `b/…` key belongs to another business and
 * is refused.
 */
export function businessBucketKey(businessId: string | null, key: string): string {
  if (key.startsWith("b/")) {
    if (businessId && key.startsWith(`b/${businessId}/`)) return key;
    throw new Error("This file belongs to another business.");
  }
  return businessId ? `b/${businessId}/${key}` : key;
}

/** A FileStorage whose R2 keys are the business's own (businessBucketKey). */
export function businessFileStorage(
  inner: FileStorage,
  businessId: () => Promise<string | null>,
): FileStorage {
  const key = async (k: string) => businessBucketKey(await businessId(), k);
  return {
    put: async (k, bytes, contentType) => inner.put(await key(k), bytes, contentType),
    get: async (k) => inner.get(await key(k)),
    delete: inner.delete ? async (k) => inner.delete!(await key(k)) : undefined,
    head: inner.head ? async (k) => inner.head!(await key(k)) : undefined,
  };
}

/** Upload size limit. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Project files (FreshBooks: documents and spreadsheets on a project, up to 50 MB). Bigger than a
 * Durable Object call may carry (32 MiB), so the Worker streams them straight into the FILES R2
 * bucket (src/server/project-file-upload.ts) and only the file's details go to the database.
 * Without R2 (files kept in the database) project files keep the 10 MB limit.
 */
export { MAX_PROJECT_FILE_BYTES };

/**
 * Documents a project file may also be (on top of PDF and images), mapped to a file extension.
 * Office files and ZIPs are recognised by their ZIP signature plus the extension, text files by
 * having no binary bytes. They're always served as downloads, never shown in the browser.
 */
export const PROJECT_DOCUMENT_TYPES: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/zip": ".zip",
  "text/csv": ".csv",
  "text/plain": ".txt",
};

/** The extension a stored file's key gets for its media type. */
export function storageExtension(mediaType: string): string {
  return ALLOWED_UPLOAD_TYPES[mediaType] ?? PROJECT_DOCUMENT_TYPES[mediaType] ?? "";
}

/** Media types we accept for upload, mapped to a file extension. */
export const ALLOWED_UPLOAD_TYPES: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

/** How many leading bytes `sniffProjectFileType` reads. */
export const SNIFF_BYTES = 4096;

function extensionOf(filename: string): string {
  return (filename.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
}

/** Whether the bytes look like text: no NUL or other binary control bytes, valid UTF-8. */
function looksLikeText(head: Uint8Array): boolean {
  for (const b of head) {
    if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x1b))
      return false;
  }
  // A multi-byte character may be cut at the end of the sample: check all but the last 3 bytes.
  const sample = head.length >= SNIFF_BYTES ? head.subarray(0, head.length - 3) : head;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, {
      stream: head.length >= SNIFF_BYTES,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * A project file's media type from its first bytes (`head`, up to SNIFF_BYTES) and its name: PDF and
 * images by their signature, Word/Excel/PowerPoint and ZIP by the ZIP signature and the extension,
 * CSV and text by the extension when the bytes are text. Null for anything else.
 */
export function sniffProjectFileType(head: Uint8Array, filename: string): string | null {
  const known = sniffMediaType(head);
  if (known) return known;
  const ext = extensionOf(filename);
  const zip =
    startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06]);
  if (zip) {
    if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx" || ext === ".zip")
      return Object.keys(PROJECT_DOCUMENT_TYPES).find((t) => PROJECT_DOCUMENT_TYPES[t] === ext)!;
    return null;
  }
  if ((ext === ".csv" || ext === ".txt") && head.length > 0 && looksLikeText(head))
    return ext === ".csv" ? "text/csv" : "text/plain";
  return null;
}

/** Media types that are safe to render inline in the browser. Everything else is served as an attachment. */
export const INLINE_SAFE_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((b, i) => bytes[offset + i] === b);
}

/** Detects the media type from magic bytes. Returns null for anything not on the allowlist. */
export function sniffMediaType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif"; // GIF8
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  if (startsWith(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand))
      return brand.startsWith("hei") || brand.startsWith("hev") ? "image/heic" : "image/heif";
  }
  return null;
}

/**
 * The name a file is listed under: what the person uploaded ("spec ünï.txt"), less any folder,
 * control or text-direction characters (#684). React escapes it wherever it's shown; downloads use
 * `safeFilename` for the plain header and this one, encoded, as `filename*`.
 */
export function displayFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  return (
    base
      .normalize("NFC")
      .replaceAll(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      .trim()
      .replace(/^\.+/, "")
      .slice(0, 120)
      .trim() || "file"
  );
}

export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  return (
    base
      .replaceAll(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 120) || "file"
  );
}

/** `attachment; filename="spec___.txt"; filename*=UTF-8''spec%20%C3%BCn%C3%AF.txt` (RFC 6266). */
function contentDisposition(disposition: string, filename: string): string {
  const safe = safeFilename(filename);
  const display = displayFilename(filename);
  const plain = `${disposition}; filename="${safe}"`;
  if (display === safe) return plain;
  const encoded = encodeURIComponent(display).replaceAll(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${plain}; filename*=UTF-8''${encoded}`;
}

/** Headers for serving a stored file to an authenticated user. */
export function fileResponseHeaders(
  mediaType: string,
  filename: string,
  size?: number,
): Record<string, string> {
  const safeType =
    mediaType && (mediaType in ALLOWED_UPLOAD_TYPES || mediaType in PROJECT_DOCUMENT_TYPES)
      ? mediaType
      : "application/octet-stream";
  const disposition = INLINE_SAFE_TYPES.has(safeType) ? "inline" : "attachment";
  const headers: Record<string, string> = {
    "Content-Type": safeType,
    "Content-Disposition": contentDisposition(disposition, filename),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
    "Cache-Control": "private, max-age=300",
  };
  if (size !== undefined) headers["Content-Length"] = String(size);
  return headers;
}
