import { afterEach, describe, expect, it, vi } from "vite-plus/test";

// The real browser SDK, with a transport that keeps each envelope instead of sending it.
const envelopes: string[] = [];
vi.mock("@sentry/react", async (importOriginal) => {
  const real = await importOriginal<typeof import("@sentry/react")>();
  return {
    ...real,
    init: (options: Parameters<typeof real.init>[0]) =>
      real.init({
        ...options,
        transport: (transportOptions) =>
          real.createTransport(transportOptions, async (request) => {
            envelopes.push(
              typeof request.body === "string"
                ? request.body
                : new TextDecoder().decode(request.body),
            );
            return { statusCode: 200 };
          }),
      }),
  };
});

import * as Sentry from "@sentry/react";
import { initBrowserSentry, sendClientTestError } from "./sentry-browser";

afterEach(async () => {
  await Sentry.close();
});

describe("browser Sentry", () => {
  it("sends no user, no IP, an empty geo and infer_ip never, so Sentry adds no location", async () => {
    initBrowserSentry({
      dsn: "https://0123456789abcdef@o123.ingest.example.com/456",
      environment: "production",
      release: "freshbos@1.0.0+abc1234",
      sampleRate: 1,
      tracesSampleRate: 0,
    });
    Sentry.setUser({ id: "user_1", email: "jane@example.com", ip_address: "203.0.113.9" });
    await sendClientTestError();

    const envelope = envelopes.find((body) => body.includes("Freshbos test error"));
    expect(envelope).toBeDefined();
    const [, itemHeader, item] = envelope!.split("\n");
    expect(JSON.parse(itemHeader!)).toMatchObject({ type: "event" });
    const event = JSON.parse(item!);
    // This is the wire format Relay reads: `geo: {}` makes it skip its City lookup on the
    // connection IP, and `infer_ip: "never"` stops it from storing that IP.
    expect(event.user).toEqual({ ip_address: null, geo: {} });
    expect(event.sdk).toMatchObject({
      name: "sentry.javascript.react",
      settings: { infer_ip: "never" },
    });
    expect(envelope).not.toContain("jane@example.com");
    expect(envelope).not.toContain("203.0.113.9");
  });
});
