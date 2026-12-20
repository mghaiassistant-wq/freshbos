import { describe, expect, it } from "vite-plus/test";
import type { GenericRow } from "../../lib/api";
import { bucketProjectHours, defaultGranularity, periodStart } from "./project-hours";

const e = (date: string, hours: number, billable = true) =>
  ({ startedAt: `${date}T10:00:00`, duration: hours * 3600, billable }) as unknown as GenericRow;

describe("periodStart", () => {
  it("finds the week's first day for any week start, and the month's first day", () => {
    // 2026-12-16 is a Wednesday.
    expect(periodStart("2026-12-16", "week", 0)).toBe("2026-12-13");
    expect(periodStart("2026-12-16", "week", 1)).toBe("2026-12-14");
    expect(periodStart("2026-12-13", "week", 1)).toBe("2026-12-07");
    expect(periodStart("2026-12-16", "month")).toBe("2026-12-01");
  });
});

describe("bucketProjectHours", () => {
  it("splits billable and non-billable hours by week, filling empty weeks", () => {
    const buckets = bucketProjectHours(
      [e("2026-12-01", 2), e("2026-12-02", 1, false), e("2026-12-16", 3)],
      "week",
    );
    expect(buckets).toEqual([
      { start: "2026-11-29", billableSeconds: 7200, nonBillableSeconds: 3600 },
      { start: "2026-12-06", billableSeconds: 0, nonBillableSeconds: 0 },
      { start: "2026-12-13", billableSeconds: 10800, nonBillableSeconds: 0 },
    ]);
  });

  it("buckets by month across a year end, and keeps the latest periods past the limit", () => {
    const entries = [e("2025-11-20", 1), e("2026-02-03", 2)];
    expect(bucketProjectHours(entries, "month").map((b) => b.start)).toEqual([
      "2025-11-01",
      "2025-12-01",
      "2026-01-01",
      "2026-02-01",
    ]);
    expect(bucketProjectHours(entries, "month", { limit: 2 }).map((b) => b.start)).toEqual([
      "2026-01-01",
      "2026-02-01",
    ]);
  });

  it("is empty without time", () => {
    expect(bucketProjectHours([], "week")).toEqual([]);
  });
});

describe("defaultGranularity", () => {
  it("shows weeks for short projects and months for long ones", () => {
    expect(defaultGranularity([e("2026-12-01", 1), e("2026-12-20", 1)])).toBe("week");
    expect(defaultGranularity([e("2026-01-01", 1), e("2026-12-20", 1)])).toBe("month");
  });
});
