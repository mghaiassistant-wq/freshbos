/**
 * Agreements clients e-sign (#361): statuses, merge fields, the content fingerprint and signature
 * checks. Plain code, shared by the server (src/server/agreements) and the app.
 */
import { escapeHtml } from "./rich-text";

export const AGREEMENT_STATUSES = [
  "draft",
  "sent",
  "awaiting_countersign",
  "completed",
  "declined",
  "voided",
  "expired",
] as const;
export type AgreementStatus = (typeof AGREEMENT_STATUSES)[number];

export const AGREEMENT_STATUS_LABELS: Record<AgreementStatus, string> = {
  draft: "Draft",
  sent: "Sent",
  awaiting_countersign: "Awaiting countersignature",
  completed: "Completed",
  declined: "Declined",
  voided: "Voided",
  expired: "Expired",
};

/** Statuses in which signers can still sign. */
export const OPEN_AGREEMENT_STATUSES: readonly AgreementStatus[] = ["sent"];

export type SignerStatus = "pending" | "waiting" | "sent" | "viewed" | "signed" | "declined";

/** The merge fields an agreement or template can use, with what each one is. */
export const AGREEMENT_MERGE_FIELDS = [
  { key: "client.name", label: "Client name (company, or first and last name)" },
  { key: "client.contact", label: "Client contact's first and last name" },
  { key: "client.email", label: "Client email" },
  { key: "client.address", label: "Client address, on one line" },
  { key: "business.name", label: "Your business name" },
  { key: "business.email", label: "Your business email" },
  { key: "business.address", label: "Your business address, on one line" },
  { key: "agreement.number", label: "Agreement number" },
  { key: "agreement.title", label: "Agreement title" },
  { key: "agreement.amount", label: "Amount (with currency)" },
  { key: "agreement.effective_date", label: "Effective date" },
  { key: "agreement.expiry_date", label: "Sign-by date" },
  { key: "project.name", label: "Linked project's name" },
  { key: "estimate.number", label: "Linked estimate's number" },
  { key: "estimate.total", label: "Linked estimate's total" },
  { key: "recurring.amount", label: "Linked recurring template's amount per invoice" },
  { key: "recurring.frequency", label: "Linked recurring template's frequency" },
  { key: "today", label: "The date the agreement is sent" },
] as const;
export type AgreementMergeKey = (typeof AGREEMENT_MERGE_FIELDS)[number]["key"];

const MERGE_FIELD_RE = /\{\{\s*([a-z_]+(?:\.[a-z_]+)?)\s*\}\}/gi;
const KNOWN_KEYS = new Set<string>(AGREEMENT_MERGE_FIELDS.map((f) => f.key));

/** The merge fields used in some text, each once, in the order they first appear. */
export function mergeFieldsIn(text: string): string[] {
  const seen: string[] = [];
  for (const m of text.matchAll(MERGE_FIELD_RE)) {
    const key = m[1].toLowerCase();
    if (!seen.includes(key)) seen.push(key);
  }
  return seen;
}

/** Fields used that aren't merge fields at all (a typo such as {{client.nmae}}). */
export function unknownMergeFields(text: string): string[] {
  return mergeFieldsIn(text).filter((k) => !KNOWN_KEYS.has(k));
}

/**
 * Fills the merge fields of sanitised agreement HTML (or a plain title, with `plain`). Values are
 * HTML-escaped in HTML. A known field with no value becomes empty and is listed in `empty`; an
 * unknown one stays as written so it can be spotted.
 */
export function fillMergeFields(
  text: string,
  values: Partial<Record<AgreementMergeKey, string | null | undefined>>,
  opts: { plain?: boolean } = {},
): { text: string; empty: string[]; unknown: string[] } {
  const empty: string[] = [];
  const unknown: string[] = [];
  const out = text.replaceAll(MERGE_FIELD_RE, (match, rawKey: string) => {
    const key = rawKey.toLowerCase();
    if (!KNOWN_KEYS.has(key)) {
      if (!unknown.includes(key)) unknown.push(key);
      return match;
    }
    const value = String(values[key as AgreementMergeKey] ?? "").trim();
    if (!value && !empty.includes(key)) empty.push(key);
    return opts.plain ? value : escapeHtml(value);
  });
  return { text: out, empty, unknown };
}

/** An image in the agreement text: its file id and the SHA-256 of its bytes ("missing" if gone). */
export type AgreementImageDigest = { fileId: string; sha256: string };

/**
 * What the content fingerprint covers: a version tag, the title, the frozen HTML signers see and,
 * when the text shows images (#409), each image's file id and SHA-256 in the order they appear.
 * Changing any of it, including an image's bytes, changes the SHA-256. Text without images hashes
 * exactly as before images were allowed.
 */
export function agreementHashInput(
  title: string,
  contentHtml: string,
  images: readonly AgreementImageDigest[] = [],
): string {
  const base = `freshbos-agreement-v1\n${title}\n${contentHtml}`;
  if (!images.length) return base;
  return `${base}\n${images.map((i) => `image ${i.fileId} ${i.sha256}`).join("\n")}`;
}

/** SHA-256 of text (UTF-8) as lowercase hex. Web Crypto: Workers, browsers and Node. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type SignatureInput = { type: "typed" | "drawn"; text: string; image?: string | null };
export type StoredSignature = { type: "typed" | "drawn"; text: string; image?: string };

/** Largest drawn signature accepted (the PNG data URL's length). */
export const MAX_SIGNATURE_IMAGE_LENGTH = 300_000;
const PNG_DATA_URL = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/;

/** A signer's name or typed signature as stored: control characters gone, trimmed, at most 120. */
export function cleanSignerText(value: unknown): string {
  return String(value ?? "")
    .replaceAll(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/**
 * Checks a signature: a typed one needs the signer's full name; a drawn one is a PNG data URL (the
 * signature pad's canvas) and still carries the typed name it is signed as. Returns an error
 * message, or the signature to store.
 */
export function checkSignature(
  input: unknown,
): { ok: true; signature: StoredSignature } | { ok: false; error: string } {
  if (!input || typeof input !== "object") return { ok: false, error: "Sign first." };
  const raw = input as Record<string, unknown>;
  const type = raw.type === "drawn" ? "drawn" : raw.type === "typed" ? "typed" : null;
  if (!type) return { ok: false, error: "Choose a typed or drawn signature." };
  const text = cleanSignerText(raw.text);
  if (text.length < 2) return { ok: false, error: "Type your full name." };
  if (type === "typed") return { ok: true, signature: { type, text } };
  const image = typeof raw.image === "string" ? raw.image : "";
  if (!image || image.length > MAX_SIGNATURE_IMAGE_LENGTH)
    return { ok: false, error: "The drawn signature is missing or too large." };
  const m = PNG_DATA_URL.exec(image);
  if (!m) return { ok: false, error: "The drawn signature must be a PNG image." };
  // The PNG signature bytes, base64: 89 50 4E 47 0D 0A 1A 0A.
  if (!m[1].startsWith("iVBORw0KGgo"))
    return { ok: false, error: "The drawn signature must be a PNG image." };
  return { ok: true, signature: { type, text, image } };
}

/** The bytes of a drawn signature's PNG data URL. */
export function signatureImageBytes(image: string | undefined | null): Uint8Array | null {
  const m = image ? PNG_DATA_URL.exec(image) : null;
  if (!m) return null;
  const bin = atob(m[1]);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
