import { describe, expect, it } from "vite-plus/test";
import {
  ERROR_TRACKING_RELEASE,
  errorTrackingConfig,
  parseBrowserConfig,
  parseSampleRate,
} from "./error-tracking";

const DSN = "https://0123456789abcdef@o123.ingest.example.com/456";

describe("errorTrackingConfig", () => {
  it("is off without SENTRY_DSN: there is no default DSN", () => {
    expect(errorTrackingConfig({})).toBeNull();
    expect(errorTrackingConfig(undefined)).toBeNull();
    expect(errorTrackingConfig({ SENTRY_DSN: "  " })).toBeNull();
    expect(errorTrackingConfig({ SENTRY_DSN: "not a dsn" })).toBeNull();
  });

  it("errors at rate 1 and no tracing by default, release = version + commit", () => {
    expect(errorTrackingConfig({ SENTRY_DSN: DSN })).toEqual({
      dsn: DSN,
      environment: "production",
      release: ERROR_TRACKING_RELEASE,
      sampleRate: 1,
      tracesSampleRate: 0,
    });
    expect(ERROR_TRACKING_RELEASE).toMatch(/^freshbos@\d+\.\d+\.\d+\+\w+$/);
  });

  it("reads ENVIRONMENT and the sample rates", () => {
    expect(
      errorTrackingConfig({
        SENTRY_DSN: DSN,
        ENVIRONMENT: "development",
        SENTRY_SAMPLE_RATE: "0.5",
        SENTRY_TRACES_SAMPLE_RATE: "0.1",
      }),
    ).toMatchObject({ environment: "development", sampleRate: 0.5, tracesSampleRate: 0.1 });
  });

  it("accepts a self-hosted DSN with a path", () => {
    expect(
      errorTrackingConfig({ SENTRY_DSN: "https://abc123@sentry.example.com/sentry/7" }),
    ).not.toBeNull();
  });
});

describe("parseSampleRate", () => {
  it("falls back on invalid values", () => {
    expect(parseSampleRate("2", 1)).toBe(1);
    expect(parseSampleRate("-0.1", 0)).toBe(0);
    expect(parseSampleRate("abc", 0)).toBe(0);
    expect(parseSampleRate("0.25", 0)).toBe(0.25);
  });
});

describe("parseBrowserConfig", () => {
  it("reads the meta tag's JSON and rejects anything else", () => {
    expect(parseBrowserConfig(null)).toBeNull();
    expect(parseBrowserConfig("{")).toBeNull();
    expect(parseBrowserConfig(JSON.stringify({ dsn: "https://evil.example.com" }))).toBeNull();
    expect(parseBrowserConfig(JSON.stringify(errorTrackingConfig({ SENTRY_DSN: DSN })))).toEqual(
      errorTrackingConfig({ SENTRY_DSN: DSN }),
    );
  });
});
