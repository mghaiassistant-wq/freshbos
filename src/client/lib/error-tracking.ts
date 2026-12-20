/**
 * Browser side of the optional Sentry error tracking (docs/configuration.md, "Error tracking
 * (Sentry)"). The Worker adds a `<meta name="freshbos-error-tracking">` tag only when the operator set
 * SENTRY_DSN (src/server/observability/browser-config.ts). Without it nothing here loads or sends
 * anything; with it the SDK is loaded lazily, in its own chunk, after the app has started.
 */
import { ERROR_TRACKING_META, parseBrowserConfig } from "../../shared/error-tracking";
import type { ErrorTrackingConfig } from "../../shared/error-tracking";

type BrowserSdk = typeof import("./sentry-browser");

let loading: Promise<BrowserSdk | null> | null = null;

/** The config the Worker put in the page, or null (error tracking off). */
export function browserErrorTrackingConfig(
  doc: Document | undefined = globalThis.document,
): ErrorTrackingConfig | null {
  const meta = doc?.querySelector?.(`meta[name="${ERROR_TRACKING_META}"]`);
  return parseBrowserConfig(meta?.getAttribute("content"));
}

/** True when the operator turned error tracking on (the page has the config). */
export function errorTrackingConfigured(): boolean {
  return browserErrorTrackingConfig() !== null;
}

/**
 * Starts browser error tracking when the page carries a config. Safe to call more than once.
 * `load` is the lazy import (a parameter so tests can check it's never called without a DSN).
 */
export function startErrorTracking(
  // Never bundled into the Worker (the server build drops this import).
  load: () => Promise<BrowserSdk> = () =>
    import.meta.env.SSR ? Promise.reject(new Error("browser only")) : import("./sentry-browser"),
): Promise<BrowserSdk | null> {
  if (loading) return loading;
  const config = typeof window === "undefined" ? null : browserErrorTrackingConfig();
  if (!config) return Promise.resolve(null);
  loading = load()
    .then((sdk) => {
      sdk.initBrowserSentry(config);
      return sdk;
    })
    .catch(() => null);
  return loading;
}

/** Reports an error caught by an error boundary (no-op when error tracking is off). */
export function reportClientError(error: unknown, tags: Record<string, string> = {}): void {
  void startErrorTracking().then((sdk) => sdk?.captureClientError(error, tags));
}

/** Sends a test error from the browser; resolves to its event id, or null when off. */
export async function sendClientTestError(): Promise<string | null> {
  const sdk = await startErrorTracking();
  return sdk ? sdk.sendClientTestError() : null;
}
