import { describe, expect, it } from "vite-plus/test";
import { encode } from "uqr";
import { qrCodeDataUrl } from "./qr";

describe("qrCodeDataUrl", () => {
  const uri =
    "otpauth://totp/Freshbos:jane%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Freshbos";

  it("draws an SVG image of the authenticator link", () => {
    const url = qrCodeDataUrl(uri);
    expect(url.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const svg = decodeURIComponent(url.slice(url.indexOf(",") + 1));
    expect(svg).toMatch(/^<svg[\s\S]*<\/svg>$/);
    // The secret isn't readable in the markup: only the drawn modules are.
    expect(svg).not.toContain("JBSWY3DP");
  });

  it("encodes the whole link (decodable size for a phone camera)", () => {
    const qr = encode(uri, { ecc: "M" });
    expect(qr.size).toBeGreaterThan(21);
    expect(qr.size).toBeLessThanOrEqual(57);
  });
});
