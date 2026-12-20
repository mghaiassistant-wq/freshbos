// Export Expenses with a custom range that starts after it ends: an error, not an empty CSV.
import { describe, expect, it } from "vite-plus/test";
import { ApiError } from "../lib/api";
import { duplicateCheckFailure } from "../components/duplicate-expense-check";
import { exportRange, exportRangeError } from "./expense-export";

describe("exportRangeError", () => {
  it("refuses a start after the end", () => {
    const range = exportRange("custom", "2026-12-18", { start: "2026-11-30", end: "2026-11-01" });
    expect(exportRangeError(range)).toBe("The start date must be on or before the end date");
    expect(exportRangeError({ start: "2026-11-01", end: "2026-11-01" })).toBeNull();
    expect(exportRangeError({ start: "2026-11-01" })).toBeNull();
  });
});

describe("duplicateCheckFailure", () => {
  it("a refused body is a bug to log; offline or a server error is a warning", () => {
    expect(duplicateCheckFailure(new ApiError(400, "billable: expected boolean"))).toBe("invalid");
    expect(duplicateCheckFailure(new ApiError(503, "unavailable"))).toBe("unavailable");
    expect(duplicateCheckFailure(new TypeError("Failed to fetch"))).toBe("unavailable");
  });
});
