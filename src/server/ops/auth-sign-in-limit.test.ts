/**
 * Better Auth's own sign-in limiter (src/server/auth/better-auth.ts rateLimit) answers as a 429
 * with a wait, never as a wrong password (#754). In its own file: the limiter's memory outlives
 * one test app.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

describe("sign-in limit", () => {
  it("is a 429 with a wait, not 'invalid password'", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    t.setCookie("");
    let limited: { status: number; json: any } | null = null;
    // Right passwords (60 a minute per IP): Freshbos's own limits count only failures.
    for (let i = 0; i < 70 && !limited; i++) {
      const res = await t.request("POST", "/api/auth/login", {
        identifier: TEST_OWNER.email,
        password: TEST_OWNER.password,
      });
      if (res.status !== 200) limited = res;
    }
    expect(limited?.status).toBe(429);
    expect(limited?.json.error).toBe("Too many sign-in attempts. Try again in a moment.");
    expect(limited?.json.retryAfterSeconds).toBeGreaterThan(0);
  }, 120_000);
});
