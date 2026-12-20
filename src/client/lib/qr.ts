// QR codes drawn in the browser (uqr: no dependencies, MIT). Used for the two-factor setup key, so
// the otpauth:// link (which holds the secret) never leaves the page.
import { renderSVG } from "uqr";

/** A QR code of `text` as an SVG data URL, for an <img src>. */
export function qrCodeDataUrl(text: string): string {
  const svg = renderSVG(text, { ecc: "M", border: 2, pixelSize: 6 });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
