// A used or expired reset link is detected when the page opens (#523).
import { describe, expect, it } from "vite-plus/test";
import { ApiError } from "../lib/api";
import { resetLinkStateFromError } from "./login";

describe("resetLinkStateFromError", () => {
  it("reads a 400 from the link check as an invalid or expired link", () => {
    expect(resetLinkStateFromError(new ApiError(400, "This link is invalid or has expired."))).toBe(
      "invalid",
    );
  });

  it("treats other failures as unknown, so the form still shows", () => {
    expect(resetLinkStateFromError(new ApiError(503, "Unavailable"))).toBe("unknown");
    expect(resetLinkStateFromError(new TypeError("Failed to fetch"))).toBe("unknown");
  });
});
