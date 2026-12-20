import { describe, expect, it } from "vite-plus/test";
import { loadRuntimeConfig } from "./env";
import type { WorkerEnv } from "./env";

const load = (vars: Record<string, string>) => loadRuntimeConfig(vars as unknown as WorkerEnv);

describe("STRIPE_PUBLISHABLE_KEY", () => {
  it("is null when unset or blank", () => {
    expect(load({}).runtimeEnv.stripePublishableKey).toBeNull();
    expect(load({ STRIPE_PUBLISHABLE_KEY: "  " }).runtimeEnv.stripePublishableKey).toBeNull();
  });

  it("accepts live and test publishable keys, trimmed", () => {
    expect(
      load({ STRIPE_PUBLISHABLE_KEY: " pk_test_abc123 " }).runtimeEnv.stripePublishableKey,
    ).toBe("pk_test_abc123");
    expect(load({ STRIPE_PUBLISHABLE_KEY: "pk_live_XYZ789" }).runtimeEnv.stripePublishableKey).toBe(
      "pk_live_XYZ789",
    );
  });

  it("rejects anything that isn't a publishable key, with a clear message", () => {
    for (const bad of ["sk_test_abc123", "pk_abc", "pk_test_", "pk_test_abc-123"]) {
      expect(() => load({ STRIPE_PUBLISHABLE_KEY: bad })).toThrow(
        /STRIPE_PUBLISHABLE_KEY must be a Stripe publishable key that starts with pk_live_ or pk_test_/,
      );
    }
  });
});

describe("STRIPE_API_BASE_URL", () => {
  it("is null when unset or blank", () => {
    expect(load({}).runtimeEnv.stripeApiBase).toBeNull();
    expect(
      load({ ENVIRONMENT: "development", STRIPE_API_BASE_URL: " " }).runtimeEnv.stripeApiBase,
    ).toBeNull();
  });

  it("points a development Worker at a fake Stripe (its origin only)", () => {
    expect(
      load({ ENVIRONMENT: "development", STRIPE_API_BASE_URL: "http://localhost:4392/ignored" })
        .runtimeEnv.stripeApiBase,
    ).toBe("http://localhost:4392");
  });

  it("refuses to start a production Worker with anything but the real Stripe", () => {
    for (const env of [{}, { ENVIRONMENT: "production" }, { ENVIRONMENT: "Development" }] as Array<
      Record<string, string>
    >) {
      expect(() => load({ ...env, STRIPE_API_BASE_URL: "http://localhost:4392" })).toThrow(
        /STRIPE_API_BASE_URL is for development only/,
      );
      expect(() => load({ ...env, STRIPE_API_BASE_URL: "https://stripe.example.com" })).toThrow(
        /STRIPE_API_BASE_URL is for development only/,
      );
    }
    expect(load({ STRIPE_API_BASE_URL: "https://api.stripe.com/" }).runtimeEnv.stripeApiBase).toBe(
      "https://api.stripe.com",
    );
  });

  it("rejects values that aren't http(s) URLs", () => {
    for (const bad of ["localhost:4392", "javascript:alert(1)", "ftp://localhost/"]) {
      expect(() => load({ ENVIRONMENT: "development", STRIPE_API_BASE_URL: bad })).toThrow(
        /STRIPE_API_BASE_URL must be an absolute http\(s\) URL/,
      );
    }
  });
});
