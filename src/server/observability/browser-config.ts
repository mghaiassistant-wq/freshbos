/**
 * Hands the browser its Sentry settings: a `<meta name="freshbos-error-tracking">` tag added to HTML
 * pages when SENTRY_DSN is set (a DSN is public by design: it only lets someone send events to the
 * project). Without SENTRY_DSN pages are left as they are, and the browser never loads the SDK
 * (src/client/lib/error-tracking.ts).
 */
import { ERROR_TRACKING_META, errorTrackingConfig } from "../../shared/error-tracking";
import type { ErrorTrackingConfig } from "../../shared/error-tracking";

/** The meta tag for a config, with its content attribute escaped. */
export function errorTrackingMetaTag(config: ErrorTrackingConfig): string {
  const content = JSON.stringify(config)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<meta name="${ERROR_TRACKING_META}" content="${content}">`;
}

/** Adds the meta tag to an HTML response's <head> when error tracking is on. */
export function withErrorTrackingMeta(
  response: Response,
  env: Record<string, unknown> | undefined,
): Response {
  const config = errorTrackingConfig(env);
  if (!config) return response;
  if (!(response.headers.get("content-type") ?? "").includes("text/html")) return response;
  const tag = errorTrackingMetaTag(config);
  return new HTMLRewriter()
    .on("head", {
      element(head) {
        head.prepend(tag, { html: true });
      },
    })
    .transform(response);
}
