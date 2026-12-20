/**
 * The browser Sentry SDK, loaded only when error tracking is on (src/client/lib/error-tracking.ts).
 * Errors only: no Session Replay, no session tracking, no user feedback widget, and tracing only
 * when the operator sets SENTRY_TRACES_SAMPLE_RATE. Every event goes through scrubEvent().
 */
import * as Sentry from "@sentry/react";
import type { ExhaustiveDataCollection } from "@sentry/react";
import {
  SAFE_HEADERS,
  scrubBreadcrumb,
  scrubEvent,
  scrubSpan,
  scrubUrl,
} from "../../shared/error-scrub";
import type { ErrorTrackingConfig } from "../../shared/error-tracking";

const DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: SAFE_HEADERS }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies ExhaustiveDataCollection;

/** Default integrations that are left out: session pings (release health) and the user feedback widget. */
const LEFT_OUT = new Set(["BrowserSession", "Feedback", "Replay", "ReplayCanvas"]);

export function initBrowserSentry(config: ErrorTrackingConfig): void {
  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    sampleRate: config.sampleRate,
    tracesSampleRate: config.tracesSampleRate,
    dataCollection: DATA_COLLECTION,
    integrations: (defaults) => [
      ...defaults.filter((i) => !LEFT_OUT.has(i.name)),
      ...(config.tracesSampleRate > 0 ? [Sentry.browserTracingIntegration()] : []),
    ],
    // Traces only go to this app's own API, never to third parties.
    tracePropagationTargets: [/^\/api\//],
    initialScope: { tags: { runtime: "browser" } },
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeSendSpan: (span) => scrubSpan(span),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
  });
}

/** An error caught by the router's error boundary (RouteErrorScreen), tagged with the route pattern. */
export function captureClientError(error: unknown, tags: Record<string, string>): string {
  return Sentry.withScope((scope) => {
    scope.setTags(tags);
    if (tags.route) scope.setTransactionName(scrubUrl(tags.route));
    return Sentry.captureException(error, {
      mechanism: { type: "react.errorboundary", handled: true },
    });
  });
}

export async function sendClientTestError(): Promise<string> {
  const eventId = Sentry.captureException(
    // A new message each time, so the SDK never drops a repeat as a duplicate.
    new Error(`Freshbos test error (browser, ${new Date().toISOString()}). Error tracking works.`),
    { tags: { test: "true" } },
  );
  await Sentry.flush(5000);
  return eventId;
}
