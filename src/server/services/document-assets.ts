/**
 * What documents and document emails need from outside the database: the logo bytes (R2) for the
 * binary PDF, and the base URL of the client portal for "View and pay online" links in emails.
 *
 * Configured once per database (createServices) and kept with it (perDatabase), so Durable Objects of
 * two businesses that share an isolate never see each other's storage, URL or logo. The request
 * origin is remembered per request (executeOp) for installs that haven't set APP_URL yet.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { files } from "../../db/schema";
import type { RuntimeEnv } from "../app-context";
import type { FileStorage } from "../file-storage";
import { onlinePaymentProviders } from "../ops/public-shared";
import { readSettings } from "../settings-store";
import { getOrCreatePublicToken } from "./auth-store";
import type { SqlLike } from "./auth-store";
import { documentLogoKey, downscaleDocumentLogo } from "./document-logo";
import { pdfImageFrom } from "./pdf-image";
import type { PdfImage } from "./pdf-image";
import { perDatabase } from "../runtime/per-database";
import { portalPath } from "../business-context";

type DocumentAssets = {
  runtimeEnv: RuntimeEnv | null;
  storage: FileStorage | null;
  sqlite: SqlLike | null;
  appUrl: string | null;
  requestOrigin: string | null;
  /** The last logo decoded for a PDF (see loadDocumentLogo). */
  logoCache: { from: FileStorage; key: string; image: PdfImage | null } | null;
};

const assetsOf = perDatabase<DocumentAssets>(() => ({
  runtimeEnv: null,
  storage: null,
  sqlite: null,
  appUrl: null,
  requestOrigin: null,
  logoCache: null,
}));

export function configureDocumentAssets(
  db: DatabaseClient,
  opts: {
    storage: FileStorage | null;
    sqlite: SqlLike | null;
    appUrl: string | null | undefined;
    env?: RuntimeEnv | null;
  },
) {
  const assets = assetsOf(db);
  assets.runtimeEnv = opts.env ?? null;
  assets.storage = opts.storage;
  assets.sqlite = opts.sqlite;
  assets.appUrl = opts.appUrl?.trim() ? opts.appUrl.trim().replace(/\/+$/, "") : null;
  assets.requestOrigin = null;
  assets.logoCache = null;
}

/** The file storage (R2) documents read images from, when configured. */
export function documentStorage(db: DatabaseClient): FileStorage | null {
  return assetsOf(db).storage;
}

/** The origin of the current request (used when APP_URL isn't configured). */
export function rememberRequestOrigin(db: DatabaseClient, url: string | null | undefined) {
  if (!url) return;
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") assetsOf(db).requestOrigin = u.origin;
  } catch {
    // ignore
  }
}

/** Base URL for links people open in a browser, or null when it isn't known. */
export function documentBaseUrl(db: DatabaseClient): string | null {
  const assets = assetsOf(db);
  return assets.appUrl ?? assets.requestOrigin;
}

/** The client-portal URL of an invoice or estimate (creating its share token), or null without a base URL. */
export function portalUrlFor(
  db: DatabaseClient,
  kind: "invoice" | "estimate",
  sourceId: string,
): string | null {
  const base = documentBaseUrl(db);
  const { sqlite } = assetsOf(db);
  if (!base || !sqlite) return null;
  const token = getOrCreatePublicToken(sqlite, kind, sourceId);
  return `${base}/view/${kind}/${token}`;
}

/** The client account (portal) sign-in page, or null without a base URL. */
export function clientAccountUrl(db: DatabaseClient): string | null {
  const base = documentBaseUrl(db);
  const { sqlite } = assetsOf(db);
  return base ? `${base}${sqlite ? portalPath(sqlite) : "/portal"}` : null;
}

/**
 * True when clients can pay online ("Pay now") in this currency: Stripe (set up, and its account can
 * charge the currency) or PayPal (set up, and it takes the currency). The same check as the invoice
 * page's Pay button, so an email never says "Pay now" for a KWD invoice nothing can take.
 */
export function onlinePaymentReady(db: DatabaseClient, currency: string): boolean {
  const { runtimeEnv } = assetsOf(db);
  if (!runtimeEnv) return false;
  try {
    const p = onlinePaymentProviders({ db, env: runtimeEnv }, currency.toUpperCase());
    return p.stripe || p.paypal;
  } catch {
    return false;
  }
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The business logo for the binary PDF: PNG or JPEG, only when Settings → Brand → Show Logo is on.
 * Null when there is none, it can't be read, or it's another format.
 */
export async function loadDocumentLogo(
  db: DatabaseClient,
  from: FileStorage | null = documentStorage(db),
): Promise<PdfImage | null> {
  if (!from) return null;
  const settings = readSettings(db) as Record<string, Record<string, unknown> | undefined>;
  if (settings.brand?.showLogo === false) return null;
  const logoId = String(settings.business?.logoFileSourceId ?? "").trim();
  if (!logoId) return null;
  const row = db.select().from(files).where(eq(files.sourceId, logoId)).get();
  if (!row?.localPath) return null;
  // A stored file's key never gets new bytes (uploads/<id>), so the decoded logo is kept per key:
  // a bulk download of 50 PDFs reads and decodes it once, not 50 times.
  const key = row.localPath;
  const assets = assetsOf(db);
  const cached = assets.logoCache;
  if (cached?.from === from && cached.key === key) return cached.image;
  try {
    const image = await pdfImageFrom(await documentLogoBytes(from, key));
    assets.logoCache = { from, key, image };
    return image;
  } catch {
    return null;
  }
}

/**
 * The bytes to embed for the logo stored at `key`: its document copy (document-logo.ts) when the
 * original is larger than the PDF draws it, made on first use and kept in R2, else the original.
 */
async function documentLogoBytes(from: FileStorage, key: string): Promise<Uint8Array> {
  const copyKey = await documentLogoKey(key);
  const copy = await from.get(copyKey).catch(() => null);
  if (copy) return readAll(copy.body);
  const obj = await from.get(key);
  if (!obj) throw new Error("Logo not found");
  const original = await readAll(obj.body);
  const downscaled = await downscaleDocumentLogo(original);
  if (!downscaled) return original;
  // A failed write only means the next cold start downscales again.
  await from.put(copyKey, downscaled, "image/png").catch(() => {});
  return downscaled;
}
