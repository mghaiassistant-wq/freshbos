import { describe, expect, it } from "vite-plus/test";
import { isRealIsoDate, isRealIsoDay } from "./iso-date";

describe("isRealIsoDate", () => {
  it("accepts real calendar days, leap days included", () => {
    expect(isRealIsoDate("2026-12-31")).toBe(true);
    expect(isRealIsoDate("2024-02-29")).toBe(true);
    expect(isRealIsoDate("2000-02-29")).toBe(true);
  });

  it("refuses days that don't exist instead of rolling them over", () => {
    for (const d of ["2026-02-30", "2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01"])
      expect(isRealIsoDate(d)).toBe(false);
    expect(isRealIsoDate("2026-00-10")).toBe(false);
    expect(isRealIsoDate("2026-01-00")).toBe(false);
    expect(isRealIsoDate("2026-1-5")).toBe(false);
    expect(isRealIsoDate(null)).toBe(false);
  });

  it("isRealIsoDay checks the date part of a timestamp", () => {
    expect(isRealIsoDay("2026-03-01T10:00:00Z")).toBe(true);
    expect(isRealIsoDay("2026-02-30T10:00:00Z")).toBe(false);
  });
});
