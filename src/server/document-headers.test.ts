import { describe, expect, it } from "vite-plus/test";
import { APP_CSP, appCsp, createCspNonce, HSTS, withDocumentHeaders } from "./document-headers";

const html = () =>
  new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } });

describe("document headers", () => {
  it("stop other sites from framing HTML pages and block <base> injection", () => {
    const res = withDocumentHeaders(html());
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("content-security-policy")).toBe(APP_CSP);
    expect(APP_CSP).toContain("frame-ancestors 'self'");
    expect(APP_CSP).toContain("base-uri 'self'");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("allow only the page's nonced scripts when the router rendered one", () => {
    const nonce = createCspNonce();
    const res = withDocumentHeaders(html(), undefined, nonce);
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toBe(appCsp(nonce));
    expect(csp).toContain(`script-src 'nonce-${nonce}' 'strict-dynamic'`);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it("make a fresh, unguessable nonce for every response", () => {
    const a = createCspNonce();
    const b = createCspNonce();
    expect(a).not.toBe(b);
    expect(atob(a)).toHaveLength(16);
    expect(a).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("keep a page's own CSP (printable documents)", () => {
    const res = withDocumentHeaders(
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'" },
      }),
    );
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
  });

  it("send HSTS over HTTPS only", () => {
    const secure = withDocumentHeaders(html(), new Request("https://books.example.com/"));
    expect(secure.headers.get("strict-transport-security")).toBe(HSTS);
    const proxied = withDocumentHeaders(
      html(),
      new Request("http://books.example.com/", { headers: { "x-forwarded-proto": "https" } }),
    );
    expect(proxied.headers.get("strict-transport-security")).toBe(HSTS);
    const local = withDocumentHeaders(html(), new Request("http://localhost:5173/"));
    expect(local.headers.get("strict-transport-security")).toBeNull();
  });

  it("keep client portal and signing pages out of the browser's caches", () => {
    for (const path of ["/portal", "/portal/agreements/abc", "/sign/tok"]) {
      const res = withDocumentHeaders(html(), new Request(`https://books.example.com${path}`));
      expect(res.headers.get("cache-control"), path).toBe("private, no-store");
    }
    for (const path of ["/", "/invoices", "/portals"]) {
      const res = withDocumentHeaders(html(), new Request(`https://books.example.com${path}`));
      expect(res.headers.get("cache-control"), path).toBeNull();
    }
  });

  it("leave other responses alone", () => {
    const res = withDocumentHeaders(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});
