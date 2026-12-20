/**
 * Optional error tracking with Sentry, configured per install by the operator (docs/configuration.md,
 * "Error tracking (Sentry)"). Off unless SENTRY_DSN is set: there is no default DSN, and nothing is
 * sent anywhere else.
 *
 * Plain code shared by the Worker, the Durable Object and the browser, with no Sentry import:
 * `errorTrackingConfig(vars)` reads SENTRY_* (null when SENTRY_DSN isn't set). What's scrubbed
 * before anything is sent is in error-scrub.ts.
 */
import { APP_COMMIT, APP_VERSION } from "./version";

/** What the SDKs are started with. Also sent to the browser (a DSN is public by design). */
export type ErrorTrackingConfig = {
  dsn: string;
  environment: "development" | "production";
  release: string;
  /** Share of errors sent, 0 to 1 (SENTRY_SAMPLE_RATE, default 1). */
  sampleRate: number;
  /** Share of requests traced, 0 to 1 (SENTRY_TRACES_SAMPLE_RATE, default 0: no tracing). */
  tracesSampleRate: number;
};

/** A Sentry DSN: https://<public key>@<host>/<project id> (http only for a self-hosted Sentry). */
export const SENTRY_DSN_PATTERN =
  /^https?:\/\/[A-Za-z0-9]+@[A-Za-z0-9.-]+(?::\d+)?\/(?:[\w.-]+\/)*\d+$/;

/** Parses a 0..1 sample rate; `fallback` when unset or invalid (env.ts reports invalid values). */
export function parseSampleRate(value: unknown, fallback: number): number {
  if (typeof value !== "string" || !value.trim()) return fallback;
  const n = Number(value.trim());
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

/** The release name events are filed under: freshbos@<version>+<commit>. */
export const ERROR_TRACKING_RELEASE = `freshbos@${APP_VERSION}+${APP_COMMIT}`;

/** Sentry settings from the Worker's vars, or null (error tracking off) when SENTRY_DSN isn't set. */
export function errorTrackingConfig(
  vars: Record<string, unknown> | null | undefined,
): ErrorTrackingConfig | null {
  const dsn = typeof vars?.SENTRY_DSN === "string" ? vars.SENTRY_DSN.trim() : "";
  if (!dsn || !SENTRY_DSN_PATTERN.test(dsn)) return null;
  return {
    dsn,
    environment: vars?.ENVIRONMENT === "development" ? "development" : "production",
    release: ERROR_TRACKING_RELEASE,
    sampleRate: parseSampleRate(vars?.SENTRY_SAMPLE_RATE, 1),
    tracesSampleRate: parseSampleRate(vars?.SENTRY_TRACES_SAMPLE_RATE, 0),
  };
}

/** The `<meta name>` the Worker puts the browser's config in (src/server.ts). */
export const ERROR_TRACKING_META = "freshbos-error-tracking";

/** Reads the browser config back from the meta tag's content. Null when missing or malformed. */
export function parseBrowserConfig(content: string | null | undefined): ErrorTrackingConfig | null {
  if (!content) return null;
  try {
    const parsed = JSON.parse(content) as Partial<ErrorTrackingConfig>;
    if (typeof parsed.dsn !== "string" || !SENTRY_DSN_PATTERN.test(parsed.dsn)) return null;
    return {
      dsn: parsed.dsn,
      environment: parsed.environment === "development" ? "development" : "production",
      release: typeof parsed.release === "string" ? parsed.release : ERROR_TRACKING_RELEASE,
      sampleRate: typeof parsed.sampleRate === "number" ? parsed.sampleRate : 1,
      tracesSampleRate: typeof parsed.tracesSampleRate === "number" ? parsed.tracesSampleRate : 0,
    };
  } catch {
    return null;
  }
}
